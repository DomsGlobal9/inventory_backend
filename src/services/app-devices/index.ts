/**
 * A phone or tablet signed in with the ScaleEzy app (29 Dec 2026).
 *
 * The browser gets one 24-hour pass in a cookie. The app gets two things in the answer instead: an access token for an
 * hour, sent with every call, and a renewal token, used only to get the next pair. So the app stays signed in for as long
 * as it is used, and a phone can be signed out alone.
 *
 * The device's id is the `sid` of every access token it is given, so ending it goes through the same "ended sign-in" that
 * a sign-out does: Inventory and CRM both refuse it at once.
 *
 * Renewal tokens are numbered steps, each signed. The newest one works. The one before it also works, because on a weak
 * connection the answer with the new one is easily lost; but then the lost one stops working. Any older one is a copy
 * somebody kept, and that ends the sign-in for both.
 */
import crypto from 'crypto';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { AuthService } from '../auth.service';
import { recordAccountEvent } from '../security-log';

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const ACCESS_MS = HOUR;
/** Not opened for this long: signed out. */
export const IDLE_MS = 30 * DAY;
/** However much it is used, the password is asked again after this. */
export const LONGEST_MS = 180 * DAY;
/** Two renewals sent at once, or one sent again straight away, get the same answer. */
const SAME_ANSWER_MS = 60_000;

export const SAY = {
  again: 'Your sign-in on this device has ended. Please sign in again.',
  badDevice: 'This app could not say which device it is on. Update the app and try again.',
  gone: 'That device is already signed out.'
};

export type DeviceInput = { installId: string; name: string; platform: 'android' | 'ios'; appVersion: string | null };
export type Pass = { accessToken: string; accessExpiresAt: Date; renewalToken: string; renewBy: Date };
type Person = { id: string; clientId: string; sessionVersion: number };
type Row = { id: string; step: number; lastUsedAt: Date; endsAt: Date };

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');

/** What the app says about its device, or null when it cannot be used. */
export function readDevice(v: any): DeviceInput | null {
  if (!v || typeof v !== 'object') return null;
  if (typeof v.installId !== 'string' || !/^[A-Za-z0-9._:-]{8,100}$/.test(v.installId)) return null;
  if (v.platform !== 'android' && v.platform !== 'ios') return null;
  return { installId: v.installId, platform: v.platform, name: text(v.name, 80) || (v.platform === 'ios' ? 'iPhone or iPad' : 'Android device'), appVersion: text(v.appVersion, 40) || null };
}

const key = crypto.createHmac('sha256', env.JWT_SECRET).update('scaleezy app device renewal v1').digest();
const sign = (id: string, step: number) => crypto.createHmac('sha256', key).update(`${id}.${step}`).digest('base64url');
const renewalToken = (id: string, step: number) => `${id}.${step}.${sign(id, step)}`;

/** The device and step a renewal token names, only when this server made it. */
function readRenewal(token: unknown): { id: string; step: number } | null {
  const m = typeof token === 'string' && token.length < 200 ? /^([0-9a-f-]{36})\.(\d{1,9})\.([A-Za-z0-9_-]{43})$/.exec(token) : null;
  if (!m) return null;
  const step = Number(m[2]);
  return crypto.timingSafeEqual(Buffer.from(sign(m[1], step)), Buffer.from(m[3])) ? { id: m[1], step } : null;
}

function passFor(row: Row, person: Person, now = new Date()): Pass {
  const accessExpiresAt = new Date(Math.min(now.getTime() + ACCESS_MS, row.endsAt.getTime()));
  return {
    accessToken: AuthService.generateToken({ userId: person.id, clientId: person.clientId, sessionVersion: person.sessionVersion, signIn: { id: row.id, until: accessExpiresAt } }),
    accessExpiresAt,
    renewalToken: renewalToken(row.id, row.step),
    renewBy: new Date(Math.min(row.lastUsedAt.getTime() + IDLE_MS, row.endsAt.getTime()))
  };
}

/** Ends devices: they cannot renew, and the access tokens they hold are refused from now on. */
async function endDevices(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const { endSignIn } = await import('../app-switch');
  for (const id of ids) await endSignIn({ id, until: new Date(Date.now() + ACCESS_MS) });
}

/** The password was right: this device is signed in. An earlier sign-in of the same installation is replaced. */
export async function signInDevice(person: Person, device: DeviceInput): Promise<{ device: { id: string; name: string }; pass: Pass }> {
  const now = new Date();
  const before = await prisma.appDevice.findMany({ where: { clientId: person.clientId, installId: device.installId, endedAt: null }, select: { id: true } });
  await endDevices(before.map(d => d.id));
  const known = await prisma.appDevice.count({ where: { userId: person.id, installId: device.installId } });
  const row = await prisma.appDevice.create({
    data: { id: crypto.randomUUID(), clientId: person.clientId, userId: person.id, ...device, sessionVersion: person.sessionVersion, endsAt: new Date(now.getTime() + LONGEST_MS), lastUsedAt: now, steppedAt: now }
  });
  // Their other phones are told, unless this phone has been theirs before.
  if (!known) import('../phone-notices').then(n => n.tellQuietly({
    clientId: person.clientId, key: `signin:${row.id}`, kind: 'signins', title: 'New sign-in to your account', body: `Signed in on ${row.name}. If this was not you, change your password.`,
    screen: 'devices', audience: { userIds: [person.id], notSignIn: row.id }
  })).catch(() => {});
  return { device: { id: row.id, name: row.name }, pass: passFor(row, person, now) };
}

/** The next pair of tokens, or null: the person signs in again. */
export async function renew(token: unknown, appVersion?: unknown, ip?: string): Promise<Pass | null> {
  const asked = readRenewal(token);
  if (!asked) return null;
  // Read, then change only what was read: of two renewals at one moment one changes the step, the other reads again.
  for (let attempt = 0; attempt < 5; attempt++) {
    const now = new Date();
    const row = await prisma.appDevice.findUnique({ where: { id: asked.id } });
    if (!row || row.endedAt || row.endsAt <= now || row.lastUsedAt.getTime() + IDLE_MS <= now.getTime()) return null;
    // Straight from the account, never the 30-second copy: this is the moment a sign-in is made longer.
    const person = await prisma.user.findUnique({ where: { id: row.userId }, select: { id: true, clientId: true, sessionVersion: true, status: true } });
    if (!person || person.status !== 'ACTIVE' || person.clientId !== row.clientId || person.sessionVersion !== row.sessionVersion) return null;

    const newest = asked.step === row.step, before = asked.step === row.stepBefore;
    if (!newest && !before) {
      await endDevices([row.id]);
      recordAccountEvent({ clientId: row.clientId, accountUserId: row.userId, action: 'DEVICE_COPIED', ipAddress: ip });
      return null;
    }
    if (before && now.getTime() - row.steppedAt.getTime() < SAME_ANSWER_MS) return passFor(row, person, now);

    const next = { step: row.step + 1, stepBefore: asked.step, steppedAt: now, lastUsedAt: now, appVersion: text(appVersion, 40) || row.appVersion };
    const { count } = await prisma.appDevice.updateMany({ where: { id: row.id, step: row.step, endedAt: null }, data: next });
    if (count) return passFor({ ...row, ...next }, person, now);
  }
  throw Object.assign(new Error('This device is being renewed just now. Try again in a moment.'), { statusCode: 503 });
}

/**
 * After a password change or "sign out other devices" the account's number moved, which ends every sign-in. The device that
 * asked carries on: null when the caller is a browser, which gets its cookie instead.
 */
export async function carryOn(signInId: string | undefined, person: Person): Promise<Pass | null> {
  if (!signInId) return null;
  const row = await prisma.appDevice.findFirst({ where: { id: signInId, userId: person.id, endedAt: null } });
  if (!row) return null;
  await prisma.appDevice.update({ where: { id: row.id }, data: { sessionVersion: person.sessionVersion } });
  return passFor(row, person);
}

/** Signing out with the renewal token, for an app whose access token has already run out. */
export async function endByRenewal(token: unknown): Promise<void> {
  const asked = readRenewal(token);
  if (asked) await endDevices([asked.id]);
}

/** The devices this person is signed in on now, last used first. */
export async function devicesOf(clientId: string, userId: string, thisOne?: string) {
  const now = new Date();
  const [person, rows] = await Promise.all([
    prisma.user.findFirst({ where: { id: userId, clientId }, select: { sessionVersion: true, status: true } }),
    prisma.appDevice.findMany({ where: { clientId, userId, endedAt: null, endsAt: { gt: now }, lastUsedAt: { gt: new Date(now.getTime() - IDLE_MS) } }, orderBy: { lastUsedAt: 'desc' } })
  ]);
  if (person?.status !== 'ACTIVE') return [];
  return rows.filter(r => r.sessionVersion === person.sessionVersion).map(r => ({
    id: r.id, name: r.name, platform: r.platform, appVersion: r.appVersion, signedInAt: r.createdAt, lastUsedAt: r.lastUsedAt, thisDevice: r.id === thisOne
  }));
}

/** Signs one of this person's devices out. */
export async function endDeviceOf(clientId: string, userId: string, deviceId: string): Promise<void> {
  const row = await prisma.appDevice.findFirst({ where: { id: String(deviceId), clientId, userId, endedAt: null }, select: { id: true } });
  if (!row) throw Object.assign(new Error(SAY.gone), { statusCode: 404 });
  await endDevices([row.id]);
}

/** Housekeeping: devices that ended, or could no longer renew, 30 days ago. */
export const forgetOldDevices = async (now: Date) =>
  (await prisma.appDevice.deleteMany({ where: { OR: [{ endedAt: { lt: new Date(now.getTime() - 30 * DAY) } }, { lastUsedAt: { lt: new Date(now.getTime() - IDLE_MS - 30 * DAY) } }] } })).count;

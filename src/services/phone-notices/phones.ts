/**
 * Which phones may be sent notices.
 *
 * The app gives us its push token with its ordinary sign-in and WE register it, under the id of that sign-in. So the app
 * needs no push key, nobody can attach their phone to another person, and a notice goes only to sign-ins that are alive at
 * that moment: a lost phone that was signed out shows nothing more, even if the push service still knows it.
 */
import { prisma } from '../../lib/prisma';
import { loadIdentity } from '../../lib/identityCache';
import { grants, holdsEverything } from '../../config/permissions';
import { appsOf } from '../app-switch/apps';
import { IDLE_MS } from '../app-devices';
import { ask, isOn } from './gateway';

export const SAY = {
  notAPhone: 'Notifications can be switched on only in the ScaleEzy app on a phone or tablet.',
  badToken: 'This phone could not switch notifications on. Update the app and try again.',
  notOurApp: 'Notifications are not set up for this app yet. Please tell ScaleEzy support.',
  tryAgain: 'Notifications could not be switched on just now. Please try again in a few minutes.'
};
const refuse = (statusCode: number, message: string, reason: string) => Object.assign(new Error(message), { statusCode, reason });

type Me = { id: string; clientId: string; signIn?: { id: string } };
const text = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v.trim() : '');

const myPhone = async (me: Me) => {
  const row = me.signIn ? await prisma.appDevice.findFirst({ where: { id: me.signIn.id, clientId: me.clientId, userId: me.id, endedAt: null } }) : null;
  if (!row) throw refuse(400, SAY.notAPhone, 'not_a_phone');
  return row;
};

/**
 * The sign-in is also the "user" we register there, so the push service holds no person or shop, and "delete this user" is
 * exactly this phone. Its own "delete this device" answers 404 when one app has the same id on Android and iOS, as ours has.
 */
const forgetThere = (signInId: string) => ask('DELETE', `/v1/users/${encodeURIComponent(signInId)}`);

/** The app says where this phone can be reached: at every start, and when Google or Apple changes the token. */
export async function switchOn(me: Me, v: any): Promise<{ on: boolean }> {
  const phone = await myPhone(me);
  const token = text(v?.token, 4096), app = text(v?.bundleId, 255);
  if (token.length < 10 || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,254}$/.test(app)) throw refuse(400, SAY.badToken, 'bad_push_token');
  // Not set up on this server: the app carries on without notices, it is not an error the person can do anything about.
  if (!isOn()) return { on: false };
  const r = await ask('POST', '/v1/devices', {
    installation_id: phone.id, platform: phone.platform, bundle_id: app, token,
    apns_environment: v?.apnsEnvironment === 'sandbox' ? 'sandbox' : 'production',
    user_external_id: phone.id, app_version: phone.appVersion ?? '', locale: text(v?.locale, 35)
  });
  if (r.status === 404) throw refuse(409, SAY.notOurApp, 'app_not_set_up');
  if (r.status === 400) throw refuse(400, SAY.badToken, 'bad_push_token');
  if (r.status < 200 || r.status > 299) {
    console.error(`[phone-notices] the push service did not take a phone (${r.status}): ${JSON.stringify(r.body)?.slice(0, 200)}`);
    throw refuse(503, SAY.tryAgain, 'try_again');
  }
  // Signed out while we were asking: it must not be left registered.
  const { count } = await prisma.appDevice.updateMany({ where: { id: phone.id, endedAt: null }, data: { pushApp: app } });
  if (!count) { await forgetThere(phone.id); throw refuse(400, SAY.notAPhone, 'not_a_phone'); }
  return { on: true };
}

export async function switchOff(me: Me): Promise<{ on: boolean }> {
  const phone = await myPhone(me);
  await prisma.appDevice.updateMany({ where: { id: phone.id }, data: { pushApp: null } });
  if (phone.pushApp && isOn()) await forgetThere(phone.id);
  return { on: false };
}

/** A sign-in ended: the push service forgets the phone. Best effort, because ended sign-ins are never sent anything anyway. */
export async function forgetPhone(signInId: string): Promise<void> {
  if (!isOn()) return;
  const row = await prisma.appDevice.findUnique({ where: { id: signInId }, select: { pushApp: true } });
  if (row?.pushApp) await forgetThere(signInId);
}

export type Audience = { permission?: string; locationId?: string | null; userIds?: string[]; notSignIn?: string };

/** The sign-ins to send this to, decided now, not when it happened: roles, stores, choices and sign-outs may have changed. */
export async function phonesFor(clientId: string, app: string, kind: string, who: Audience, canBeSwitchedOff: boolean): Promise<string[]> {
  const now = new Date();
  const rows = await prisma.appDevice.findMany({
    where: {
      clientId, pushApp: { not: null }, endedAt: null, endsAt: { gt: now }, lastUsedAt: { gt: new Date(now.getTime() - IDLE_MS) },
      ...(who.userIds ? { userId: { in: who.userIds } } : {}), ...(who.notSignIn ? { id: { not: who.notSignIn } } : {})
    },
    select: { id: true, userId: true, sessionVersion: true }
  });
  if (!rows.length) return [];
  const own = new Map((await prisma.user.findMany({ where: { clientId, id: { in: [...new Set(rows.map(r => r.userId))] }, status: 'ACTIVE' }, select: { id: true, sessionVersion: true, locationIds: true, noticesOff: true } })).map(u => [u.id, u]));
  const may = new Map<string, boolean>();
  for (const [id, u] of own) {
    const p = await loadIdentity(id);
    may.set(id, !!p && appsOf(p, [app]).length > 0
      && (!who.permission || holdsEverything(p.permissions, p.roles) || grants(p.permissions, who.permission))
      && (!who.locationId || !u.locationIds.length || u.locationIds.includes(who.locationId))
      && !(canBeSwitchedOff && u.noticesOff.includes(kind)));
  }
  return rows.filter(r => may.get(r.userId) && own.get(r.userId)!.sessionVersion === r.sessionVersion).map(r => r.id);
}

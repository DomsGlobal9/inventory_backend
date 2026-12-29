/**
 * Notices on phones (29 Dec 2026): what the shop should know now, on the phones of the people it concerns.
 *
 * A notice is a row first and a push second, so a restart or a push service that is down loses nothing. Who gets it is
 * decided as it leaves (phones.ts), and one that was dealt with meanwhile is not sent at all. Off until PUSH_GATEWAY_URL and
 * PUSH_GATEWAY_SECRET_KEY are set: then nothing is written either.
 */
import { prisma } from '../../lib/prisma';
import { getShopSettings } from '../../lib/clientSettings';
import { backoffMs } from '../../utils/retryBackoff';
import { ask, isOn } from './gateway';
import { KINDS, kindOf, whenToSend, type KindName } from './kinds';
import { phonesFor, type Audience } from './phones';
import { readAlerts, stockWords } from './alerts';

export { isOn } from './gateway';
export { switchOn, switchOff, forgetPhone } from './phones';

const MIN = 60_000, DAY = 24 * 60 * MIN;
const LEASE_MS = MIN;

export type NewNotice = { clientId: string; key: string; kind: KindName; title: string; body: string; audience: Audience; screen: string; id?: string };

/** Keeps a notice to be sent. The same key again is the same notice. True when it was new. */
export async function tell(n: NewNotice, now = new Date()): Promise<boolean> {
  if (!isOn()) return false;
  const kind = KINDS[n.kind], { timezone } = await getShopSettings(n.clientId);
  const at = whenToSend(kind.hours, timezone, now);
  const { count } = await prisma.phoneNotice.createMany({
    data: [{ clientId: n.clientId, key: n.key, app: kind.app, kind: n.kind, title: n.title, body: n.body, audience: n.audience, data: { screen: n.screen, ...(n.id ? { id: n.id } : {}) }, sendAfter: at, expiresAt: new Date(at.getTime() + kind.minutes * MIN) }],
    skipDuplicates: true
  });
  return count > 0;
}

/** For the places that tell as a side job: whatever goes wrong here never touches what the person was doing. */
export const tellQuietly = (n: NewNotice) => { tell(n).catch(e => console.error('[phone-notices] not kept:', (e as Error)?.message)); };

const done = (id: string, status: string, more: { phones?: number; lastError?: string } = {}) =>
  prisma.phoneNotice.update({ where: { id }, data: { status, doneAt: new Date(), ...more } });

/** Sends what is due. Safe on two servers: a notice is claimed before it is sent, and the push service knows its id. */
export async function sendDue(now = new Date(), onlyClient?: string): Promise<number> {
  const rows = await prisma.phoneNotice.findMany({ where: { status: 'WAITING', sendAfter: { lte: now }, ...(onlyClient ? { clientId: onlyClient } : {}) }, orderBy: { sendAfter: 'asc' }, take: 100 });
  let sent = 0;
  for (const n of rows) {
    const attempts = n.attempts + 1;
    const { count } = await prisma.phoneNotice.updateMany({ where: { id: n.id, status: 'WAITING', sendAfter: n.sendAfter }, data: { sendAfter: new Date(Date.now() + LEASE_MS), attempts } });
    if (!count) continue;
    if (n.expiresAt <= now) { await done(n.id, 'LATE'); continue; }
    // Read again: a stock alert may have been added between the look and the claim.
    const { alertIds } = await prisma.phoneNotice.findUniqueOrThrow({ where: { id: n.id }, select: { alertIds: true } });
    let words = { title: n.title, body: n.body };
    if (n.kind === 'stock') {
      const w = await stockWords(n.clientId, alertIds);
      if (!w) { await done(n.id, 'SETTLED'); continue; }
      words = w;
    } else if (alertIds.length && !(await prisma.inventoryAlert.count({ where: { id: { in: alertIds }, clientId: n.clientId, isResolved: false } }))) { await done(n.id, 'SETTLED'); continue; }

    const kind = kindOf(n.kind);
    if (!kind) { await done(n.id, 'REFUSED', { lastError: 'unknown kind' }); continue; }
    const phones = await phonesFor(n.clientId, n.app, n.kind, n.audience as Audience, !kind.always);
    if (!phones.length) { await done(n.id, 'NOBODY', { phones: 0 }); continue; }

    const about = Object.fromEntries(Object.entries(n.data as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    const r = await ask('POST', '/v1/notifications', {
      target: { installation_ids: phones },
      message: {
        ...words, data: { ...about, app: n.app, kind: n.kind, shop: n.clientId, notice: n.id }, android_channel_id: kind.channel, priority: 'high',
        ttl_seconds: Math.max(60, Math.round((n.expiresAt.getTime() - now.getTime()) / 1000)), ...(n.kind === 'stock' ? { collapse_key: 'stock' } : {})
      }
    }, n.id);
    if (r.status >= 200 && r.status < 300) { await done(n.id, 'SENT', { phones: phones.length }); sent++; continue; }
    const why = `${r.status || 'no answer'}: ${JSON.stringify(r.body)?.slice(0, 300)}`;
    // Our words were refused: the same again would be too. A bad key, a busy or a silent service: tried again until it is old.
    if ([400, 413, 422].includes(r.status)) { console.error(`[phone-notices] ${n.kind} refused by the push service (${why})`); await done(n.id, 'REFUSED', { lastError: why }); continue; }
    await prisma.phoneNotice.update({ where: { id: n.id }, data: { lastError: why, sendAfter: new Date(Date.now() + backoffMs(attempts)) } });
    if (attempts === 1 || attempts % 10 === 0) console.error(`[phone-notices] the push service did not take a notice (${why}); trying again`);
  }
  return sent;
}

/** One turn of the clock (jobs/phone-notices.scheduler). */
export async function turn(now = new Date()) { await readAlerts(now); return sendDue(now); }

// ── What each person wants to hear about ───────────────────────────────────────────────────────

/** Their list, only what their role and the shop's apps can bring them. */
export async function choicesOf(me: { id: string; clientId: string }, apps: string[]) {
  const u = await prisma.user.findFirstOrThrow({ where: { id: me.id, clientId: me.clientId }, select: { noticesOff: true } });
  return Object.entries(KINDS).filter(([, k]) => !('always' in k) && apps.includes(k.app)).map(([kind, k]) => ({ kind, app: k.app, label: k.label, about: k.about, on: !u.noticesOff.includes(kind) }));
}

export async function choose(me: { id: string; clientId: string }, kind: unknown, on: unknown): Promise<void> {
  const k = typeof kind === 'string' ? kindOf(kind) : undefined;
  if (!k || k.always || typeof on !== 'boolean') throw Object.assign(new Error('Choose one of the notifications in the list, and on or off.'), { statusCode: 400, reason: 'bad_choice' });
  // In one statement: two switches flicked quickly must not undo each other.
  if (on) await prisma.$executeRaw`UPDATE users SET notices_off = array_remove(notices_off, ${kind}) WHERE id = ${me.id} AND client_id = ${me.clientId}`;
  else await prisma.$executeRaw`UPDATE users SET notices_off = array_append(array_remove(notices_off, ${kind}), ${kind}) WHERE id = ${me.id} AND client_id = ${me.clientId}`;
}

// ── From ScaleEzy CRM ──────────────────────────────────────────────────────────────────────────

const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
const line = (v: unknown, max: number, what: string) => {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  if (!s || s.length > max) throw bad(`${what} must be text of 1 to ${max} characters.`);
  return s;
};

/** CRM says who and what; the person's phone is ours to know, because the sign-in is one for both apps. */
export async function fromCrm(clientId: string, v: any): Promise<{ on: boolean; kept: boolean }> {
  const key = line(v?.key, 200, 'key'), title = line(v?.title, 100, 'title'), body = line(v?.body, 200, 'body'), screen = line(v?.screen, 60, 'screen');
  if (!kindOf(String(v?.kind)) || kindOf(String(v.kind))!.app !== 'crm') throw bad(`kind must be one of ${Object.entries(KINDS).filter(([, k]) => k.app === 'crm').map(([n]) => n).join(', ')}.`);
  if (!Array.isArray(v.userIds) || !v.userIds.length || v.userIds.length > 200 || v.userIds.some((u: unknown) => typeof u !== 'string' || u.length > 64)) throw bad('userIds must be a list of 1 to 200 people.');
  const id = v.id === undefined ? undefined : line(v.id, 100, 'id');
  if (/\d[\d\s-]{8,}\d/.test(`${title} ${body}`)) throw bad('A notice shows on a locked phone: leave phone numbers out of it.');
  return { on: isOn(), kept: await tell({ clientId, key: `crm:${key}`, kind: v.kind, title, body, screen, id, audience: { userIds: [...new Set<string>(v.userIds)] } }) };
}

/** Housekeeping: notices finished two weeks ago, and what alerts said three months ago. */
export const forgetOldNotices = async (now: Date) =>
  (await prisma.phoneNotice.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 14 * DAY) } } })).count
  + (await prisma.phoneNoticeAlert.deleteMany({ where: { seenAt: { lt: new Date(now.getTime() - 90 * DAY) } } })).count;

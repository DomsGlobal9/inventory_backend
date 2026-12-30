import crypto from 'crypto';

/**
 * The signature on every call from ScaleEzy Super Admin (PLAN-super-admin.md). The same rule as the Boutique's
 * (CRM-B superadmin_app/service_api/signing.py), so Super Admin signs for every module in one way: change both or none.
 *
 * Signed: the time, the method, the path as a person reads it (not %-escaped), the query as sent, who is acting, from
 * where, and the exact bytes of the body.
 */
export const MIN_KEY_LENGTH = 32;
export const MAX_AGE_SECONDS = 60;
export const HEADER = { time: 'x-console-timestamp', actor: 'x-console-actor', address: 'x-console-address', signature: 'x-console-signature' } as const;

export type Signed = { timestamp: string; method: string; path: string; query: string; actor: string; address: string; body: Buffer };

export function signatureOf(key: string, s: Signed): string {
  const text = [s.timestamp, s.method.toUpperCase(), s.path, s.query, s.actor, s.address, crypto.createHash('sha256').update(s.body).digest('hex')].join('\n');
  return crypto.createHmac('sha256', key).update(text).digest('hex');
}

/** Null when the call is genuine, or what is wrong with it. */
export function whatIsWrong(key: string, s: Signed, given: string): string | null {
  if (!/^\d{1,12}$/.test(s.timestamp)) return 'The request has no valid time.';
  if (Math.abs(Date.now() / 1000 - Number(s.timestamp)) > MAX_AGE_SECONDS) return 'The request is too old. Check the clock of both servers.';
  const want = Buffer.from(signatureOf(key, s)), got = Buffer.from(String(given));
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? null : 'The connection key is not right.';
}

/** "priya@scaleezy.com; name=Priya%20K": the email, and the name written so that any language fits in a header. */
export function readActor(actor: string): { email: string; name: string } | null {
  const [first, ...rest] = actor.split(';').map(p => p.trim());
  const email = (first ?? '').toLowerCase();
  if (email.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  let name = '';
  try { name = decodeURIComponent(rest.find(p => p.startsWith('name='))?.slice(5) ?? '').trim().slice(0, 100); } catch { /* the email will do */ }
  return { email, name: name || email.split('@')[0]! };
}

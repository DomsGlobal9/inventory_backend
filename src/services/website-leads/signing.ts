import crypto from 'crypto';

/**
 * The signature on a request that www.scaleezy.com's own server passes on to our Leads (30 Dec 2026). Its key is its own:
 * whoever holds it can add a lead and nothing else. Signed: the time, the address and the exact bytes of the body, with the
 * visitor's internet address inside it, because every request comes from the website's server and not from the visitor.
 */
export const PATH = '/api/internal/website/leads';
export const MIN_KEY_LENGTH = 32;
export const MAX_AGE_SECONDS = 60;
export const HEADER = { time: 'x-website-timestamp', signature: 'x-website-signature' } as const;

export function signatureOf(key: string, timestamp: string, body: Buffer): string {
  const text = [timestamp, 'POST', PATH, crypto.createHash('sha256').update(body).digest('hex')].join('\n');
  return crypto.createHmac('sha256', key).update(text).digest('hex');
}

export function isGenuine(key: string, timestamp: string, body: Buffer, given: string): boolean {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  const want = Buffer.from(signatureOf(key, timestamp, body)), got = Buffer.from(given);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

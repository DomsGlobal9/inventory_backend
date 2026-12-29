import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';

/**
 * The permission inside an upload link of our own (routes/media-upload.routes.ts): one file name, for 15 minutes,
 * signed by this server. It takes the place of Supabase's signed upload link, so the Inventory app and the Boutique
 * app upload exactly as before: PUT the bytes to the address they were given.
 */
const LIFETIME_MS = 15 * 60_000;
const sign = (payload: string) => createHmac('sha256', env.JWT_SECRET).update(`media-upload:${payload}`).digest();

export function createUploadToken(path: string, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ path, until: now + LIFETIME_MS })).toString('base64url');
  return `${payload}.${sign(payload).toString('base64url')}`;
}

/** The file name this link allows, or null when the link is not ours, was changed, or is too old. */
export function pathFromUploadToken(token: unknown, now = Date.now()): string | null {
  const [payload, given, more] = typeof token === 'string' ? token.split('.') : [];
  if (!payload || !given || more !== undefined) return null;
  const mine = sign(payload), theirs = Buffer.from(given, 'base64url');
  if (mine.length !== theirs.length || !timingSafeEqual(mine, theirs)) return null;
  const { path, until } = JSON.parse(Buffer.from(payload, 'base64url').toString());
  return until > now ? path : null;
}

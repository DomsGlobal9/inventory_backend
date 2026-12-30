/**
 * Forgot password (30 Dec 2026, PLAN-one-login-page.md). Asked for on www.scaleezy.com: a link by email, good once and for
 * half an hour, opens a page there where the person chooses a new password for Inventory and CRM.
 *
 * Only a hash of the secret in the link is kept, so reading the table opens nothing. A link also remembers the account's
 * session number: any change of the password ends every link sent before it.
 */
import crypto from 'crypto';
import { env } from '../../config/env';
import { forgetIdentity } from '../../lib/identityCache';
import { clearFailures, loginKey } from '../../lib/loginThrottle';
import { newPassword } from '../../lib/newPassword';
import { prisma } from '../../lib/prisma';
import { mailService } from '../mail.service';
import { recordAccountEvent } from '../security-log';

const LINK_MS = 30 * 60_000;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const hash = (secret: string) => crypto.createHash('sha256').update(secret).digest('hex');

/** At most this many emails to one address in the time a link lasts, whoever asks: it must not become a way to pester someone. */
const EMAILS_EACH = 3;
const MAX_TRACKED = 20_000;
const sent = new Map<string, number[]>();
function mayEmail(email: string): boolean {
  const now = Date.now();
  const recent = (sent.get(email) ?? []).filter(t => now - t < LINK_MS);
  if (recent.length >= EMAILS_EACH) return false;
  sent.delete(email);
  sent.set(email, [...recent, now]);
  if (sent.size > MAX_TRACKED) sent.delete(sent.keys().next().value!);
  return true;
}

/** Everybody who can sign in with this email: one person per shop, nobody when there is no login or it is switched off. */
export const peopleWithEmail = (typed: string) => prisma.user.findMany({
  where: { email: { equals: typed.trim(), mode: 'insensitive' }, status: 'ACTIVE' },
  select: { id: true, clientId: true, name: true, email: true, sessionVersion: true }
});

/** Emails them a link. In two shops: one email with a link for each shop. */
export async function sendResetLinks(people: Awaited<ReturnType<typeof peopleWithEmail>>): Promise<void> {
  if (!people.length || !mayEmail(people[0].email.trim().toLowerCase())) return;

  const shops = await prisma.clientSettings.findMany({ where: { clientId: { in: people.map(p => p.clientId) } }, select: { clientId: true, businessName: true } });
  const website = env.WEBSITE_ORIGINS.split(',')[0].trim().replace(/\/$/, '');
  const links = people.map(person => ({ person, secret: crypto.randomBytes(32).toString('base64url') }));
  await prisma.passwordReset.createMany({
    data: links.map(({ person, secret }) => ({
      id: hash(secret), clientId: person.clientId, userId: person.id, sessionVersion: person.sessionVersion, expiresAt: new Date(Date.now() + LINK_MS)
    }))
  });
  await mailService.sendPasswordReset({
    recipientName: people[0].name,
    email: people[0].email,
    // After the #, which browsers never send on: the secret stays out of every server's log.
    links: links.map(({ person, secret }) => ({
      shopName: shops.find(s => s.clientId === person.clientId)?.businessName ?? null,
      url: `${website}/reset-password#${secret}`
    }))
  });
  // Links nobody used: gone the next time anybody asks for one.
  await prisma.passwordReset.deleteMany({ where: { expiresAt: { lt: new Date() } } });
}

/** Saves the new password. False: the link was used, is too old, or its account has changed since. */
export async function resetPassword(secret: unknown, password: string, ipAddress?: string): Promise<boolean> {
  if (typeof secret !== 'string' || !SECRET.test(secret)) return false;
  const data = await newPassword(password);
  const person = await prisma.$transaction(async tx => {
    // Taking the link and saving the password happen together: two tabs cannot both use it, and a failed save does not use it up.
    const [link] = await tx.$queryRaw<{ userId: string; sessionVersion: number; expiresAt: Date }[]>`
      DELETE FROM password_resets WHERE id = ${hash(secret)}
      RETURNING user_id AS "userId", session_version AS "sessionVersion", expires_at AS "expiresAt"`;
    if (!link || link.expiresAt.getTime() < Date.now()) return null;
    const { count } = await tx.user.updateMany({ where: { id: link.userId, status: 'ACTIVE', sessionVersion: link.sessionVersion }, data });
    return count ? tx.user.findUniqueOrThrow({ where: { id: link.userId }, select: { id: true, clientId: true, email: true } }) : null;
  });
  if (!person) return false;
  forgetIdentity(person.id);
  clearFailures(loginKey('shop', person.email)); // locked out by wrong guesses: the new password works at once
  recordAccountEvent({ clientId: person.clientId, accountUserId: person.id, actorUserId: person.id, action: 'PASSWORD_RESET', ipAddress });
  return true;
}

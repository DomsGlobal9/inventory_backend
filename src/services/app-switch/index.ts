/**
 * Going from one ScaleEzy app to another without typing the password again (23 Dec 2026, PLAN-one-login.md).
 *
 * The app being opened makes a secret in the browser and sends only its hash (the "challenge") to the app the person is
 * signed in to. That one asks here for a ticket; the ticket is worth something only together with the secret. So a
 * ticket seen by somebody else, or a link made by somebody else to sign a person in as THEM, does nothing.
 * A ticket works once, for one app, for a minute, and never makes a sign-in last longer than it would have.
 *
 * Signing out ends the sign-in in every app on that device: its tokens carry one id, and an ended id is refused.
 */
import crypto from 'crypto';
import { prisma } from '../../lib/prisma';

export { appsOf } from './apps';
export type { AppName } from './apps';

const TICKET_MS = 60_000;
/** Apps opened with a ticket. POS is not one: it has its own login. */
export const TICKET_APPS = ['inventory', 'crm'] as const;
export type TicketApp = (typeof TICKET_APPS)[number];
export const isTicketApp = (a: unknown): a is TicketApp => (TICKET_APPS as readonly unknown[]).includes(a);

export const SAY = {
  expired: 'This took too long to open. Please try again.',
  notAllowed: 'This app is not switched on for you. Please ask your shop owner.',
  busy: 'The app could not be opened just now. Please try again.',
  bad: 'This page could not be opened. Please go back and try again.'
};

/** What a token says about the sign-in it belongs to. */
export type SignIn = { id: string; until: Date; viaConsole?: boolean };

const sha = (s: string, as: 'hex' | 'base64url') => crypto.createHash('sha256').update(s).digest(as);
const B64 = /^[A-Za-z0-9_-]{43}$/;
export const isChallenge = (c: unknown): c is string => typeof c === 'string' && B64.test(c);

type TicketInput = { challenge: string; user: { id: string; clientId: string }; sessionVersion: number; signIn: SignIn };
/** A shop opened by ScaleEzy support from Super Admin (services/super-admin). Its own kind: no app can use one, nor it theirs. */
const SUPPORT = 'support';
export const makeSupportTicket = (input: TicketInput) => makeAny({ ...input, app: SUPPORT });
export const takeSupportTicket = (ticket: unknown, verifier: unknown) => takeAny(SUPPORT, ticket, verifier);

export const makeTicket = (input: TicketInput & { app: TicketApp }): Promise<string> => makeAny(input);
async function makeAny(input: { app: TicketApp | typeof SUPPORT; challenge: string; user: { id: string; clientId: string }; sessionVersion: number; signIn: SignIn }): Promise<string> {
  const ticket = crypto.randomBytes(32).toString('base64url');
  await prisma.signInTicket.create({
    data: {
      id: sha(ticket, 'hex'), app: input.app, challenge: input.challenge, userId: input.user.id, clientId: input.user.clientId,
      sessionVersion: input.sessionVersion, signInId: input.signIn.id, signInUntil: input.signIn.until, expiresAt: new Date(Date.now() + TICKET_MS)
    }
  });
  // Tickets nobody used: gone the next time anybody asks for one.
  prisma.signInTicket.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => {});
  return ticket;
}

/** Take a ticket: gone whatever the answer is, so it can never be tried twice. Null = used, too old, or not for this app or browser. */
export const takeTicket = (app: TicketApp, ticket: unknown, verifier: unknown) => takeAny(app, ticket, verifier);
async function takeAny(app: TicketApp | typeof SUPPORT, ticket: unknown, verifier: unknown) {
  if (typeof ticket !== 'string' || typeof verifier !== 'string' || !B64.test(ticket) || !B64.test(verifier)) return null;
  const rows = await prisma.$queryRaw<{ app: string; challenge: string; userId: string; clientId: string; sessionVersion: number; signInId: string; signInUntil: Date; expiresAt: Date }[]>`
    DELETE FROM sign_in_tickets WHERE id = ${sha(ticket, 'hex')}
    RETURNING app, challenge, user_id AS "userId", client_id AS "clientId", session_version AS "sessionVersion",
      sign_in_id AS "signInId", sign_in_until AS "signInUntil", expires_at AS "expiresAt"`;
  const t = rows[0];
  const now = Date.now();
  if (!t || t.app !== app || t.expiresAt.getTime() < now || t.signInUntil.getTime() < now || sha(verifier, 'base64url') !== t.challenge) return null;
  if (await hasEnded(t.signInId)) return null;
  return t;
}

/*
 * Ended sign-ins. Asked on every request, so "still going" is remembered for as long as an identity is (identityCache:
 * 30 seconds); a sign-out handled by this server is known at once.
 */
const REMEMBER_MS = 30_000;
const seen = new Map<string, { at: number; ended: boolean }>();
const remember = (id: string, ended: boolean) => { if (seen.size >= 5_000) seen.clear(); seen.set(id, { at: Date.now(), ended }); };

export async function hasEnded(id: string): Promise<boolean> {
  const hit = seen.get(id);
  if (hit && (hit.ended || Date.now() - hit.at < REMEMBER_MS)) return hit.ended;
  const row = await prisma.endedSignIn.findUnique({ where: { id }, select: { id: true } });
  remember(id, !!row);
  return !!row;
}

export async function endSignIn(signIn: { id: string; until: Date }): Promise<void> {
  remember(signIn.id, true);
  // A phone with the app (services/app-devices): it may not renew, and a newer pass than this one runs out within the hour.
  const { count } = await prisma.appDevice.updateMany({ where: { id: signIn.id, endedAt: null }, data: { endedAt: new Date() } });
  // Its notices stop with it; the push service is only told, never waited for.
  if (count) import('../phone-notices').then(n => n.forgetPhone(signIn.id)).catch(() => {});
  const until = count ? new Date(Math.max(signIn.until.getTime(), Date.now() + 3_600_000)) : signIn.until;
  await prisma.endedSignIn.upsert({ where: { id: signIn.id }, create: { id: signIn.id, until }, update: {} });
  prisma.endedSignIn.deleteMany({ where: { until: { lt: new Date() } } }).catch(() => {});
}

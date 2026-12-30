import crypto from 'crypto';
import { prisma } from '../../lib/prisma';
import { AuthService } from '../auth.service';
import { endSignIn, isChallenge, takeSupportTicket, makeSupportTicket } from '../app-switch';
import { platformAdminService } from '../platform-admin.service';
import type { PlatformAdminIdentity } from '../../middleware/platform-admin.middleware';

export * from './signing';
export { markProven } from './proven';

/**
 * The Super Admin's administrator as a row here: support answers, visits and the audit log all point to one. Super Admin
 * decides who may act; this row only names them. A row made here cannot sign in to the old Console: it is switched off
 * and its password is random and kept nowhere.
 */
export async function adminFor(who: { email: string; name: string }): Promise<PlatformAdminIdentity> {
  const select = { id: true, name: true, email: true } as const;
  const find = () => prisma.platformAdmin.findFirst({ where: { email: { equals: who.email, mode: 'insensitive' } }, select });
  const known = await find();
  if (known) return known;
  try {
    return await prisma.platformAdmin.create({ data: { email: who.email, name: who.name, status: 'INACTIVE', password: await AuthService.hashPassword(crypto.randomBytes(32).toString('base64')) }, select });
  } catch (e) {
    // Two of their first requests at the same moment: the other one made it.
    const made = await find();
    if (made) return made;
    throw e;
  }
}

const VISIT_MS = 2 * 60 * 60_000;
export class VisitError extends Error { constructor(public statusCode: number, message: string) { super(message); } }

/**
 * ScaleEzy support opens a shop from Super Admin. Super Admin is another site, so it cannot set our cookie: it gets a
 * ticket that works once, for a minute, and only together with the secret our own /support-visit page keeps in that tab.
 * The visit's id is the sign-in's id, so ending the visit ends the sign-in.
 */
export async function startVisit(admin: PlatformAdminIdentity, clientId: string, challenge: unknown): Promise<{ ticket: string }> {
  if (!isChallenge(challenge)) throw new VisitError(400, 'This page could not be opened. Please go back and try again.');
  const people = await prisma.user.findMany({ where: { clientId, status: 'ACTIVE' }, include: { roles: { include: { role: true } } }, orderBy: { createdAt: 'asc' } });
  const as = people.find(u => u.roles.some(r => r.role.name === 'SUPER_ADMIN')) ?? people[0];
  if (!as) throw new VisitError(404, 'Nobody in this shop can sign in, so it cannot be opened. Is it suspended?');
  // One visit at a time: the sign-in of the last one stops too, not only its line in the history.
  const until = new Date(Date.now() + VISIT_MS);
  const open = await prisma.platformAdminSession.findMany({ where: { platformAdminId: admin.id, endedAt: null }, select: { id: true } });
  for (const v of open) await endSignIn({ id: v.id, until });
  const visit = await platformAdminService.assumeClient(admin.id, clientId);
  return { ticket: await makeSupportTicket({ challenge, user: { id: as.id, clientId }, sessionVersion: as.sessionVersion, signIn: { id: visit.id, until } }) };
}

/** Our own page brings the ticket and its secret back: the token for this browser, or null when it is too late. */
export async function enterVisit(ticket: unknown, verifier: unknown): Promise<{ token: string; visit: { sessionId: string; clientId: string } } | null> {
  const t = await takeSupportTicket(ticket, verifier);
  if (!t) return null;
  return {
    token: AuthService.generateToken({ userId: t.userId, clientId: t.clientId, sessionVersion: t.sessionVersion, signIn: { id: t.signInId, until: t.signInUntil }, viaConsole: true }),
    visit: { sessionId: t.signInId, clientId: t.clientId }
  };
}

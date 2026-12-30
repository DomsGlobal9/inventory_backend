import crypto from 'crypto';
import { Request, Response } from 'express';
import { crmHandover } from '../services/crm-handover';
import { lockedFor, recordFailure, clearFailures, loginKey, tooManyMessage } from '../lib/loginThrottle';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { authCookieOptions, clearCookieOptions } from '../lib/cookies';
import { encryptCredential } from '../lib/credentialEncryption';
import { WILDCARD_PERMISSION, expandPermissions, holdsEverything } from '../config/permissions';
import { respondWithError } from '../utils/respondWithError';
import { forgetIdentity } from '../lib/identityCache';
import { recordAccountEvent } from '../services/security-log';
import { appsOf, endSignIn, isChallenge, isTicketApp, makeTicket, SAY as APP_SAY, takeTicket, TicketApp } from '../services/app-switch';
import * as phoneNotices from '../services/phone-notices';
import { carryOn, devicesOf, endByRenewal, endDeviceOf, readDevice, renew, SAY as DEVICE_SAY, signInDevice } from '../services/app-devices';

/** What a refused sign-in says (one sentence for every reason: it must not tell a stranger which part was wrong). */
const SIGN_IN_REFUSED = 'The email or password is not right, or this login is switched off. Check both, or ask your shop owner.';
import { identityFromToken, UserWithRoles } from '../middleware/auth.middleware';

const userWithRolesInclude = {
  roles: {
    include: {
      role: {
        include: {
          permissions: {
            include: { permission: true }
          }
        }
      }
    }
  }
};

/**
 * A refused sign-in, recorded against the account(s) it was aimed at, for that shop's Security
 * log. Not awaited: the person waiting for "wrong password" should not wait for the record too.
 *
 * Which accounts: a switched-off account found directly is one; otherwise every account with that
 * email -- a wrong password among several workspaces cannot say which one was meant, and a
 * switched-off person trying to get back in never reached the active-only lookup above. An email
 * that belongs to nobody records nothing: there is no shop to tell.
 */
function noteRefusedSignIn(email: string, clientId: string | undefined, found: { id: string; clientId: string; status: string } | undefined | null, ip?: string) {
  if (found) {
    recordAccountEvent({ clientId: found.clientId, accountUserId: found.id, action: found.status === 'ACTIVE' ? 'SIGN_IN_FAILED' : 'SIGN_IN_BLOCKED', ipAddress: ip });
    return;
  }
  prisma.user
    .findMany({ where: { email: { equals: email, mode: 'insensitive' }, ...(clientId ? { clientId } : {}) }, select: { id: true, clientId: true, status: true }, take: 10 })
    .then(accounts => accounts.forEach(a => recordAccountEvent({
      clientId: a.clientId, accountUserId: a.id, action: a.status === 'ACTIVE' ? 'SIGN_IN_FAILED' : 'SIGN_IN_BLOCKED', ipAddress: ip
    })))
    .catch(err => console.error('security-log: could not note a refused sign-in', err?.message));
}

export const login = async (req: Request, res: Response) => {
  try {
    const { password, clientId } = req.body;
    // As typed, less stray spaces. Matched whatever its capitals: a phone keyboard capitalises the first
    // letter, and "Owner@shop.in" is the same mailbox as "owner@shop.in" (5 Nov, owner).
    const email = typeof req.body.email === 'string' ? req.body.email.trim() : '';

    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Missing credentials' });
    }
    // The phone app says which device it is on and is answered with tokens, not a cookie (services/app-devices).
    const device = req.body.device === undefined ? null : readDevice(req.body.device);
    if (req.body.device !== undefined && !device) return res.status(400).json({ success: false, reason: 'bad_device', message: DEVICE_SAY.badDevice });

    // Guessing: see lib/loginThrottle. Checked before any password is compared.
    const throttleKey = loginKey('shop', email);
    const wait = lockedFor(throttleKey);
    if (wait > 0) {
      res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
      return res.status(429).json({ success: false, message: tooManyMessage(wait) });
    }

    let user;

    if (clientId) {
      // Only reached when the frontend already knows which workspace to use --
      // either it remembered the visitor's last one, or the visitor just picked
      // one from the disambiguation step below.
      user = await prisma.user.findFirst({
        where: { clientId, email: { equals: email, mode: 'insensitive' } },
        include: userWithRolesInclude
      });
    } else {
      // The common path: a client admin just types their email and password, exactly
      // like any normal SaaS login -- no internal workspace ID required. `email` is
      // only unique *within* a client (see the `[clientId, email]` constraint), so the
      // same email can genuinely belong to more than one workspace; disambiguate by
      // password match, and only ask the visitor to choose in the rare case where more
      // than one of their workspaces shares both the same email and the same password.
      const candidates = await prisma.user.findMany({
        where: { email: { equals: email, mode: 'insensitive' }, status: 'ACTIVE' },
        include: userWithRolesInclude
      });

      const matches = [];
      for (const candidate of candidates) {
        if (await AuthService.passwordMatches(password, candidate.password)) {
          matches.push(candidate);
        }
      }

      if (matches.length > 1) {
        return res.status(200).json({
          success: false,
          requiresWorkspaceSelection: true,
          message: 'This email is used in more than one workspace. Choose which one to sign into.',
          // The shop's name too: a list of ids means nothing to a shop owner. Only reached after the
          // password already matched every one of these accounts.
          workspaces: await workspacesWithNames(matches.map(m => m.clientId))
        });
      }

      user = matches[0];
    }

    if (!user || user.status !== 'ACTIVE') {
      recordFailure(throttleKey);
      noteRefusedSignIn(email, clientId, user, req.ip);
      // One sentence for both (18 Dec 2026: it said "Invalid credentials or inactive user"): plain words, and never which
      // part was wrong or whether the login exists. Help's sign-in page answers it under this same title.
      return res.status(401).json({ success: false, message: SIGN_IN_REFUSED });
    }

    const isValidPassword = await AuthService.passwordMatches(password, user.password);

    if (!isValidPassword) {
      recordFailure(throttleKey);
      recordAccountEvent({ clientId: user.clientId, accountUserId: user.id, action: 'SIGN_IN_FAILED', ipAddress: req.ip });
      return res.status(401).json({ success: false, message: SIGN_IN_REFUSED });
    }
    clearFailures(throttleKey);
    recordAccountEvent({ clientId: user.clientId, accountUserId: user.id, actorUserId: user.id, action: 'SIGNED_IN', ipAddress: req.ip });

    // Role names, and everything those roles actually confer.
    //
    // Expanded here rather than sent raw. The browser gates nav items and buttons on this list
    // and has no implication logic of its own, so a manager holding `report:financial` -- which
    // confers `report:view` without storing it -- would see a report:view nav item hidden while
    // the API served the request behind it perfectly well. Expanding at the edge keeps one
    // definition of what a permission means, in config/permissions.ts, instead of a second copy
    // in the frontend that drifts.
    const roles = user.roles.map((ur: any) => ur.role.name);
    const granted = Array.from(
      new Set(
        user.roles.flatMap((ur: any) =>
          ur.role.permissions.map((rp: any) => rp.permission.key)
        )
      )
    ) as string[];
    // If this owner predates the '*' grant, say so in the payload rather than leaving the
    // browser to work it out from the role name. The server is going to treat them as the
    // owner either way, so telling the client anything else would be a lie it then has to
    // guess around -- and once the migration has run this line is simply never true.
    const effective = holdsEverything(granted, roles) && !granted.includes(WILDCARD_PERMISSION)
      ? [...granted, WILDCARD_PERMISSION]
      : granted;
    const permissions = Array.from(expandPermissions(effective));

    const [, { modules, known }, shop] = await Promise.all([
      prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date(), lastActiveAt: new Date() } }),
      modulesOf(user.clientId),
      workspacesWithNames([user.clientId]),
      // Signed in on top of an earlier sign-in on this device: the earlier one ends in every ScaleEzy app. This cookie
      // replaces it, so no "Sign out" could reach it again and CRM would keep it open (23 Dec 2026). Never a reason to
      // refuse the new sign-in.
      req.cookies?.token && endSessionOf(req.cookies.token).catch(err => console.error('auth: could not end the earlier sign-in', err?.message))
    ]);

    const onDevice = device ? await signInDevice(user, device) : null;
    if (!onDevice) res.cookie('token', AuthService.generateToken({ userId: user.id, clientId: user.clientId, sessionVersion: user.sessionVersion }), authCookieOptions);

    res.json({
      success: true,
      data: {
        ...(onDevice ?? {}),
        user: {
          id: user.id,
          // The tenant the session belongs to. /auth/session already exposed this (as
          // client.id) but login did not, so a freshly logged-in client had no way to know
          // its own tenant until a page reload -- which is why image upload fell back to a
          // hardcoded VITE_CLIENT_ID build constant instead.
          clientId: user.clientId,
          name: user.name,
          email: user.email,
          roles,
          permissions,
          modules,
          // The apps this person may open: one opens at once, two or more show "Choose your app".
          apps: known ? appsOf({ permissions, roles }, modules) : undefined,
          shopName: shop[0]?.businessName ?? null
        }
      }
    });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Login failed' });
  }
};

export const logout = async (req: Request, res: Response) => {
  // This device's sign-in ends in every ScaleEzy app it opened (services/app-switch). Never a reason to fail a sign-out.
  const token = req.cookies?.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '');
  if (token) await endSessionOf(token).catch(err => console.error('auth: could not end the sign-in everywhere', err?.message));
  // The app's access token may have run out hours ago; its renewal token still says which device this is.
  if (req.body?.renewalToken) await endByRenewal(req.body.renewalToken).catch(err => console.error('auth: could not end a device', err?.message));
  // Must match the attributes the cookie was set with, or the browser keeps it.
  //
  // Signing out does not end the account's other sign-ins: a shop that shares one login across tills
  // would have every till thrown out whenever one cashier signed out. That is logoutOtherDevices.
  res.clearCookie('token', clearCookieOptions);
  res.json({ success: true, message: 'Logged out successfully' });
};

/**
 * Sign out everywhere else: a lost phone, a till left signed in, a login used somewhere it should not
 * be. Every other sign-in of this account stops working at once; this device is given a new one.
 */
export const logoutOtherDevices = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const updated = await prisma.user.update({ where: { id: authUser.id }, data: { sessionVersion: { increment: 1 } } });
    forgetIdentity(updated.id);
    recordAccountEvent({ clientId: updated.clientId, accountUserId: updated.id, actorUserId: updated.id, action: 'SIGNED_OUT_OTHER_DEVICES', ipAddress: req.ip });
    const pass = await carryOn(authUser.signIn?.id, updated);
    if (!pass) res.cookie('token', AuthService.generateToken({ userId: updated.id, clientId: updated.clientId, sessionVersion: updated.sessionVersion }), authCookieOptions);
    res.json({ success: true, message: 'Signed out of every other device.', ...(pass ? { data: { pass } } : {}) });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Could not sign out the other devices' });
  }
};

/** The app's next pair of tokens. 401 only when the person must sign in again; anything else is worth another try. */
export const renewDevice = async (req: Request, res: Response) => {
  try {
    const pass = await renew(req.body?.renewalToken, req.body?.appVersion, req.ip);
    if (!pass) return res.status(401).json({ success: false, reason: 'sign_in_again', message: DEVICE_SAY.again });
    res.json({ success: true, data: { pass } });
  } catch (error: any) {
    return respondWithError(res, error, { status: 503, message: 'We could not reach your account just now. Please try again.' });
  }
};

export const myDevices = async (req: Request, res: Response) => {
  try {
    const me = (req as any).user;
    res.json({ success: true, data: await devicesOf(me.clientId, me.id, me.signIn?.id) });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Your devices could not be loaded. Please try again.' });
  }
};

export const noticesOn = async (req: Request, res: Response) => {
  try {
    const data = await phoneNotices.switchOn((req as any).user, req.body);
    res.json({ success: true, data });
  } catch (error: any) {
    // `reason` is for the app: try again later, or stop asking.
    if (error?.reason) return res.status(error.statusCode).json({ success: false, reason: error.reason, message: error.message });
    return respondWithError(res, error, { status: 500, message: 'Notifications could not be switched on. Please try again.' });
  }
};
export const noticesOff = async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await phoneNotices.switchOff((req as any).user) });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Notifications could not be switched off. Please try again.' });
  }
};
const noticeChoices = async (me: any) => {
  const { modules } = await modulesOf(me.clientId);
  return phoneNotices.choicesOf(me, appsOf(me, modules));
};
export const myNotices = async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await noticeChoices((req as any).user) });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Your notification choices could not be loaded. Please try again.' });
  }
};
export const chooseNotice = async (req: Request, res: Response) => {
  try {
    const me = (req as any).user;
    await phoneNotices.choose(me, req.body?.kind, req.body?.on);
    res.json({ success: true, data: await noticeChoices(me) });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Your choice could not be saved. Please try again.' });
  }
};
export const signOutMyDevice = async (req: Request, res: Response) => {
  try {
    const me = (req as any).user;
    await endDeviceOf(me.clientId, me.id, req.params.id as string);
    recordAccountEvent({ clientId: me.clientId, accountUserId: me.id, actorUserId: me.id, action: 'DEVICE_SIGNED_OUT', ipAddress: req.ip });
    res.json({ success: true, message: 'That device is signed out.' });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'The device could not be signed out. Please try again.' });
  }
};

// Self-service, name only. Deliberately NOT password, role, or status -- passwords for a
// client's staff are set once by a Super Admin/Admin (auto-generated or custom) and stay
// permanent; only Team & Users (team.controller.ts, gated by `admin:users`) can ever change
// one, and role/status changes go through that same admin-only flow to avoid a
// privilege-escalation bug where a user edits their own access level.
export const updateMyProfile = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const { name } = req.body;

    const data: { name?: string } = {};
    if (typeof name === 'string' && name.trim()) data.name = name.trim();

    if (Object.keys(data).length === 0) {
      return res.status(400).json({ success: false, message: 'Nothing to update' });
    }

    const updated = await prisma.user.update({ where: { id: authUser.id }, data });
    // The session read that follows is answered from the identity cache, which still held the old
    // name: Settings said "Profile updated" over the old name for up to its 30 seconds.
    forgetIdentity(authUser.id);
    res.json({ success: true, data: { id: updated.id, name: updated.name, email: updated.email } });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Failed to update profile' });
  }
};

async function workspacesWithNames(clientIds: string[]) {
  const settings = await prisma.clientSettings.findMany({ where: { clientId: { in: clientIds } }, select: { clientId: true, businessName: true } }).catch(() => []);
  const nameOf = new Map(settings.map(s => [s.clientId, s.businessName]));
  return clientIds.map(clientId => ({ clientId, businessName: nameOf.get(clientId) || null }));
}

export const session = async (req: Request, res: Response) => {
  try {
    // Expecting requireAuth middleware to have populated req.user
    const user = (req as any).user;

    if (!user) {
      return res.status(401).json({ success: false, authenticated: false });
    }

    // Read straight from the account rather than the cached identity: it changes once in a
    // person's life, and a stale "never seen the tour" would show it to them a second time.
    //
    // Never at the cost of signing in: between a deploy and its migration the column may not be
    // there yet, and "could not check the tour" must not become "could not sign in". Unknown is
    // treated as "already seen", because showing a tour twice is worse than not showing it.
    res.json(await sessionBody(user));
  } catch (error: any) {
    res.status(500).json({ success: false, authenticated: false });
  }
};

/**
 * The answer to "who is this?", built once: the app's /auth/session and the service route other
 * modules ask (CRM, /api/v1/internal/session) give exactly the same shape from the same checks.
 */
async function modulesOf(clientId: string): Promise<{ modules: string[]; known: boolean }> {
  // The one record of the client's modules (client_modules, 26 Nov 2026); a client with none recorded is Inventory plus
  // its feed subscriptions, as before. Inventory is listed only when on: a CRM-only client signs in here too.
  const [rows, subs] = await Promise.all([
    prisma.clientModule.findMany({ where: { clientId }, select: { module: true, on: true } }).catch(() => null),
    prisma.moduleSubscription.findMany({ where: { clientId }, select: { module: true }, orderBy: { module: 'asc' } }).catch(() => null)
  ]);
  // Could not be read just now: the person still gets in, and nobody is told an app is off (`apps` is left out).
  const known = !!rows && !!subs;
  const feeds = (subs ?? []).map(s => s.module);
  if (!rows?.length) return { known, modules: ['inventory', ...feeds.filter(m => m !== 'inventory')] };
  const on = new Set(rows.filter(r => r.on).map(r => r.module));
  if (!rows.some(r => r.module === 'inventory')) on.add('inventory');
  // The Console's switch decides: a feed left behind does not turn a module back on.
  const off = new Set(rows.filter(r => !r.on).map(r => r.module));
  for (const m of feeds) if (!off.has(m)) on.add(m);
  return { known, modules: ['inventory', 'pos', 'crm', 'boutique', 'logistics'].filter(m => on.has(m)).concat([...on].filter(m => !['inventory', 'pos', 'crm', 'boutique', 'logistics'].includes(m))) };
}

async function sessionBody(user: UserWithRoles) {
    const own = await prisma.user
      .findUnique({ where: { id: user.id }, select: { tourSeenAt: true, locationIds: true } })
      .catch(() => ({ tourSeenAt: new Date(0), locationIds: [] as string[] }));
    const [{ modules, known }, shop] = await Promise.all([modulesOf(user.clientId), workspacesWithNames([user.clientId])]);

    return {
      success: true,
      authenticated: true,
      user: {
        id: user.id,
        tourSeenAt: own?.tourSeenAt ?? null,
        // The stores this person works in (Team members), stock_locations ids. [] = all stores. For other
        // modules: CRM limits its Sales dashboard and At the door to these. Inventory's screens ignore it.
        locationIds: own?.locationIds ?? [],
        name: user.name,
        email: user.email,
        roles: user.roles, // from normalized req.user (UserWithRoles.roles is the array field — there is no singular `role`)
        // Expanded, for the same reason as at login: the browser has no implication logic, so
        // it must be told what the grants actually confer, not only what was ticked -- plus the
        // owner's '*' where it is still carried by role name rather than by a grant.
        permissions: Array.from(expandPermissions(
          holdsEverything(user.permissions, user.roles) && !(user.permissions || []).includes(WILDCARD_PERMISSION)
            ? [...(user.permissions || []), WILDCARD_PERMISSION]
            : (user.permissions || [])
        )) // Inventory RBAC, not module entitlements
      },
      client: {
        id: user.clientId,
        name: shop[0]?.businessName ?? null
      },
      // Inventory always; 'crm' when the shop has switched ScaleEzy CRM on (module_subscriptions), so
      // the app shows "Open in CRM" where a feature has moved. Later modules join the same way.
      modules,
      // The ScaleEzy apps THIS PERSON may open (services/app-switch): "Switch app" shows when there are two or more. Support
      // looking at the shop from the Console stays in Inventory.
      // Left out, never empty, when the shop's apps could not be read: CRM refuses on this list.
      apps: !known ? undefined : user.signIn?.viaConsole ? appsOf(user, modules).filter(a => a === 'inventory') : appsOf(user, modules),
      // What CRM now does instead of Inventory for this shop (services/crm-handover), null without CRM:
      // e.g. profile -> the customer page shows offers, dates and delete read only, with a link to CRM.
      crmMoved: await crmHandover.get(user.clientId).catch(() => null)
    };
}

/** For another module's server: the same session answer from the user's token, or null if it is not a live sign-in. */
export async function sessionForToken(token: string) {
  const found = await identityFromToken(token);
  return found.ok ? sessionBody(found.user) : null;
}

/** End the sign-in a token belongs to, in every app on that device. A token already refused has nothing to end. */
export async function endSessionOf(token: string): Promise<void> {
  const found = await identityFromToken(token);
  if (found.ok && found.user.signIn) await endSignIn(found.user.signIn);
}

type Refused = { status: number; body: { success: false; reason?: string; authenticated?: false; message: string } };
const refused = (status: number, message: string, reason?: string): Refused => ({ status, body: { success: false, ...(reason ? { reason } : {}), message } });

/** A ticket that opens `app` for the person this token belongs to (PLAN-one-login.md). */
export async function ticketFor(token: string, app: unknown, challenge: unknown): Promise<{ ticket: string } | Refused> {
  if (!isTicketApp(app) || !isChallenge(challenge)) return refused(400, APP_SAY.bad);
  const found = await identityFromToken(token);
  if (!found.ok) return { status: 401, body: { success: false, authenticated: false, message: 'Your sign-in has ended. Please sign in again.' } };
  const { user } = found;
  const { modules, known } = await modulesOf(user.clientId);
  if (!known) return refused(503, APP_SAY.busy);
  if (user.signIn?.viaConsole || !appsOf(user, modules).includes(app)) return refused(403, APP_SAY.notAllowed, 'app_not_allowed');
  // A token from before sign-ins had an id: the other app starts one of its own, for as long as a sign-in lasts.
  const signIn = user.signIn ?? { id: crypto.randomUUID(), until: new Date(Date.now() + 24 * 60 * 60 * 1000) };
  // The token's own version, not the newest: a password changed at this very moment ends the ticket too.
  return { ticket: await makeTicket({ app, challenge, user, sessionVersion: found.sessionVersion, signIn }) };
}

/** The other side: a ticket and its secret become a sign-in for `app`. Asked again now: the person and the app may have changed. */
export async function openWithTicket(app: TicketApp, ticket: unknown, verifier: unknown): Promise<{ token: string; session: Awaited<ReturnType<typeof sessionBody>> } | Refused> {
  const t = await takeTicket(app, ticket, verifier);
  if (!t) return refused(410, APP_SAY.expired, 'ticket_expired');
  const token = AuthService.generateToken({ userId: t.userId, clientId: t.clientId, sessionVersion: t.sessionVersion, signIn: { id: t.signInId, until: t.signInUntil } });
  const session = await sessionForToken(token);
  if (!session) return refused(410, APP_SAY.expired, 'ticket_expired');
  if (!session.apps) return refused(503, APP_SAY.busy);
  if (!session.apps.includes(app)) return refused(403, APP_SAY.notAllowed, 'app_not_allowed');
  return { token, session };
}

/** Inventory's own page asks for a ticket to open another app. */
export const appTicket = async (req: Request, res: Response) => {
  try {
    const token = req.cookies?.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '');
    const out = await ticketFor(token, req.body?.app, req.body?.challenge);
    if ('status' in out) return res.status(out.status).json(out.body);
    res.json({ success: true, ticket: out.ticket });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'The app could not be opened just now. Please try again.' });
  }
};

/** Inventory opened from another app: the ticket becomes this browser's sign-in. */
export const appOpen = async (req: Request, res: Response) => {
  try {
    const out = await openWithTicket('inventory', req.body?.ticket, req.body?.verifier);
    if ('status' in out) return res.status(out.status).json(out.body);
    res.cookie('token', out.token, authCookieOptions);
    res.json({ success: true });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Inventory could not be opened just now. Please try again.' });
  }
};

/** ScaleEzy support opened this shop from Super Admin (services/super-admin): the ticket becomes this browser's sign-in, for the visit. */
export const visitEnter = async (req: Request, res: Response) => {
  try {
    const { enterVisit } = await import('../services/super-admin');
    const out = await enterVisit(req.body?.ticket, req.body?.verifier);
    if (!out || !(await sessionForToken(out.token))) return res.status(410).json({ success: false, reason: 'ticket_expired', message: APP_SAY.expired });
    res.cookie('token', out.token, authCookieOptions);
    res.json({ success: true, data: out.visit });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'The shop could not be opened just now. Please try again.' });
  }
};

/** The end of that visit: the sign-in stops working everywhere, and the shop's record says how long it lasted. */
export const visitLeave = async (req: Request, res: Response) => {
  try {
    const signIn = (req as any).user?.signIn;
    if (signIn?.viaConsole) {
      await endSignIn(signIn);
      await prisma.platformAdminSession.updateMany({ where: { id: signIn.id, endedAt: null }, data: { endedAt: new Date() } });
      res.clearCookie('token', clearCookieOptions);
    }
    res.json({ success: true });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'The visit could not be ended just now. Please try again.' });
  }
};

/**
 * Lets a Super Admin change their OWN password.
 *
 * The only self-service password change in the product, and deliberately so. Everyone else's
 * password is set for them by a Super Admin or Admin and stays permanent -- a shop assistant
 * who changes their own leaves nobody able to help them back in. The owner is different: they
 * have no one above them to reset it.
 *
 * The current password is required. A session left open on a shop-floor machine is otherwise
 * enough to lock the owner out of their own workspace.
 *
 * BOTH stored copies are updated together, in one write. The bcrypt hash is what login checks;
 * the encrypted copy is what the platform console and the Team screen show when someone asks
 * to see it. Updating one without the other leaves the console confidently displaying a
 * password that no longer works -- worse than showing nothing, because the person reading it
 * has no reason to doubt it.
 */
export const changeMyPassword = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const { currentPassword, newPassword } = req.body ?? {};

    // The account owner, identified by the '*' grant rather than by the role NAME this used to
    // compare against. Same people, but the authority is now a row that can be seen and moved,
    // and a shop that renames its owner role keeps working.
    if (!holdsEverything(authUser?.permissions, authUser?.roles)) {
      return res.status(403).json({
        success: false,
        message: 'Only the owner can change their own password here. Ask the owner or an admin to set yours.'
      });
    }

    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ success: false, message: 'The new password must be at least 8 characters' });
    }
    if (typeof currentPassword !== 'string' || !currentPassword) {
      return res.status(400).json({ success: false, message: 'Enter your current password' });
    }

    const user = await prisma.user.findUnique({ where: { id: authUser.id } });
    if (!user) return res.status(404).json({ success: false, message: 'Account not found' });

    const matches = await AuthService.comparePassword(currentPassword, user.password);
    if (!matches) {
      // 400, not 401: the app treats every 401 as "your session has ended" and signs the person out
      // -- so mistyping your current password logged you out of the account you were securing.
      return res.status(400).json({ success: false, message: 'That is not your current password' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, message: 'The new password is the same as the current one' });
    }

    // Both copies: the hash signs people in, and the encrypted copy is what Team & Users and the
    // platform console show. The session number goes up, ending every other sign-in of this account --
    // the reason people change a password is usually that someone else may know it.
    const changed = await prisma.user.update({
      where: { id: user.id },
      data: {
        password: await AuthService.hashPassword(newPassword),
        passwordEncrypted: encryptCredential(newPassword),
        sessionVersion: { increment: 1 }
      }
    });
    forgetIdentity(user.id);
    recordAccountEvent({ clientId: changed.clientId, accountUserId: changed.id, actorUserId: changed.id, action: 'PASSWORD_CHANGED', ipAddress: req.ip });
    // This device stays signed in, on a token carrying the new number.
    const pass = await carryOn(authUser.signIn?.id, changed);
    if (!pass) res.cookie('token', AuthService.generateToken({ userId: changed.id, clientId: changed.clientId, sessionVersion: changed.sessionVersion }), authCookieOptions);

    // Not emailed. The person who changed it is the person holding it, and mailing a password
    // to someone who just typed it adds a copy in an inbox for no benefit.
    res.json({ success: true, data: { changed: true, ...(pass ? { pass } : {}) } });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500, message: 'Failed to change the password' });
  }
};

/**
 * "I have seen the tour."
 *
 * Written once and never unset: the tour is for somebody's first visit, and a second one would be
 * an interruption. Saying it twice is harmless, so a lost answer or a double press costs nothing.
 */
export const markTourSeen = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    if (!authUser) return res.status(401).json({ success: false, message: 'Sign in first.' });

    const existing = await prisma.user.findUnique({ where: { id: authUser.id }, select: { tourSeenAt: true } });
    const tourSeenAt = existing?.tourSeenAt
      ?? (await prisma.user.update({ where: { id: authUser.id }, data: { tourSeenAt: new Date() }, select: { tourSeenAt: true } })).tourSeenAt;

    res.json({ success: true, data: { tourSeenAt } });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Could not save that. It is only the tour, so carry on.' });
  }
};

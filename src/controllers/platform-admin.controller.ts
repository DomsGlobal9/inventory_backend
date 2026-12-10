import { isSells } from '../services/shop-setup';
import { boutiqueTaken } from '../services/boutique';
import { normalisePhone } from '../lib/phone';
import { Request, Response } from 'express';
import { lockedFor, recordFailure, clearFailures, loginKey, tooManyMessage } from '../lib/loginThrottle';
import { offersHealthService, tillHealthService } from '../services/platform-health';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { platformAdminService } from '../services/platform-admin.service';
import { serviceCredentialService } from '../services/tryon';
import { tryOnUsageService } from '../services/tryon';
import { catalogChargesFor } from '../services/tryon';
import { authCookieOptions, platformAdminCookieOptions, clearCookieOptions } from '../lib/cookies';
import { respondWithError } from '../utils/respondWithError';

const cookieOptions = platformAdminCookieOptions;

export const login = async (req: Request, res: Response) => {
  try {
    const { password } = req.body;
    const email = typeof req.body.email === 'string' ? req.body.email.trim() : '';
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Missing credentials' });
    }

    // The console can delete a shop: guessing its passwords is throttled the same way (lib/loginThrottle).
    const throttleKey = loginKey('admin', email);
    const wait = lockedFor(throttleKey);
    if (wait > 0) {
      res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
      return res.status(429).json({ success: false, message: tooManyMessage(wait) });
    }

    const admin = await prisma.platformAdmin.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    if (!admin || admin.status !== 'ACTIVE') {
      recordFailure(throttleKey);
      return res.status(401).json({ success: false, message: 'Invalid credentials or inactive admin' });
    }

    const isValid = await AuthService.passwordMatches(password, admin.password);
    if (!isValid) {
      recordFailure(throttleKey);
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
    clearFailures(throttleKey);

    const token = AuthService.generatePlatformAdminToken({ platformAdminId: admin.id, sessionVersion: admin.sessionVersion });
    res.cookie('platform_admin_token', token, cookieOptions);

    res.json({ success: true, data: { admin: { id: admin.id, name: admin.name, email: admin.email } } });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Login failed' });
  }
};

export const logout = async (req: Request, res: Response) => {
  // Signing out of the console MUST also drop the client `token` cookie that
  // assumeClient minted. That cookie is a fully-privileged 24h tenant session and
  // authenticates on its own, so clearing only platform_admin_token left whoever
  // used the machine next signed in as the last-impersonated boutique's Super Admin.
  //
  // maxAge is deliberately omitted from the clear options: clearCookie merges the
  // caller's options over its own `expires: new Date(1)`, and res.cookie then
  // recomputes expires from maxAge -- so passing the 8h cookieOptions through
  // re-issued the cookie for another 8 hours instead of deleting it.
  const clearOptions = clearCookieOptions;

  try {
    const token = req.cookies?.platform_admin_token;
    if (token) {
      const decoded = AuthService.verifyPlatformAdminToken(token);
      if (decoded?.sub) await platformAdminService.endOpenSessionsForAdmin(decoded.sub);
    }
  } catch {
    // An expired/invalid token still deserves a clean logout -- never block it.
  }

  res.clearCookie('platform_admin_token', clearOptions);
  res.clearCookie('token', clearOptions);
  res.json({ success: true, message: 'Logged out successfully' });
};

export const session = async (req: Request, res: Response) => {
  const admin = (req as any).platformAdmin;
  res.json({ success: true, authenticated: true, admin });
};

export const listClients = async (_req: Request, res: Response) => {
  try {
    const clients = await platformAdminService.listClients();
    res.json({ success: true, data: clients });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load clients' });
  }
};

export const listAllUsers = async (_req: Request, res: Response) => {
  try {
    const users = await platformAdminService.listAllUsers();
    res.json({ success: true, data: users });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load users' });
  }
};

const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const STATE_CODE = /^(0[1-9]|1[0-9]|2[0-46-9]|3[0-8]|97|99)$/;
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * The onboarding form, checked here so a new shop starts with real details, not blanks: the owner's
 * mobile (their WhatsApp: login details, the nightly Day Book), and the shop's phone, address,
 * first store and -- only if registered -- GSTIN. GST stays optional: no GSTIN, no GST.
 */
export function readOnboardingForm(b: any) {
  const companyName = text(b.companyName, 120), adminName = text(b.adminName, 120), adminEmail = text(b.adminEmail, 160).toLowerCase();
  if (!companyName) return { problem: 'Type the shop\'s name.' };
  if (!adminName) return { problem: 'Type the owner\'s name.' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) return { problem: 'Type the owner\'s email address, like owner@shop.in.' };
  const mobile = normalisePhone(b.ownerPhone);
  if (!mobile.ok) return { problem: `Owner's mobile: ${mobile.reason.replace("the customer's", 'the owner\'s')}` };
  const shopPhone = text(b.shopPhone, 30);
  if (shopPhone && !/^[0-9+()\-\s]{6,30}$/.test(shopPhone)) return { problem: 'Use digits, spaces, + and - only for the shop phone.' };
  const pin = text(b.pin, 6);
  if (pin && !/^[1-9][0-9]{5}$/.test(pin)) return { problem: 'A PIN code is 6 digits.' };
  let stateCode = text(b.stateCode, 2);
  if (stateCode && !STATE_CODE.test(stateCode)) return { problem: 'Choose the state from the list.' };
  // One-switch onboarding (26 Nov 2026): the modules the client starts with. Left out: Inventory, as before.
  const MODS = ['inventory', 'pos', 'crm', 'boutique', 'logistics'];
  let modules: string[] = ['inventory'];
  if (b.modules !== undefined) {
    if (!Array.isArray(b.modules) || b.modules.some((m: unknown) => typeof m !== 'string' || !MODS.includes(m))) return { problem: `Choose the client's modules from: ${MODS.join(', ')}.` };
    modules = [...new Set(b.modules as string[])];
    if (!modules.length) return { problem: 'Choose at least one module for the client.' };
    if (modules.includes('logistics') && !modules.includes('inventory')) return { problem: 'Logistics ships orders made in Inventory: choose Inventory too.' };
  }
  // What the shop sells is ScaleEzy's choice, made here (27 Nov 2026): required for a client with Inventory.
  if (modules.includes('inventory') && !isSells(b.sells)) return { problem: 'Choose what the shop sells: ready-made garments, fabrics, or both.' };
  const tenantRaw = typeof b.boutiqueTenant === 'string' ? b.boutiqueTenant.trim() : '';
  if (tenantRaw.length > 63) return { problem: 'The boutique account is at most 63 characters.' };
  const tenantIn = tenantRaw.toLowerCase();
  if (tenantIn && !/^[a-z0-9][a-z0-9_-]{1,62}$/.test(tenantIn)) return { problem: 'The boutique account is letters, numbers and dashes, like lakshmi-boutique.' };
  if (modules.includes('boutique') && !tenantIn) return { problem: 'Boutique: type the Boutique app account that runs this shop.' };
  if (tenantIn && !modules.includes('boutique')) modules.push('boutique');
  const gstin = text(b.gstin, 15).toUpperCase().replace(/\s/g, '');
  if (gstin) {
    if (!GSTIN.test(gstin)) return { problem: 'A GSTIN is 15 characters, like 37ABCDE1234F1Z5. Leave it blank if the shop is not registered.' };
    if (stateCode && stateCode !== gstin.slice(0, 2)) return { problem: `The GSTIN starts with ${gstin.slice(0, 2)}, so the shop is in state ${gstin.slice(0, 2)}. Choose that state, or check the GSTIN.` };
    stateCode = gstin.slice(0, 2);
  }
  return {
    companyName, adminName, adminEmail, modules,
    ownerPhone: mobile.value,
    shopPhone: shopPhone || null,
    address: text(b.address, 200) || null,
    city: text(b.city, 60) || null,
    stateCode: stateCode || null,
    pin: pin || null,
    storeName: text(b.storeName, 60) || null,
    gstin: gstin || null,
    // What the shop sells (set by ScaleEzy; null only for a client without Inventory), and its boutique.
    sells: isSells(b.sells) ? b.sells : null,
    boutiqueTenant: text(b.boutiqueTenant, 63).toLowerCase() || null
  };
}

export const onboardClient = async (req: Request, res: Response) => {
  try {
    const form = readOnboardingForm(req.body ?? {});
    if ('problem' in form) return res.status(400).json({ success: false, message: form.problem });
    const { companyName, adminName, adminEmail, modules, ...more } = form;
    // A boutique account already linked to another shop is refused before anything is made.
    if (more.boutiqueTenant && await boutiqueTaken(more.boutiqueTenant)) {
      return res.status(409).json({ success: false, message: `The boutique account "${more.boutiqueTenant}" is already used by another shop. Check the name, or disable it there first.` });
    }

    const result = await platformAdminService.onboardClient(companyName, adminName, adminEmail, null, { ...more, modules });

    // One-switch onboarding: the client and its modules are recorded, and every module it has is told (it connects by
    // itself; the client page's Connections checklist shows how far each has got).
    const cm = await import('../services/client-modules');
    const by = { userId: String((req as any).platformAdmin?.id ?? 'console'), name: `${(req as any).platformAdmin?.name ?? 'ScaleEzy'} (ScaleEzy Console)` };
    await cm.ensureClient(result.clientId, companyName, by);
    const wanted = Object.fromEntries(cm.MODULES.map(m => [m, modules.includes(m)]));
    // quiet: the welcome email above already names every app the client starts with.
    const set = await cm.setModules(result.clientId, { modules: wanted, by, source: 'console', name: companyName, boutique: more.boutiqueTenant ? { tenant: more.boutiqueTenant } : null, quiet: true })
      .catch((e: any) => ({ problem: e?.message ?? 'The modules could not all be switched on.' }));
    (result as any).modules = 'problem' in set ? { problem: set.problem } : { on: set.modules, told: set.told };

    // The workspace did not exist when the request arrived, so the audit middleware has no id
    // to take from the URL. Hand it the one we just created, or the trail records that a
    // client was made and not which.
    (res as any).locals.auditTargetId = result.clientId;
    (res as any).locals.auditTargetLabel = `${companyName} (${result.clientId})`;

    res.status(201).json({ success: true, data: result });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to onboard client' });
  }
};

export const getClient = async (req: Request, res: Response) => {
  try {
    const clientId = req.params.clientId as string;
    const [summary, users] = await Promise.all([
      platformAdminService.getClientSummary(clientId),
      platformAdminService.getClientUsers(clientId)
    ]);
    // A clientId is only real if users exist under it -- there's no Client table to check
    // against. Without this, a mistyped URL or a chip pointing at an emptied tenant
    // rendered a convincing but entirely fabricated overview (0 users, Rs 0, "Not
    // Started") complete with a live "View Inventory Data" button. This mirrors the guard
    // assumeClient already applies.
    // This also keeps out a boutique-only shop (made by the boutique app, no logins): it is
    // the boutique's, and the Console shows nothing about it.
    if (summary.userCount === 0) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    res.json({ success: true, data: { ...summary, users } });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load client' });
  }
};

export const assumeClient = async (req: Request, res: Response) => {
  try {
    const clientId = req.params.clientId as string;
    const platformAdminId = (req as any).platformAdmin.id;

    const candidates = await prisma.user.findMany({
      where: { clientId, status: 'ACTIVE' },
      include: { roles: { include: { role: true } } },
      orderBy: { createdAt: 'asc' }
    });

    if (candidates.length === 0) {
      return res.status(404).json({ success: false, message: 'No active users found for this client' });
    }

    const superAdminUser = candidates.find((u: any) => u.roles.some((ur: any) => ur.role.name === 'SUPER_ADMIN'));
    const assumedUser = superAdminUser || candidates[0];

    const session = await platformAdminService.assumeClient(platformAdminId, clientId);

    const clientToken = AuthService.generateToken({ userId: assumedUser.id, clientId, sessionVersion: assumedUser.sessionVersion });
    res.cookie('token', clientToken, authCookieOptions);

    res.json({
      success: true,
      data: {
        sessionId: session.id,
        clientId,
        assumedAsFullAccess: !!superAdminUser
      }
    });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to assume client session' });
  }
};

export const endAssumedSession = async (req: Request, res: Response) => {
  try {
    const sessionId = req.params.sessionId as string;
    await platformAdminService.endAssumedSession(sessionId);
    res.clearCookie('token', cookieOptions);
    res.json({ success: true, message: 'Assumed session ended' });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to end session' });
  }
};

export const listAuditLog = async (_req: Request, res: Response) => {
  try {
    const log = await platformAdminService.listAuditLog();
    res.json({ success: true, data: log });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load audit log' });
  }
};

/** Offers and Shopify across every shop, worst first. Read only. */
export const getOffersHealth = async (_req: Request, res: Response) => {
  try {
    const data = await offersHealthService.overview();
    res.json({ success: true, data });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load offers and Shopify health' });
  }
};

export const getTillHealth = async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await tillHealthService.overview() });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load till link health' });
  }
};

export const listClientErrors = async (_req: Request, res: Response) => {
  try {
    const errors = await platformAdminService.listClientErrors();
    res.json({ success: true, data: errors });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load client errors' });
  }
};

export const listSupportTickets = async (_req: Request, res: Response) => {
  try {
    const tickets = await platformAdminService.listAllSupportTickets();
    res.json({ success: true, data: tickets });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load support tickets' });
  }
};

export const getSupportTicket = async (req: Request, res: Response) => {
  try {
    const ticket = await platformAdminService.getSupportTicket(req.params.id as string);
    if (!ticket) return res.status(404).json({ success: false, message: 'Ticket not found' });
    res.json({ success: true, data: ticket });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to load ticket' });
  }
};

export const replyToSupportTicket = async (req: Request, res: Response) => {
  try {
    const admin = (req as any).platformAdmin;
    const { body } = req.body;
    if (!body) return res.status(400).json({ success: false, message: 'body is required' });

    const message = await platformAdminService.replyToSupportTicket(req.params.id as string, admin.name, body);
    if (!message) return res.status(404).json({ success: false, message: 'Ticket not found' });
    res.status(201).json({ success: true, data: message });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to send reply' });
  }
};

export const updateSupportTicketStatus = async (req: Request, res: Response) => {
  try {
    const { status } = req.body;
    if (!['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const ticket = await platformAdminService.updateSupportTicketStatus(req.params.id as string, status);
    res.json({ success: true, data: ticket });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'Failed to update ticket' });
  }
};

export const viewUserPassword = async (req: Request, res: Response) => {
  try {
    const result = await platformAdminService.viewUserPassword(req.params.id as string);
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to view password' });
  }
};

export const setUserPassword = async (req: Request, res: Response) => {
  try {
    const { customPassword } = req.body;
    const result = await platformAdminService.setUserPassword(req.params.id as string, customPassword);
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to set password' });
  }
};

// ─── PLATFORM ADMINS ──────────────────────────────────────────────────────────
// Every account here can read and act on every tenant, so these are deliberately few and
// explicit: list, add, activate/deactivate, and issue a new password. There is no "view
// password" -- none is stored in a recoverable form.

export const listPlatformAdmins = async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await platformAdminService.listPlatformAdmins() });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to list platform admins' });
  }
};

export const createPlatformAdmin = async (req: Request, res: Response) => {
  try {
    const { name, email, customPassword } = req.body ?? {};
    if (!name?.trim() || !email?.trim()) {
      return res.status(400).json({ success: false, message: 'Name and email are required' });
    }
    const result = await platformAdminService.createPlatformAdmin({ name, email, customPassword });
    res.status(201).json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to add platform admin' });
  }
};

export const setPlatformAdminStatus = async (req: Request, res: Response) => {
  try {
    const { status } = req.body ?? {};
    if (status !== 'ACTIVE' && status !== 'INACTIVE') {
      return res.status(400).json({ success: false, message: 'Status must be ACTIVE or INACTIVE' });
    }
    const result = await platformAdminService.setPlatformAdminStatus({
      adminId: req.params.id as string,
      status,
      // Guards against locking yourself out, so it needs to know who is asking.
      requesterId: (req as any).platformAdmin?.id
    });
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to update platform admin' });
  }
};

export const resetPlatformAdminPassword = async (req: Request, res: Response) => {
  try {
    const result = await platformAdminService.resetPlatformAdminPassword({
      adminId: req.params.id as string,
      customPassword: req.body?.customPassword
    });
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to reset the password' });
  }
};

// ─── SUSPEND AND DELETE A CLIENT ──────────────────────────────────────────────

export const setClientSuspended = async (req: Request, res: Response) => {
  try {
    const { suspended } = req.body ?? {};
    if (typeof suspended !== 'boolean') {
      return res.status(400).json({ success: false, message: 'suspended must be true or false' });
    }
    const result = await platformAdminService.setClientSuspended(req.params.clientId as string, suspended);
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to update the client' });
  }
};

/** What a deletion would destroy. Read before anyone is asked to confirm it. */
export const previewClientDeletion = async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await platformAdminService.previewClientDeletion(req.params.clientId as string) });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to read the client' });
  }
};

/**
 * Erases a client.
 *
 * The confirmation text must equal the client id exactly, and it is checked HERE as well as in
 * the service. Two checks for one rule looks redundant until you consider what each protects
 * against: this one stops a request that never went through the UI, and the service's stops a
 * future caller of our own from skipping the ceremony.
 *
 * DELETE with a body rather than a query parameter, so the confirmation cannot end up in a
 * server access log, a browser history entry, or a link someone can be tricked into following.
 */
export const deleteClient = async (req: Request, res: Response) => {
  try {
    const clientId = req.params.clientId as string;
    const { confirmation } = req.body ?? {};

    if (confirmation !== clientId) {
      return res.status(400).json({
        success: false,
        message: `Type the client id exactly to confirm: ${clientId}`
      });
    }

    const admin = (req as any).platformAdmin;
    // Logged before the attempt, not after. If this goes wrong mid-way there must still be a
    // record of who asked for it and when.
    console.warn(`[DeleteClient] ${admin?.email ?? 'unknown admin'} is erasing client "${clientId}"`);

    const result = await platformAdminService.deleteClientCompletely(clientId, confirmation, { userId: String(admin?.id ?? 'console'), name: `${admin?.name ?? admin?.email ?? 'ScaleEzy'} (ScaleEzy Console)` });
    console.warn(`[DeleteClient] "${clientId}" erased by ${admin?.email ?? 'unknown admin'}`);

    res.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[DeleteClient] failed and rolled back:', error?.message);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to delete the client' });
  }
};

// ─── A CLIENT'S SERVICE KEYS ──────────────────────────────────────────────────
// Generated in the gateway, pasted here. The gateway owns identity, quota and metering; this
// is a copy held so the inventory module can present it on the client's behalf.

/**
 * Every service a client can be given a key for.
 *
 * Listed rather than inferred from the rows that exist, so a service a client has NOT been
 * given still appears on the page with somewhere to paste a key. Deriving it from stored rows
 * would show an admin only what is already set up -- which is the opposite of what this screen
 * is for.
 */
const KEYED_SERVICES = ['CATALOG_TRYON', 'SHOPPER_TRYON'] as const;
type KeyedService = (typeof KEYED_SERVICES)[number];

const asKeyedService = (value: unknown): KeyedService =>
  KEYED_SERVICES.includes(value as KeyedService) ? (value as KeyedService) : 'CATALOG_TRYON';

export const getClientServiceKeys = async (req: Request, res: Response) => {
  try {
    const clientId = req.params.clientId as string;
    res.json({
      success: true,
      data: await Promise.all(
        KEYED_SERVICES.map(service => serviceCredentialService.describe(clientId, service))
      )
    });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to read the keys' });
  }
};

/**
 * Saves a client's key for a service.
 *
 * Validated against the gateway before it is stored -- see setKey. A key that does not work is
 * refused here rather than accepted and discovered later by a merchant meeting a 401.
 */
export const setClientServiceKey = async (req: Request, res: Response) => {
  try {
    const admin = (req as any).platformAdmin;
    const { key, service } = req.body ?? {};

    if (typeof key !== 'string' || !key.trim()) {
      return res.status(400).json({ success: false, message: 'Paste the key generated in the gateway' });
    }

    const result = await serviceCredentialService.setKey({
      clientId: req.params.clientId as string,
      // Anything unrecognised falls back to the catalog service rather than being rejected,
      // which is how this behaved when it was the only one -- an old console build that sends
      // no service still saves the key it means.
      service: asKeyedService(service),
      key,
      addedByAdmin: admin?.email ?? 'unknown admin'
    });

    // The key itself is never in this response. `result` is a summary built from the stored
    // row, and the only key-derived field on it is the prefix.
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to save that key' });
  }
};

export const revokeClientServiceKey = async (req: Request, res: Response) => {
  try {
    const result = await serviceCredentialService.revoke(
      req.params.clientId as string, asKeyedService(req.query.service)
    );
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to disconnect that key' });
  }
};

// ─── TRY-ON USAGE AND ALLOWANCE ───────────────────────────────────────────────

export const getClientTryOnUsage = async (req: Request, res: Response) => {
  try {
    const clientId = req.params.clientId as string;
    const service = asKeyedService(req.query.service);
    const [summary, daily] = await Promise.all([
      tryOnUsageService.summary(clientId, undefined, service),
      tryOnUsageService.daily(clientId, 30, service)
    ]);
    // Money only for the catalog service, and only from the shop's OWN key (charges.service).
    // Never fails the counts: it settles to a plain state on any trouble.
    const charges = service === 'CATALOG_TRYON'
      ? await catalogChargesFor(clientId, summary.month).catch(() => ({ state: 'NOT_ON' as const }))
      : null;
    res.json({ success: true, data: { summary, daily, charges } });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to read usage' });
  }
};

/** Sets a client's monthly allowance. An empty or null value means unlimited. */
export const setClientTryOnLimit = async (req: Request, res: Response) => {
  try {
    const admin = (req as any).platformAdmin;
    const raw = req.body?.monthlyLimit;
    const monthlyLimit = raw === null || raw === undefined || raw === '' ? null : Number(raw);

    const result = await tryOnUsageService.setMonthlyLimit(
      req.params.clientId as string, monthlyLimit, admin?.email ?? 'unknown admin',
      // The service comes from the body here rather than the query, because this is the only
      // one of the four that is a write with a body -- and an allowance set against the wrong
      // service is silently wrong rather than visibly broken.
      asKeyedService(req.body?.service)
    );
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to set the limit' });
  }
};

import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { verifyServiceToken } from '../middleware/service.middleware';
import { KioskError, assertKioskReady, catalogue, catalogueVersion, confirmLink, heart, usageCheck, usageRecord, verifyLink } from '../services/tryon-kiosk';

/**
 * /api/v1/service/tryon -- the shop-floor try-on kiosk (TryOn2Buy), 2 Dec 2026. See services/tryon-kiosk.
 *
 * Mounted on the service door ahead of its general check, because one route here (kiosk-link/verify) is called
 * BEFORE the caller knows which shop it is -- that is what it finds out. Every other route needs the pass to name
 * its shop, and the shop to have the kiosk switched on (Platform Console) and linked.
 *
 * The pass: RS256, signed with the module's own key, registered in TRUSTED_SERVICES_KEYS held to the scope
 * "tryon-kiosk"; at most 10 minutes.
 */
const router = Router();
const SCOPE = 'tryon-kiosk';
const MAX_LIFETIME_S = 10 * 60;

const fail = (res: Response, e: any, next: NextFunction) => {
  if (e instanceof KioskError) return res.status(e.statusCode).json({ success: false, error: e.code, message: e.message });
  next(e);
};

function kioskPass(needShop: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const s = (req as any).service as { issuer: string; scopes: string[]; clientId?: string; issuedAt?: number; expiresAt?: number } | undefined;
    if (!s) return res.status(401).json({ success: false, message: 'Send a service pass: Authorization: Bearer <a token signed with your key>.' });
    if (typeof s.issuedAt !== 'number' || typeof s.expiresAt !== 'number' || s.expiresAt - s.issuedAt > MAX_LIFETIME_S) {
      return res.status(401).json({ success: false, message: 'A service pass may last at most 10 minutes. Sign a new one.' });
    }
    if (!Array.isArray(s.scopes) || !s.scopes.includes(SCOPE)) return res.status(403).json({ success: false, message: `This pass does not hold ${SCOPE}.` });
    if (!needShop) return next();
    if (typeof s.clientId !== 'string' || !s.clientId) return res.status(400).json({ success: false, message: 'Say which shop: the pass needs clientId.' });
    try { await assertKioskReady(s.clientId); } catch (e) { return fail(res, e, next); }
    (req as any).kioskShop = s.clientId;
    res.setHeader('X-Inventory-Service', s.issuer);
    next();
  };
}

// Per module and shop: a kiosk screen browses a lot, but not 600 a minute.
const perShop = rateLimit({
  windowMs: 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `${(req as any).service?.issuer}|${(req as any).service?.clientId ?? 'none'}`,
  message: { success: false, message: 'Too many kiosk calls for this shop just now. Wait a few seconds and try again.' }
});
// Link checks are rare; guessing one is not.
const linkLimit = rateLimit({
  windowMs: 10 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `link|${(req as any).service?.issuer}`,
  message: { success: false, message: 'Too many link checks just now. Wait a few minutes.' }
});

router.use(verifyServiceToken);

router.post('/kiosk-link/verify', kioskPass(false), linkLimit, async (req, res, next) => {
  try { res.json({ success: true, data: await verifyLink(req.body?.token, (req as any).service.issuer) }); } catch (e) { fail(res, e, next); }
});

router.post('/kiosk-link/confirm', kioskPass(false), linkLimit, async (req, res, next) => {
  try { res.json({ success: true, data: await confirmLink(req.body?.token, (req as any).service.issuer) }); } catch (e) { fail(res, e, next); }
});

// "Has anything changed?": its own allowance (one a second per shop), so checking often never eats into browsing.
const versionLimit = rateLimit({
  windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `version|${(req as any).service?.issuer}|${(req as any).service?.clientId ?? 'none'}`,
  message: { success: false, message: 'Ask at most once a second whether the catalogue changed.' }
});
router.get('/catalogue/version', kioskPass(true), versionLimit, async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await catalogueVersion((req as any).kioskShop) }); } catch (e) { fail(res, e, next); }
});

router.get('/catalogue', kioskPass(true), perShop, async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await catalogue((req as any).kioskShop, req.query as any) }); } catch (e) { fail(res, e, next); }
});

router.post('/usage/check', kioskPass(true), perShop, async (req, res, next) => {
  try { res.json({ success: true, data: await usageCheck((req as any).kioskShop, req.body ?? {}) }); } catch (e) { fail(res, e, next); }
});

router.post('/usage', kioskPass(true), perShop, async (req, res, next) => {
  try { res.json({ success: true, data: await usageRecord((req as any).kioskShop, req.body ?? {}) }); } catch (e) { fail(res, e, next); }
});

router.post('/liked', kioskPass(true), perShop, async (req, res, next) => {
  try { res.json({ success: true, data: await heart((req as any).kioskShop, req.body ?? {}) }); } catch (e) { fail(res, e, next); }
});

router.use((req, res) => res.status(404).json({ success: false, message: `There is no kiosk route ${req.method} /api/v1/service/tryon${req.path}.` }));

export default router;

import express, { NextFunction, Request, Response, Router } from 'express';
import { isIP } from 'net';
import { env } from '../config/env';
import { requestLogger } from '../middleware/request-logger';
import { platformAuditService } from '../services/platform-audit.service';
import * as door from '../services/super-admin';
import { platformAdminConsoleRoutes } from './platform-admin.routes';

/**
 * The private door for ScaleEzy Super Admin (PLAN-super-admin.md): /api/internal/superadmin/...
 *
 * Behind it is the Platform Console's own router, so a button pressed in Super Admin runs exactly the code the Console
 * runs, and nothing is written twice. In front of it is a signature instead of the Console's cookie. Super Admin has
 * already checked who the person is and what they may do; their email comes along and is written in our audit log.
 *
 * Closed until SUPERADMIN_CONSOLE_KEY is set, and from the internet it does not exist: Super Admin calls it inside the
 * server, never through Cloudflare.
 */
const router = Router();
const say = (res: Response, status: number, message: string, code?: string) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });
const notHere = (_req: Request, res: Response) => say(res, 404, 'There is nothing at this address.');

router.use((req, res, next) => (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] ? notHere(req, res) : next()));
router.use((_req, res, next) => ((env.SUPERADMIN_CONSOLE_KEY ?? '').length < door.MIN_KEY_LENGTH
  ? say(res, 503, 'The Super Admin connection is not switched on in Inventory.', 'service_api_off') : next()));
router.use(requestLogger);
// The signature is over the bytes as they were sent, so they are read before anything parses them.
router.use(express.raw({ type: () => true, limit: '1mb' }));

router.use(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const [rawPath = '', query = ''] = req.originalUrl.split(/\?(.*)/s);
    let path: string;
    try { path = decodeURIComponent(rawPath); } catch { return say(res, 400, 'This address could not be read.'); }
    const header = (h: string) => { const v = req.headers[h]; return typeof v === 'string' ? v : ''; };
    const actor = header(door.HEADER.actor);
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const wrong = door.whatIsWrong(env.SUPERADMIN_CONSOLE_KEY!, { timestamp: header(door.HEADER.time), method: req.method, path, query, actor, address: header(door.HEADER.address), body }, header(door.HEADER.signature));
    if (wrong) return say(res, 401, wrong, 'bad_signature');
    const who = door.readActor(actor);
    if (!who) return say(res, 401, 'The administrator is missing from the request.', 'bad_signature');

    try { req.body = body.length ? JSON.parse(body.toString('utf8'), (_k, v) => (typeof v === 'string' ? v.split('\0').join('') : v)) : {}; } catch { return say(res, 400, 'The request could not be read.'); }
    if (req.body === null || typeof req.body !== 'object') return say(res, 400, 'The request could not be read.');
    (req as any).platformAdmin = await door.adminFor(who);
    door.markProven(req);
    // The audit log says where the person is, not where Super Admin's server is.
    if (isIP(header(door.HEADER.address))) Object.defineProperty(req, 'ip', { value: header(door.HEADER.address), configurable: true });
    res.set('Cache-Control', 'no-store');
    next();
  } catch (e) { next(e); }
});

router.get('/ping', (_req, res) => res.json({ success: true, data: { module: 'inventory', version: 1 } }));
router.post('/clients/:clientId/visit', async (req, res, next) => {
  try {
    const admin = (req as any).platformAdmin, clientId = String(req.params.clientId);
    const out = await door.startVisit(admin, clientId, req.body?.challenge);
    void platformAuditService.record({ platformAdminId: admin.id, adminEmail: admin.email, adminName: admin.name, action: 'ASSUME_CLIENT', targetType: 'CLIENT', targetId: clientId, targetLabel: clientId, ipAddress: req.ip ?? null });
    res.json({ success: true, data: out });
  } catch (e) { if (e instanceof door.VisitError) return say(res, e.statusCode, e.message); next(e); }
});

// What stays out: administrators are kept in Super Admin itself; a person's password is replaced, never read; a visit has
// its own way above; and the live line needs the Console's cookie.
router.use('/platform-admins', notHere);
router.use('/sessions', notHere);
router.use('/live', notHere);
router.all('/clients/:clientId/assume', notHere);
router.all('/users/:id/password/view', notHere);

router.use(platformAdminConsoleRoutes);
router.use(notHere);

export default router;

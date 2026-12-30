import express, { NextFunction, Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import { env } from '../config/env';
import { requestLogger } from '../middleware/request-logger';
import { isSaved, saveWebsiteLead, websiteLeadSchema, whatToCorrect } from '../services/website-leads';
import { HEADER, MIN_KEY_LENGTH, isGenuine } from '../services/website-leads/signing';

/**
 * "Request access" on www.scaleezy.com, passed on by the website's own server: POST /api/internal/website/leads.
 *
 * Unlike POST /api/v1/leads it asks for no WhatsApp code, so it takes signed calls only. A 400 names the boxes to correct.
 * Every other refusal means "not saved", and the website mails the team instead: no request is lost.
 */
const router = Router();
const say = (res: Response, status: number, message: string, more = {}) => res.status(status).json({ success: false, message, ...more });
const thanks = (res: Response) => res.status(201).json({ success: true, message: "Thank you. We have your details and someone will be in touch shortly." });

const perVisitor = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: env.SIGNUP_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (_req, res) => (res as Response).locals.lead.visitorIp ?? 'unknown',
  // Those whose address the website could not tell are not counted together: one would shut out the others.
  skip: (_req, res) => !(res as Response).locals.lead.visitorIp,
  message: { success: false, message: "You've already sent us a few requests. Please give us a little time to respond." }
});

router.use(requestLogger);
// The signature is over the bytes as they were sent, so they are read before anything parses them.
router.post('/leads', express.raw({ type: () => true, limit: '64kb' }), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const key = env.WEBSITE_LEADS_KEY ?? '';
    if (key.length < MIN_KEY_LENGTH) return say(res, 503, 'This is not switched on.');
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!isGenuine(key, req.get(HEADER.time) ?? '', body, req.get(HEADER.signature) ?? '')) return say(res, 401, 'The request could not be verified.');
    let sent: unknown;
    try { sent = JSON.parse(body.toString('utf8'), (_k, v) => (typeof v === 'string' ? v.split('\0').join('') : v)); } catch { return say(res, 400, 'The request could not be read.', { errors: {} }); }
    const read = websiteLeadSchema.safeParse(sent);
    if (!read.success) return say(res, 400, 'Please check the marked fields.', { errors: whatToCorrect(read.error) });
    // Sent again because our answer was lost: it is there already, and it does not count as another request.
    if (await isSaved(read.data.requestId)) return thanks(res);
    res.locals.lead = read.data;
    next();
  } catch (e) { next(e); }
}, perVisitor, async (_req: Request, res: Response, next: NextFunction) => {
  try { await saveWebsiteLead(res.locals.lead); thanks(res); } catch (e) { next(e); }
});
router.use((_req, res) => say(res, 404, 'There is nothing at this address.'));

export default router;

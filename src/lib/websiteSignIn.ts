import type { Request } from 'express';
import { env } from '../config/env';

/**
 * www.scaleezy.com has its own Log in and Forgot password pages (30 Dec 2026): email and password there, then on to the apps.
 *
 * It may do exactly that and nothing more. The website's origin is accepted on these paths; on every other route it
 * is a stranger like any other site, so a fault in a marketing page cannot read or change anything in a shop.
 */
const PATHS = new Set(['login', 'cookie-check', 'forgot-password', 'reset-password'].map(p => `/api/v1/auth/${p}`));
const origins = new Set(env.WEBSITE_ORIGINS.split(',').map(o => o.trim().replace(/\/$/, '')).filter(Boolean));

export const isWebsiteSignIn = (req: Request): boolean =>
  typeof req.headers.origin === 'string' && origins.has(req.headers.origin) && PATHS.has(req.path);

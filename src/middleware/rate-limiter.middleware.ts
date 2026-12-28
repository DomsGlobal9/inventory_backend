import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';
import { AuthService } from '../services/auth.service';

// Rate Limiter: 100 requests per minute per caller.
//
// This runs before `authenticate` (mounted at the /api level in server.ts, ahead of
// api.routes.ts's global auth check), so there is no verified req.user.clientId to key
// on yet at this point in the pipeline. Keying on the client-supplied `x-client-id`
// header instead was worse than not rate-limiting at all: any caller could rotate a
// fake header to dodge the limit, or spoof a real tenant's header to exhaust their
// bucket and DoS them. Falling back to express-rate-limit's default IP-based keying
// closes both of those — it can't be forged the same way.
//
// A signed-in person is counted as that person, not as their address (28 Dec 2026): Safari and iPhones reach us through the
// app's own address (frontend lib/config.ts), where many people share the website host's few addresses, and the tills and
// phones of one shop share its router. The login is verified here (its signature, not only read), so a made-up one counts
// against the address like anybody else's and cannot open a fresh allowance.
export function callerKey(req: Request): string {
  const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
  const token = req.cookies?.token || bearer;
  if (token) { try { return `person:${AuthService.verifyToken(token).sub}`; } catch { /* not a login of ours */ } }
  const admin = req.cookies?.platform_admin_token;
  if (admin) { try { return `admin:${AuthService.verifyPlatformAdminToken(admin).sub}`; } catch { /* nor this */ } }
  return ipKeyGenerator(req.ip ?? '');
}

export const tenantRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  // 100 per address per minute unless RATE_LIMIT_MAX says otherwise. Settable so a test server can run
  // suites that make more than 100 calls a minute, and so production can be raised without a code
  // change if several tills behind one shop's router share an address.
  max: Number(process.env.RATE_LIMIT_MAX) > 0 ? Number(process.env.RATE_LIMIT_MAX) : 100,
  keyGenerator: callerKey,
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  message: {
    success: false,
    message: 'Too many requests from this address, please try again after a minute'
  }
});

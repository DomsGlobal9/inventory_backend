/**
 * Who shares the 100 calls a minute? A signed-in person has their own count wherever they come from; anybody else, and
 * a made-up login, is counted by address (28 Dec 2026). No database, no network.
 *   npx tsx src/scripts/verify-caller-limit.ts
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import type { AddressInfo } from 'net';
process.env.RATE_LIMIT_MAX = '5';

let passed = 0, failed = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  if (got === want) { passed++; console.log(`  ok   ${name}`); } else { failed++; console.log(`  FAIL ${name} -> got ${got}, want ${want}`); }
};
(async () => {
  const { tenantRateLimiter } = await import('../middleware/rate-limiter.middleware');
  const { AuthService } = await import('../services/auth.service');
  const app = express(); app.set('trust proxy', 1); app.use(cookieParser()); app.use(tenantRateLimiter);
  app.get('/', (_q, res) => { res.send('ok'); });
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  /** How many of n calls got through. */
  const through = async (n: number, ip: string, headers: Record<string, string> = {}) => {
    let ok = 0; for (let i = 0; i < n; i++) if ((await fetch(url, { headers: { 'x-forwarded-for': ip, ...headers } })).status === 200) ok++; return ok;
  };
  const login = (userId: string) => AuthService.generateToken({ userId, clientId: 'shop-a', sessionVersion: 0 } as any);
  const cookie = (t: string) => ({ cookie: `token=${t}` });
  const HOST = '3.108.1.1';
  const asha = login('asha'), ravi = login('ravi');
  eq('Asha through the website host: her 5', await through(7, HOST, cookie(asha)), 5);
  eq('Ravi from the same address still has his own 5', await through(7, HOST, cookie(ravi)), 5);
  eq('Asha from another address is still Asha', await through(3, '49.37.1.1', cookie(asha)), 0);
  eq('the same login sent as Bearer is the same person', await through(2, '49.37.1.2', { authorization: `Bearer ${asha}` }), 0);
  eq('console admin has a count of their own', await through(7, HOST, { cookie: `platform_admin_token=${AuthService.generatePlatformAdminToken({ platformAdminId: 'boss' })}` }), 5);
  eq('nobody signed in: by address', await through(7, '49.37.2.2'), 5);
  let made = 0; for (let i = 0; i < 8; i++) made += await through(1, '49.37.3.3', cookie(`${asha.split('.')[0]}.${Buffer.from(JSON.stringify({ sub: `made-up-${i}` })).toString('base64url')}.x`));
  eq('a new made-up login each time does not open a new allowance', made, 5);
  let v6 = 0; for (let i = 0; i < 8; i++) v6 += await through(1, `2409:4070:2e1a:1::${i + 1}`);
  eq('one IPv6 home is one caller, whatever its last digits', v6, 5);
  server.close(); console.log(`RESULT: ${passed} passed | ${failed} failed`); process.exit(failed ? 1 : 0);
})();

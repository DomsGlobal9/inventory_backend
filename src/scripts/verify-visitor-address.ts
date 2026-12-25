/**
 * Whose address does the server see? On Render (Cloudflare -> Render -> us) and on the owner's own server (Cloudflare
 * tunnel -> nginx -> us, nginx replacing X-Forwarded-For with CF-Connecting-IP). No database, no network.
 *
 *   npx tsx src/scripts/verify-visitor-address.ts
 */
import express from 'express';
import type { AddressInfo } from 'net';
import { realClientIp } from '../lib/cloudflare';

let passed = 0, failed = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  if (got === want) { passed++; console.log(`  ok   ${name}`); } else { failed++; console.log(`  FAIL ${name} -> got ${got}, want ${want}`); }
};
const A = '49.37.150.8', B = '106.51.20.4', V6 = '2409:4070:2e1a::15', EDGE = '172.68.10.5';

/** The headers our nginx passes on (deploy/dell edge sites): X-Forwarded-For replaced; an empty value is not sent. */
const throughNginx = (h: Record<string, string>) => {
  const { 'x-forwarded-for': _theirs, ...rest } = h;
  return { ...rest, ...(h['cf-connecting-ip'] ? { 'x-forwarded-for': h['cf-connecting-ip'] } : {}) };
};

(async () => {
  const app = express();
  app.set('trust proxy', 1); // as server.ts does in production
  app.use(realClientIp);
  app.get('/', (req, res) => { res.send(req.ip); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const seen = async (headers: Record<string, string>) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { headers })).text();

  console.log('RENDER');
  eq('a visitor through Cloudflare', await seen({ 'x-forwarded-for': `${A}, ${EDGE}`, 'cf-connecting-ip': A }), A);
  eq('calling onrender.com directly with a made-up CF header changes nothing', await seen({ 'x-forwarded-for': B, 'cf-connecting-ip': '1.2.3.4' }), B);

  console.log("THE OWNER'S SERVER");
  eq('a visitor', await seen(throughNginx({ 'cf-connecting-ip': A })), A);
  eq('another visitor is another address', await seen(throughNginx({ 'cf-connecting-ip': B })), B);
  eq('a visitor on IPv6', await seen(throughNginx({ 'cf-connecting-ip': V6 })), V6);
  eq('a made-up X-Forwarded-For is thrown away', await seen(throughNginx({ 'cf-connecting-ip': A, 'x-forwarded-for': '1.2.3.4' })), A);
  eq('a call from inside the server, not through Cloudflare, is the server itself', await seen(throughNginx({})), '127.0.0.1');
  // Why nginx must replace, not append: this is the mistake that would make everybody one caller.
  eq('nginx appending instead would show the tunnel (so it must not)', await seen({ 'cf-connecting-ip': A, 'x-forwarded-for': `${A}, 172.20.0.3` }), '172.20.0.3');

  server.close();
  console.log(`RESULT: ${passed} passed | ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

/**
 * Nothing a user does may stop the server (1 Dec 2026, owner: "whatever the user did, it shouldn't crash", after a
 * photo turn ran the live server out of memory three times).
 *
 * A. THE SAFETY NET (lib/crashGuard.ts), on a real Express 4 app in this process: an async route that throws, one
 *    that rejects with nothing, a sync throw -- each answered with a plain error by the real error handler, and
 *    the NEXT request still served; a promise failing with nobody waiting and an error thrown from a timer are
 *    logged and the process carries on.
 * B. THE REAL SERVER (local 4056 + storage stand-in 18200), as an owner would hit it:
 *    a picture that claims to be 20000x20000 (a "picture bomb"), refused in words; six big 24-megapixel banners
 *    uploaded at the same moment, every one answered, the server's memory stays sane and it is still up; a
 *    request that throws deep inside answers, then the server answers the next one.
 *
 *   Server: backend-localdb-4056-storage-standin + photo-standins.mjs on 18200.
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4056/api/v1 npx tsx src/scripts/verify-no-crash.ts
 */
import express from 'express';
import axios, { AxiosInstance } from 'axios';
import sharp from 'sharp';
import zlib from 'node:zlib';
import http from 'node:http';
import { execSync } from 'node:child_process';
import { installCrashGuard } from '../lib/crashGuard';
import { errorHandler } from '../middleware/error.middleware';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import { prisma } from '../lib/prisma';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
const BASE = process.env.VERIFY_API_URL || 'http://localhost:4056/api/v1';
const ROOT = BASE.replace(/\/api\/v1$/, '');
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 400)}`}`);
};
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const health = () => axios.get(`${ROOT}/health`, { validateStatus: () => true, timeout: 15_000 }).then(r => r.status).catch(() => 0);

/** The server's own memory (Windows: the node.exe listening on the port), in MB; null if it cannot be read. */
function serverMb(port: number): number | null {
  try {
    const out = execSync(`powershell -NoProfile -Command "(Get-Process -Id (Get-NetTCPConnection -LocalPort ${port} -State Listen).OwningProcess).WorkingSet64"`, { encoding: 'utf8' });
    const n = Number(out.trim().split(/\s+/)[0]);
    return Number.isFinite(n) ? Math.round(n / 1048576) : null;
  } catch { return null; }
}

async function partA() {
  console.log('A. THE SAFETY NET (a real Express 4 app, the real guard and error handler)');
  installCrashGuard();
  const app = express();
  app.get('/async-throw', async () => { await wait(5); throw { statusCode: 400, message: 'Async went wrong, in words.' }; });
  app.get('/async-empty', async () => { await wait(5); return Promise.reject(undefined); });
  app.get('/sync-throw', () => { throw new Error('sync boom'); });
  app.get('/fine', (_req, res) => { res.json({ ok: true }); });
  app.use(errorHandler);
  const server = await new Promise<any>(r => { const s = app.listen(0, () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const get = (p: string) => axios.get(url + p, { validateStatus: () => true, timeout: 5000 }).then(r => ({ s: r.status, m: r.data?.message })).catch(e => ({ s: 0, m: e.code }));

  const a = await get('/async-throw');
  check(`an async route that throws: answered ${a.s} "${a.m}" (before: no answer, and the process ended)`, a.s === 400 && /in words/.test(a.m), a);
  const b = await get('/async-empty');
  check(`an async route that rejects with nothing: answered ${b.s}`, b.s >= 500 && b.s < 600, b);
  const c = await get('/sync-throw');
  check(`a route that throws straight away: answered ${c.s}`, c.s >= 500 && c.s < 600, c);
  const d = await get('/fine');
  check('...and the next request is served as normal', d.s === 200, d);

  // A promise failing with nobody waiting, and an error thrown from a timer: both used to end the process.
  const before = process.listenerCount('unhandledRejection');
  void Promise.reject(new Error('nobody is waiting for me'));
  setTimeout(() => { throw new Error('thrown from a timer'); }, 5);
  await wait(200);
  const e = await get('/fine');
  check(`a promise failing unwatched + an error from a timer: logged, this process still answers (${e.s})`, before >= 1 && e.s === 200, { before, e });
  server.close();
}

async function partB() {
  console.log('\nB. THE REAL SERVER (local, as an owner would use it)');
  const st = await fetch('http://127.0.0.1:18200/storage/v1/object/public/inventory-images/none').then(r => r.status).catch(() => 0);
  if (st !== 404) { console.error('The storage stand-in on 18200 is not running (start photo-standins.mjs).'); process.exit(2); }
  if ((await health()) !== 200) { console.error(`The server at ${ROOT} is not up.`); process.exit(2); }
  const shop = await makeThrowawayShop('NoCrash');
  // Fresh connections: building the big test picture takes longer than the server keeps an idle connection open,
  // and reusing one it already closed is a test-side ECONNRESET, not the server failing.
  const api: AxiosInstance = axios.create({ httpAgent: new http.Agent({ keepAlive: false }), baseURL: BASE, headers: { Authorization: `Bearer ${shop.tokens.SUPER_ADMIN}`, 'x-location-id': shop.locationId }, validateStatus: () => true, timeout: 180_000 });
  try {
    // 1. A picture bomb: tiny file, says 20000x20000 (400 megapixels, ~1.6GB once unpacked).
    // Made the way a real one is: a small PNG whose header is rewritten to claim 20000x20000 (CRC fixed up).
    const bomb = await sharp({ create: { width: 500, height: 500, channels: 3, background: '#ffffff' } }).png().toBuffer();
    bomb.writeUInt32BE(20000, 16); bomb.writeUInt32BE(20000, 20);
    bomb.writeUInt32BE(zlib.crc32(bomb.subarray(12, 29)) >>> 0, 29);
    const r1 = await api.post('/online-shop/banners', { base64: `data:image/png;base64,${bomb.toString('base64')}` });
    check(`a picture bomb (${(bomb.length / 1e6).toFixed(1)}MB file, 20000x20000): refused in words (${r1.status} "${r1.data?.message}")`,
      r1.status >= 400 && r1.status < 500 && typeof r1.data?.message === 'string' && !/sharp|vips|pixel limit/i.test(r1.data.message), { s: r1.status, m: r1.data?.message });
    check(`...the server is still up (${await health()})`, (await health()) === 200);

    // 2. Six big banners at the same moment: 24 megapixels each (smooth, so each file is small enough to send).
    // 9000x3000: the banner shape (3:1), 27 megapixels.
    const big = await sharp({ create: { width: 9000, height: 3000, channels: 3, background: '#7a2a3a' } })
      .composite([{ input: await sharp({ create: { width: 4500, height: 1500, channels: 3, background: '#e8c170' } }).png().toBuffer(), left: 2250, top: 750 }])
      .jpeg({ quality: 85 }).toBuffer();
    const mb0 = serverMb(Number(new URL(ROOT).port));
    let peak = mb0 ?? 0, sampling = true;
    const sampler = (async () => { while (sampling) { const m = serverMb(Number(new URL(ROOT).port)); if (m) peak = Math.max(peak, m); await wait(150); } })();
    const t0 = Date.now();
    const six = await Promise.all(Array.from({ length: 6 }, () => api.post('/online-shop/banners', { base64: `data:image/jpeg;base64,${big.toString('base64')}` })));
    sampling = false; await sampler;
    const codes = six.map(r => r.status);
    check(`six 27-megapixel banners at once: every one answered (${codes.join(', ')}) in ${Math.round((Date.now() - t0) / 1000)}s`,
      codes.every(c => c === 201 || c === 200 || c === 503 || (c >= 400 && c < 500)) && codes.some(c => c === 200 || c === 201), { codes, msgs: six.map(r => r.data?.message) });
    if (mb0 !== null) {
      check(`...the server's memory stayed in bounds: ${mb0}MB before, ${peak}MB at most (+${peak - mb0}MB; six at once used to need ~6x a whole photo)`, peak - mb0 < 350, { mb0, peak });
    } else {
      check('...the server\'s memory could not be read on this machine (skipped)', true);
    }
    const busy = six.filter(r => r.status === 503).map(r => r.data?.message);
    check(`...any that had to wait too long were told so in words (${busy.length})`, busy.every(m => /busy/i.test(String(m))), busy);
    check(`...the server is still up (${await health()})`, (await health()) === 200);

    // 3. Nonsense in, still answered: a "picture" that is not one.
    await prisma.onlineShopBanner.deleteMany({ where: { clientId: shop.clientId } });   // room for it: a shop holds 6
    const r3 = await api.post('/online-shop/banners', { base64: Buffer.from('this is not a picture at all').toString('base64') });
    check(`a file that is not a picture: refused in words (${r3.status} "${r3.data?.message}")`, r3.status >= 400 && r3.status < 500 && /picture|photo|read/i.test(String(r3.data?.message)) && !/banners\./.test(String(r3.data?.message)), r3.data);
    check(`...the server is still up (${await health()})`, (await health()) === 200);
  } finally {
    await prisma.onlineShopBanner.deleteMany({ where: { clientId: shop.clientId } }).catch(() => undefined);
    await removeShop(shop.clientId);
  }
}

async function main() {
  await partA();
  await partB();
  console.log(`\n${good} passed, ${bad} failed`);
  await prisma.$disconnect();
  process.exit(bad ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });

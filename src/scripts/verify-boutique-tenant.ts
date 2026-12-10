/**
 * CRM learns which shop a Boutique app account belongs to (10 Dec 2026), on a LOCAL server with a stand-in CRM that
 * writes down every body it is sent:
 *   1. the platform body carries boutiqueTenant: null, then the account after the Console links it, null after unlinking;
 *   2. the Console's own Boutique routes tell CRM, with a higher version, and a repeat tells nobody;
 *   3. GET /internal/modules/crm/boutique-accounts/:tenant answers only for a linked shop that has CRM, to CRM's pass only;
 *   4. an account that moves to another shop is answered with the NEW shop at once.
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4067/api/v1 CRM_STUB_PORT=4068
 *   CRM_KEY_DIR=<dir with private.pem, trusted as scaleezy-crm-test/test-1> npx tsx src/scripts/verify-boutique-tenant.ts
 * The server under test needs CRM_SERVICE_URL=http://localhost:4068 and DISABLE_BACKGROUND_JOBS=true.
 */
import fs from 'node:fs';
import http from 'node:http';
import { execSync } from 'node:child_process';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4067/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
const S = Date.now().toString(36);
let good = 0, bad = 0;
const made: string[] = [];
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)?.slice(0, 500)}`); };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ---- the stand-in CRM
const told: { method: string; path: string; body: any }[] = [];
const stub = http.createServer((req, res) => {
  let raw = ''; req.on('data', c => raw += c);
  req.on('end', () => {
    let body: any = null; try { body = JSON.parse(raw); } catch { /* none */ }
    told.push({ method: String(req.method), path: String(req.url), body });
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ success: true, data: {} }));
  });
});
const bodies = (clientId: string) => told.filter(t => t.path.endsWith('/platform/client') && t.body?.clientId === clientId);
/** The newest body for this shop, once CRM has been told version `min` or later. */
async function body(clientId: string, min: number) {
  for (let i = 0; i < 60; i++) { const b = bodies(clientId).at(-1)?.body; if (b && b.version >= min) return b; await sleep(250); }
  return bodies(clientId).at(-1)?.body ?? null;
}
const version = async (clientId: string) => (await prisma.platformClient.findUnique({ where: { clientId }, select: { version: true } }))?.version ?? 0;

// ---- callers
const CONSOLE = execSync('npx tsx src/scripts/print-local-console-token.ts', { env: process.env, encoding: 'utf8' }).match(/eyJ[A-Za-z0-9._-]+/)![0];
const con = async (method: string, p: string, data?: unknown) => {
  const r = await axios.request({ method, url: `${BASE}/admin${p}`, data, validateStatus: () => true, timeout: 120_000, headers: { Cookie: `platform_admin_token=${CONSOLE}`, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } });
  return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined };
};
const pem = fs.readFileSync(`${process.env.CRM_KEY_DIR}/private.pem`, 'utf8');
const pass = (claims: Record<string, unknown> = {}) => jwt.sign({ sub: 'scaleezy-crm-test', scope: ['modules:crm'], ...claims }, pem, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-crm-test', keyid: 'test-1', expiresIn: '5m' });
const ask = async (tenant: string, token: string | null = pass()) => {
  const r = await axios.get(`${BASE}/internal/modules/crm/boutique-accounts/${encodeURIComponent(tenant)}`, { validateStatus: () => true, timeout: 60_000, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: r.status, data: r.data?.data, body: r.data };
};
const newClient = async (tag: string, modules: string[]) => {
  const r = await con('POST', '/clients', { companyName: `BT ${tag} ${S}`, adminName: `Owner ${tag}`, adminEmail: `bt-${tag.toLowerCase()}-${S}@example.invalid`, ownerPhone: '9848012345', sells: 'BOTH', modules });
  if (r.data?.clientId) made.push(r.data.clientId); else throw new Error(`could not make ${tag}: ${r.status} ${r.message}`);
  return r.data.clientId as string;
};

async function main() {
  await new Promise<void>(r => stub.listen(Number(process.env.CRM_STUB_PORT || 4068), r));
  const T = `bt-${S}`;

  console.log('1. NOT LINKED');
  const A = await newClient('A', ['inventory', 'crm']);
  const b0 = await body(A, 1);
  check('CRM is told the shop, boutiqueTenant is there and null', !!b0 && 'boutiqueTenant' in b0 && b0.boutiqueTenant === null, b0);
  check('the rest of the body is as before', b0 && ['clientId', 'version', 'at', 'shopName', 'owner', 'stores', 'modules', 'changed', 'off', 'by', 'source'].every(k => k in b0), b0);
  check('an account nobody linked: 404', (await ask(T)).status === 404);

  console.log('2. LINKED BY THE CONSOLE\'S BOUTIQUE ROUTE');
  const v0 = await version(A);
  const on = await con('PUT', `/clients/${A}/boutique`, { tenant: T.toUpperCase() });
  check('linked', on.status === 200, on);
  const v1 = await version(A), b1 = await body(A, v1);
  check('CRM is told at once: the account, in small letters, a higher version', b1?.boutiqueTenant === T && b1?.version > v0, { v0, b1 });
  check('and Boutique is among its modules', b1?.modules?.includes('boutique'), b1?.modules);
  const found = await ask(T);
  check('the lookup answers this shop', found.status === 200 && found.data?.clientId === A && found.data?.tenant === T && found.data?.active === true, found);
  check('capitals and spaces around it are the same account', (await ask(` ${T.toUpperCase()} `)).data?.clientId === A);
  const n = bodies(A).length;
  await con('PUT', `/clients/${A}/boutique`, { tenant: T });
  await sleep(1500);
  check('linking the same again tells nobody', bodies(A).length === n && await version(A) === v1, { n, now: bodies(A).length });

  console.log('3. WHO MAY ASK');
  check('no pass: refused', [401, 403].includes((await ask(T, null)).status));
  check('a pass without modules:crm: 403', (await ask(T, pass({ scope: ['session:read'] }))).status === 403);
  check('a pass made for another shop: 404, the shop is not named', await (async () => { const r = await ask(T, pass({ clientId: 'some-other-shop' })); return r.status === 404 && !JSON.stringify(r.body).includes(A); })());
  check('a pass made for this shop: answered', (await ask(T, pass({ clientId: A }))).status === 200);
  check('a nonsense account: 404, not an error', (await ask('../../x')).status === 404 && (await ask('a b')).status === 404);

  console.log('4. UNLINKED BY THE CONSOLE\'S BOUTIQUE ROUTE');
  const off = await con('DELETE', `/clients/${A}/boutique`);
  const v2 = await version(A), b2 = await body(A, v2);
  check('unlinked, and CRM is told null with a higher version', off.status === 200 && b2?.boutiqueTenant === null && b2?.version > v1, b2);
  check('Boutique is off in its modules', b2 && !b2.modules.includes('boutique') && b2.off.includes('boutique'), b2);
  check('the lookup forgets it at once', (await ask(T)).status === 404);

  console.log('5. THE SAME THROUGH THE MODULES BOX');
  const box = await con('PUT', `/clients/${A}/modules`, { modules: { boutique: true }, boutique: { tenant: T } });
  const b3 = await body(A, await version(A));
  check('switched on there: CRM is told the account', box.status === 200 && b3?.boutiqueTenant === T, { box: box.message, b3 });
  await con('PUT', `/clients/${A}/modules`, { modules: { boutique: false } });
  check('switched off there: CRM is told null', (await body(A, await version(A)))?.boutiqueTenant === null);

  console.log('6. THE ACCOUNT MOVES TO ANOTHER SHOP');
  const B = await newClient('B', ['inventory', 'crm']);
  const mv = await con('PUT', `/clients/${B}/boutique`, { tenant: T });
  const b4 = await body(B, await version(B));
  check('shop B is told it has the account', mv.status === 200 && b4?.boutiqueTenant === T, { mv, b4 });
  check('the lookup answers shop B, not A', (await ask(T)).data?.clientId === B);

  console.log('7. A SHOP WITHOUT CRM');
  const C = await newClient('C', ['inventory']);
  const T2 = `bt2-${S}`;
  const before = told.length;
  await con('PUT', `/clients/${C}/boutique`, { tenant: T2 });
  await sleep(1500);
  check('CRM is not told about it', bodies(C).length === 0 && told.slice(before).every(t => t.body?.clientId !== C), told.slice(before));
  check('the lookup does not give it away: 404', (await ask(T2)).status === 404);
  await con('PUT', `/clients/${C}/modules`, { modules: { crm: true } });
  check('CRM switched on later: told the account, and the lookup answers', (await body(C, await version(C)))?.boutiqueTenant === T2 && (await ask(T2)).data?.clientId === C);
  await con('PUT', `/clients/${C}/modules`, { modules: { crm: false } });
  check('CRM switched off: 404 again', (await ask(T2)).status === 404);
}

async function cleanup() {
  if (!made.length) return;
  const tables = await prisma.$queryRaw<{ table_name: string }[]>`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'client_id'`;
  await prisma.$executeRawUnsafe(`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE client_id = ANY($1))`, made).catch(() => undefined);
  await prisma.$executeRawUnsafe(`DELETE FROM role_permissions WHERE role_id IN (SELECT id FROM roles WHERE client_id = ANY($1))`, made).catch(() => undefined);
  for (let round = 0; round < 10; round++) {
    let left = 0;
    for (const t of tables) { try { await prisma.$executeRawUnsafe(`DELETE FROM "${t.table_name}" WHERE client_id = ANY($1)`, made); } catch { left++; } }
    if (!left) break;
  }
  console.log(`cleaned up ${made.length} clients`);
}

main()
  .catch(e => { bad++; console.error('CRASH', e?.message ?? e); })
  .finally(async () => { await cleanup().catch(e => console.error('cleanup failed', e)); stub.close(); console.log(`${good} passed, ${bad} problems`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

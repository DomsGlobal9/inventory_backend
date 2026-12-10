/**
 * Deleting a client in the Console switches it off in CRM and POS (10 Dec 2026, found by CRM: a deleted shop stayed on
 * there), on a LOCAL server with one stand-in for both that writes down what it is sent:
 *   1. the warning: the shop's name, whether it is in use, who else is switched off
 *   2. CRM gets DELETE /platform/client and POS gets /disable: a higher version, no modules, nobody's personal details
 *   3. a wrong confirmation deletes nothing and tells nobody; a delete that fails tells nobody
 *   4. CRM away: the shop is gone, and CRM is told when it is back
 *   5. a shop neither of them knows: nobody is told, nothing is left
 *   6. the deleted shop's id is never given to a new shop
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4067/api/v1 CRM_STUB_PORT=4068
 *   npx tsx src/scripts/verify-delete-tells-modules.ts
 * The server under test needs CRM_SERVICE_URL=http://localhost:4068, POS_API_URL=http://localhost:4068/pos and
 * DISABLE_BACKGROUND_JOBS=true.
 */
import http from 'node:http';
import { execSync } from 'node:child_process';
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { removeShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4067/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE) || !/localhost/.test(process.env.CRM_SERVICE_URL ?? '') || !/localhost/.test(process.env.POS_API_URL ?? '')) { console.error('Refusing: not all local.'); process.exit(2); }
const S = Date.now().toString(36);
let good = 0, bad = 0;
const made: string[] = [];
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)?.slice(0, 600)}`); };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ---- the stand-in for CRM and POS
let crmAway = false;
const told: { method: string; path: string; body: any }[] = [];
const stub = http.createServer((req, res) => {
  let raw = ''; req.on('data', c => raw += c);
  req.on('end', () => {
    let body: any = null; try { body = JSON.parse(raw); } catch { /* none */ }
    const pos = String(req.url).startsWith('/pos');
    res.setHeader('Content-Type', 'application/json');
    if (crmAway && !pos) { res.statusCode = 503; res.end(JSON.stringify({ success: false, message: 'away' })); return; }
    told.push({ method: String(req.method), path: String(req.url), body });
    res.end(JSON.stringify({ success: true, data: {} }));
  });
});
const about = (clientId: string) => told.filter(t => JSON.stringify(t.body ?? {}).includes(`"${clientId}"`) || t.path.includes(clientId));
const goodbyes = (clientId: string) => ({ crm: about(clientId).filter(t => t.method === 'DELETE' && t.path.endsWith('/platform/client')), pos: about(clientId).filter(t => /\/disable$/.test(t.path)) });
async function until(f: () => boolean | Promise<boolean>, ms = 15_000) { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(200); } return false; }

const CONSOLE = execSync('npx tsx src/scripts/print-local-console-token.ts', { env: process.env, encoding: 'utf8' }).match(/eyJ[A-Za-z0-9._-]+/)![0];
const con = async (method: string, p: string, data?: unknown) => {
  const r = await axios.request({ method, url: `${BASE}/admin${p}`, data, validateStatus: () => true, timeout: 180_000, headers: { Cookie: `platform_admin_token=${CONSOLE}`, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } });
  return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined };
};
const newClient = async (name: string, modules: string[]) => {
  const r = await con('POST', '/clients', { companyName: name, adminName: 'Lakshmi Owner', adminEmail: `del-${made.length}-${S}@example.invalid`, ownerPhone: '9848012345', sells: 'BOTH', modules });
  if (!r.data?.clientId) throw new Error(`could not make ${name}: ${r.status} ${r.message}`);
  made.push(r.data.clientId); return r.data.clientId as string;
};
const settled = (id: string) => until(async () => (await prisma.moduleConnect.count({ where: { clientId: id, status: { in: ['PENDING', 'RETRYING'] }, module: 'crm' } })) === 0);

async function main() {
  await new Promise<void>(r => stub.listen(Number(process.env.CRM_STUB_PORT || 4068), r));

  console.log('1. THE WARNING');
  const A = await newClient(`DEL A ${S}`, ['inventory', 'pos', 'crm']);
  await settled(A);
  const before = (await prisma.platformClient.findUniqueOrThrow({ where: { clientId: A } })).version;
  let w = (await con('GET', `/clients/${A}/deletion-preview`)).data;
  check('it names the shop, and says CRM and POS are switched off too', w?.shopName === `DEL A ${S}` && [...(w?.alsoSwitchedOff ?? [])].sort().join() === 'CRM,POS', w);
  check('a shop never used: no last order, nobody signed in', w && w.lastOrderAt === null && w.lastSeenAt === null && w.shopIsLive === false, w);
  await prisma.user.updateMany({ where: { clientId: A }, data: { lastLoginAt: new Date() } });
  w = (await con('GET', `/clients/${A}/deletion-preview`)).data;
  check('somebody signed in today: it says when', !!w?.lastSeenAt && Date.now() - new Date(w.lastSeenAt).getTime() < 120_000, w);

  console.log('2. A WRONG CONFIRMATION, THEN THE RIGHT ONE');
  const wrong = await con('DELETE', `/clients/${A}`, { confirmation: 'something-else' }); await sleep(600);
  check('the wrong id: refused, the shop is there, nobody is told', wrong.status === 400 && await prisma.user.count({ where: { clientId: A } }) > 0 && !goodbyes(A).crm.length && !goodbyes(A).pos.length, wrong);
  const del = await con('DELETE', `/clients/${A}`, { confirmation: A });
  check('the right id: deleted', del.status === 200 && await prisma.user.count({ where: { clientId: A } }) === 0 && await prisma.platformClient.count({ where: { clientId: A } }) === 0, del);
  await until(() => goodbyes(A).crm.length > 0 && goodbyes(A).pos.length > 0);
  const g = goodbyes(A);
  check('CRM is told once, and POS once', g.crm.length === 1 && g.pos.length === 1, [g.crm.length, g.pos.length, about(A).map(t => [t.method, t.path])]);
  for (const [who, b] of [['CRM', g.crm[0]?.body], ['POS', g.pos[0]?.body]] as const) {
    check(`${who}: a higher version than it had, no module on, every one off`, !!b && b.version > before && b.modules?.length === 0 && b.off?.length === 5 && b.changed?.off?.includes('crm'), b);
    check(`${who}: nobody's name, phone or email goes with it`, !!b && b.owner === null && !/Lakshmi|9848012345|example\.invalid/.test(JSON.stringify({ ...b, by: null })), b);
  }
  await until(async () => (await prisma.moduleConnect.count({ where: { clientId: A, status: 'DONE' } })) === 2);
  const rows = await prisma.moduleConnect.findMany({ where: { clientId: A } });
  check('both marked done, the written message is gone', rows.length === 2 && rows.every(r => r.status === 'DONE' && !(r.answer as any)?.goodbye), rows);
  check('the shop cannot be deleted twice', (await con('DELETE', `/clients/${A}`, { confirmation: A })).status === 404);

  console.log('3. THE ID IS NOT USED AGAIN');
  const A2 = await newClient(`DEL A ${S}`, ['inventory']);
  check('a new shop with the same name gets its own id', A2 !== A, [A, A2]);

  console.log('4. A SHOP NEITHER OF THEM KNOWS');
  const w2 = (await con('GET', `/clients/${A2}/deletion-preview`)).data;
  check('the warning names nobody else', w2?.alsoSwitchedOff?.length === 0, w2);
  const n = told.length; await con('DELETE', `/clients/${A2}`, { confirmation: A2 }); await sleep(800);
  check('nobody is told, and nothing is left', told.length === n && await prisma.moduleConnect.count({ where: { clientId: A2 } }) === 0, told.slice(n));

  console.log('5. CRM IS AWAY');
  const B = await newClient(`DEL B ${S}`, ['inventory', 'crm']); await settled(B);
  crmAway = true;
  const delB = await con('DELETE', `/clients/${B}`, { confirmation: B });
  await until(async () => (await prisma.moduleConnect.findFirst({ where: { clientId: B } }))?.status === 'RETRYING');
  const waiting = await prisma.moduleConnect.findFirst({ where: { clientId: B } });
  check('the shop is deleted all the same, and the message waits', delB.status === 200 && waiting?.status === 'RETRYING' && !!(waiting?.answer as any)?.goodbye && !goodbyes(B).crm.length, [delB, waiting]);
  crmAway = false;
  await prisma.moduleConnect.updateMany({ where: { clientId: B }, data: { nextAttemptAt: new Date() } });
  const { runOnce } = await import('../services/client-modules/connect');   // what the background job does every 10 seconds
  await runOnce({ onlyClient: B });
  check('CRM is back: told then, the same message', goodbyes(B).crm.length === 1 && goodbyes(B).crm[0].body?.modules?.length === 0 && (await prisma.moduleConnect.findFirst({ where: { clientId: B } }))?.status === 'DONE', goodbyes(B));

  console.log('6. SWITCHED OFF BEFORE IT WAS DELETED');
  const C = await newClient(`DEL C ${S}`, ['inventory', 'crm']); await settled(C);
  await con('PUT', `/clients/${C}/modules`, { modules: { crm: false } }); await until(() => goodbyes(C).crm.length === 1); await settled(C);
  const offVersion = goodbyes(C).crm[0]?.body?.version ?? 0;
  await con('DELETE', `/clients/${C}`, { confirmation: C }); await sleep(1000);
  check('CRM already knew it was off: not told again', goodbyes(C).crm.length === 1 && offVersion > 0, goodbyes(C).crm.map(t => t.body?.version));
}

main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.message ?? e); }).finally(async () => {
  for (const id of made) await removeShop(id).catch(() => undefined);
  stub.close();
  console.log(`\n${good} passed, ${bad} failed`);
  await prisma.$disconnect();
  process.exit(bad ? 1 : 0);
});

/**
 * One sign-in, with every other ScaleEzy module (23 Dec 2026, PLAN-one-login.md):
 *   1  all 32 mixes of apps a shop can have x five kinds of people: the apps offered, and whether CRM and Inventory open
 *   2  POS: a till's own key goes on working through a sign-out; the till's key and a staff sign-in never replace each other
 *   3  Boutique, Logistics: their servers go on working through a sign-out, and may not make or use a sign-in
 *   4  the Console: a module switched off and on while its app is open; support looking at the shop; a shop paused and back
 *   5  the shop's own changes: a new password, "sign out other devices", a changed role
 * Uses the real routes with each module's test key. LOCAL ONLY, on throwaway shops.
 *   DATABASE_URL, DIRECT_URL, VERIFY_API_URL, CRM_KEY_DIR, BOUTIQUE_KEY_DIR, LOGISTICS_KEY_DIR
 */
import axios from 'axios';
import crypto from 'node:crypto';
import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { generateCredential } from '../utils/storefrontCredential';
import { POS_BASE_URL } from '../utils/posConnection';
import { makeThrowawayShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} :: ${JSON.stringify(detail)?.slice(0, 400)}`); }
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const plain = (m: unknown) => typeof m === 'string' && /^[A-Z].*\.$/.test(m) && !/prisma|undefined|null|token|ticket|challenge|TypeError/i.test(m);

const keyOf = (dir: string, issuer: string, keyid: string) => {
  const pem = fs.readFileSync(`${dir}/private.pem`, 'utf8');
  return (scope: string[], extra: object = {}) => ({ Authorization: `Bearer ${jwt.sign({ sub: issuer, scope, ...extra }, pem, { algorithm: 'RS256', audience: 'inventory', issuer, keyid, expiresIn: '5m' })}` });
};
const crm = keyOf(process.env.CRM_KEY_DIR || 'dev-keys/test-crm-keys', 'scaleezy-crm-test', 'test-1');
const boutique = keyOf(process.env.BOUTIQUE_KEY_DIR || 'dev-keys/test-boutique-keys', 'scaleezy-boutique-test', 'btq-1');
const logistics = keyOf(process.env.LOGISTICS_KEY_DIR || 'dev-keys/test-logistics-keys', 'scaleezy-logistics-test', 'test-1');
const crmKey = () => crm(['modules:crm', 'session:read']);
const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const call = (method: string, path: string, headers: Record<string, string> = {}, data?: unknown) => axios.request({ method, url: `${BASE}${path}`, headers, data, validateStatus: () => true, timeout: 60_000 });
const cookie = (r: any, name = 'token') => String((r.headers['set-cookie'] ?? []).find((c: string) => c.startsWith(`${name}=`)) ?? '').split(';')[0].slice(name.length + 1);
const session = (t: string) => call('get', '/auth/session', as(t));
const crmAsks = (t: string) => call('post', '/internal/session', crmKey(), { token: t });
const secret = () => { const verifier = crypto.randomBytes(32).toString('base64url'); return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }; };
const toCrm = async (t: string) => { const s = secret(); const r = await call('post', '/auth/ticket', as(t), { app: 'crm', challenge: s.challenge }); return { ...s, r }; };
const openCrm = async (t: string) => { const x = await toCrm(t); return x.r.status === 200 ? call('post', '/internal/session/open', crmKey(), { ticket: x.r.data.ticket, verifier: x.verifier }) : x.r; };
const openInventory = async (t: string) => { const s = secret(); const r = await call('post', '/internal/session/ticket', crmKey(), { token: t, app: 'inventory', challenge: s.challenge }); return r.status === 200 ? call('post', '/auth/open', {}, { ticket: r.data.ticket, verifier: s.verifier }) : r; };

async function main() {
  const shop = await makeThrowawayShop('LoginMods');
  const C = shop.clientId, S = Date.now().toString(36), PW = `Test-${S}-pw1`;
  let adminId = '';
  try {
    const hash = await AuthService.hashPassword(PW);
    const inRole = (name: string) => prisma.user.findFirstOrThrow({ where: { clientId: C, roles: { some: { role: { name } } } } });
    const custom = async (name: string, permissions: string[]) => {
      const role = await prisma.role.create({ data: { clientId: C, name } });
      for (const key of permissions) { const p = await prisma.permission.findUniqueOrThrow({ where: { key } }); await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: p.id } }); }
      const u = await prisma.user.create({ data: { clientId: C, name, email: `throwaway-${name.toLowerCase()}-${S}@example.invalid`, password: hash, status: 'ACTIVE' } as any });
      await prisma.userRole.create({ data: { userId: u.id, roleId: role.id } });
      return u;
    };
    const people = { owner: await inRole('SUPER_ADMIN'), sales: await inRole('SALES'), stock: await inRole('WAREHOUSE'), crmOnly: await custom('CRMONLY', ['crm:sales']), nobody: await custom('NOBODY', []) };
    await prisma.user.updateMany({ where: { clientId: C }, data: { password: hash } });
    const login = async (email: string) => { const r = await call('post', '/auth/login', {}, { email, password: PW }); return { r, token: cookie(r), user: r.data?.data?.user }; };
    const setAll = (on: Record<string, boolean>) => Promise.all(Object.entries(on).map(([module, v]) => prisma.clientModule.upsert({ where: { clientId_module: { clientId: C, module } }, create: { clientId: C, module, on: v, source: 'console' }, update: { on: v } })));

    console.log('\n1. Every mix of apps, every kind of person');
    const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([k, u]) => [k, (await login(u.email)).token])));
    // Written out, not worked out with the server's own rule: which of a shop's apps each person may open.
    const MAY: Record<string, string[]> = { owner: ['inventory', 'crm', 'pos'], sales: ['inventory', 'crm'], stock: ['inventory'], crmOnly: ['crm'], nobody: [] };
    const MODS = ['inventory', 'pos', 'crm', 'boutique', 'logistics'];
    const wrong: Record<string, unknown[]> = { apps: [], crm: [], inventory: [], words: [] };
    for (let mix = 0; mix < 32; mix++) {
      const on = Object.fromEntries(MODS.map((m, i) => [m, !!(mix & (1 << i))]));
      await setAll(on);
      await Promise.all(Object.entries(tokens).map(async ([who, t]) => {
        const want = MAY[who].filter(a => on[a]), at = `${who}: ${MODS.filter(m => on[m]).join('+') || 'nothing'}`;
        const [s, c, i] = await Promise.all([session(t), openCrm(t), openInventory(t)]);
        if (s.status !== 200 || !same(s.data.apps, want)) wrong.apps.push([at, s.status, s.data.apps, want]);
        if (c.status !== (want.includes('crm') ? 200 : 403)) wrong.crm.push([at, c.status]);
        if (i.status !== (want.includes('inventory') ? 200 : 403)) wrong.inventory.push([at, i.status]);
        for (const r of [c, i]) if (r.status !== 200 && !plain(r.data.message)) wrong.words.push([at, r.data.message]);
      }));
    }
    check('160 cases: the right apps are offered (Boutique and Logistics never in the list)', !wrong.apps.length, wrong.apps);
    check('160 cases: CRM opens for exactly the people who may open it', !wrong.crm.length, wrong.crm);
    check('160 cases: Inventory opens from CRM for exactly the people who may open it', !wrong.inventory.length, wrong.inventory);
    check('every refusal is said in plain words', !wrong.words.length, wrong.words);

    await setAll({ inventory: true, crm: true, pos: true, boutique: true, logistics: true });
    await prisma.moduleSubscription.create({ data: { clientId: C, module: 'crm', enabledBy: 'verify-one-login-modules' } });

    console.log('\n2. POS');
    const cred = generateCredential();
    await prisma.storefrontConnection.create({ data: { clientId: C, name: 'Till 1', baseUrl: POS_BASE_URL, credentialHash: cred.hash, credentialPrefix: cred.prefix, status: 'ACTIVE', locationIds: [shop.locationId] } as any });
    const till = () => call('get', '/pos/v1/catalogue', as(cred.plaintext));
    const o = await login(people.owner.email), oCrm = (await openCrm(o.token)).data.token as string;
    check('the till works while the owner is signed in', (await till()).status === 200, (await till()).data);
    await call('post', '/auth/logout', as(o.token));
    check('the owner signs out: Inventory and CRM end', (await session(o.token)).status === 401 && (await crmAsks(oCrm)).status === 401);
    check('...and the till goes on selling', (await till()).status === 200);
    check('a till\'s key is not a sign-in: no apps, no way into CRM', (await session(cred.plaintext)).status === 401 && (await toCrm(cred.plaintext)).r.status === 401);
    const o2 = await login(people.owner.email);
    check('a sign-in is not a till\'s key', [401, 403].includes((await call('get', '/pos/v1/catalogue', as(o2.token))).status));
    const s2 = secret(), posTicket = await call('post', '/auth/ticket', as(o2.token), { app: 'pos', challenge: s2.challenge });
    check('no ticket is made for POS: it has its own login', posTicket.status === 400 && plain(posTicket.data.message), posTicket.data);

    console.log('\n3. Boutique and Logistics');
    const feed = () => call('get', `/internal/modules/crm/shops/${C}/rows/customers?limit=5`, crm(['modules:crm'], { clientId: C }));
    const before = await feed();
    const o3 = await login(people.owner.email); await call('post', '/auth/logout', as(o3.token));
    check('CRM\'s own server goes on reading the shop after a sign-out', before.status === 200 && (await feed()).status === 200, before.data);
    for (const [name, headers] of [['Boutique', boutique(['modules:boutique'])], ['Logistics', logistics(['modules:logistics'])], ['Logistics, asking for more than it has', logistics(['modules:logistics', 'session:read'])]] as const) {
      const x = secret();
      const tries = await Promise.all([
        call('post', '/internal/session/ticket', headers, { token: o2.token, app: 'inventory', challenge: x.challenge }),
        call('post', '/internal/session/open', headers, { ticket: x.verifier, verifier: x.verifier }),
        call('post', '/internal/session/end', headers, { token: o2.token })
      ]);
      check(`${name}: its server may not make, use or end a sign-in`, tries.every(r => [401, 403].includes(r.status)), tries.map(r => [r.status, r.data]));
    }
    check('...and the owner is still signed in after those tries', (await session(o2.token)).status === 200);
    const bq = await crmAsks(`bq:some-boutique:${'k'.repeat(40)}`), bqTicket = await call('post', '/internal/session/ticket', crmKey(), { token: `bq:some-boutique:${'k'.repeat(40)}`, app: 'inventory', challenge: secret().challenge });
    check('somebody in CRM with a Boutique login: not an Inventory sign-in, refused calmly', bq.status === 401 && bqTicket.status === 401, [bq.data, bqTicket.data]);

    console.log('\n4. The Console');
    const adminPw = `T-${crypto.randomBytes(9).toString('hex')}Aa1!`;
    const admin = await (prisma as any).platformAdmin.create({ data: { email: `tmp-${S}@example.invalid`, name: 'Temp', password: await AuthService.hashPassword(adminPw) } });
    adminId = admin.id;
    const ar = await call('post', '/auth/admin/login', {}, { email: admin.email, password: adminPw });
    check('(set up: signed in to the Console)', ar.status === 200, ar.data);
    const console_ = { Cookie: `platform_admin_token=${cookie(ar, 'platform_admin_token')}`, Origin: 'http://localhost:5183' };
    const put = (m: object) => call('put', `/admin/clients/${C}/modules`, console_, { modules: m });
    const sales = await login(people.sales.email), salesCrm = (await openCrm(sales.token)).data.token as string;
    const offNow = await put({ crm: false });
    check('CRM switched off in the Console', offNow.status === 200, [offNow.status, offNow.data]);
    const seen = await crmAsks(salesCrm);
    check('...the CRM somebody has open hears it is off, at the next check', seen.status === 200 && same(seen.data.apps, ['inventory']), [seen.status, seen.data.apps]);
    check('...their Inventory goes on, without CRM', same((await session(sales.token)).data.apps, ['inventory']));
    const back = await put({ crm: true });
    check('switched on again: CRM is back without signing in again', back.status === 200 && same((await session(sales.token)).data.apps, ['inventory', 'crm']) && (await openCrm(sales.token)).status === 200, back.data);
    const help = await call('post', `/admin/clients/${C}/assume`, console_, {});
    const support = cookie(help);
    check('support looks at the shop: Inventory only, no CRM', help.status === 200 && !!support && same((await session(support)).data.apps, ['inventory']) && (await toCrm(support)).r.status === 403, help.data);
    await call('post', '/auth/logout', as(support));
    check('support leaves: the owner and the staff stay signed in', !!support && (await session(support)).status === 401 && (await session(o2.token)).status === 200 && (await session(sales.token)).status === 200);
    const pause = await call('patch', `/admin/clients/${C}/suspend`, console_, { suspended: true });
    check('the shop is paused: Inventory and CRM both end', pause.status === 200 && (await session(sales.token)).status === 401 && (await crmAsks(salesCrm)).status === 401 && (await openCrm(sales.token)).status === 401, pause.data);
    await call('patch', `/admin/clients/${C}/suspend`, console_, { suspended: false });
    check('...and back: a new sign-in opens both, the old one stays ended', (await session(sales.token)).status === 401 && (await openCrm((await login(people.sales.email)).token)).status === 200);

    console.log('\n5. Changes inside the shop');
    const a = await login(people.sales.email), b = await login(people.sales.email);
    const [aCrm, bCrm] = [(await openCrm(a.token)).data.token as string, (await openCrm(b.token)).data.token as string];
    const others = await call('post', '/auth/me/sign-out-other-devices', as(a.token), {});
    const kept = cookie(others) || a.token;
    check('"Sign out other devices": the other device ends in both apps', others.status === 200 && (await session(b.token)).status === 401 && (await crmAsks(bCrm)).status === 401, [others.status, others.data]);
    check('...this device goes on, and opens CRM', (await session(kept)).status === 200 && (await openCrm(kept)).status === 200);
    console.log(`       (CRM already open on this device: ${(await crmAsks(aCrm)).status === 200 ? 'goes on' : 'asks to open again'})`);
    const stockRole = await prisma.role.findFirstOrThrow({ where: { clientId: C, name: 'WAREHOUSE' } });
    const ownerNow = await login(people.owner.email);
    const change = await call('patch', `/team/members/${people.sales.id}/role`, as(ownerNow.token), { roleId: stockRole.id });
    const now = await login(people.sales.email);
    check('moved from sales to stock work: CRM is no longer offered or opened', change.status === 200 && same(now.user?.apps, ['inventory']) && (await toCrm(now.token)).r.status === 403, [change.status, change.data, now.user?.apps]);
  } finally {
    if (adminId) { await prisma.platformAdminSession.deleteMany({ where: { platformAdminId: adminId } }).catch(() => 0); await (prisma as any).platformAdmin.delete({ where: { id: adminId } }).catch((e: any) => console.log('temporary admin left behind:', e.message.slice(-160))); }
    await shop.remove();
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { console.log(failures.map(f => ` - ${f}`).join('\n')); process.exitCode = 1; }
  await prisma.$disconnect();
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

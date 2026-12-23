/**
 * One sign-in, choose your app (23 Dec 2026, PLAN-one-login.md): which apps each person is offered, opening CRM and
 * Inventory from each other with a ticket, every way a ticket must be refused, and signing out everywhere on a device.
 * Plays CRM's server with the test CRM key. LOCAL ONLY, on throwaway shops: VERIFY_API_URL, CRM_KEY_DIR.
 */
import axios from 'axios';
import crypto from 'node:crypto';
import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { appsOf } from '../services/app-switch';
import { makeThrowawayShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} :: ${JSON.stringify(detail)?.slice(0, 300)}`); }
};
const plain = (m: unknown) => typeof m === 'string' && /^[A-Z].*\.$/.test(m) && !/prisma|undefined|null|token|ticket|challenge|TypeError/i.test(m);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const privateKey = fs.readFileSync(`${process.env.CRM_KEY_DIR}/private.pem`, 'utf8');
const crmKey = (scope = ['modules:crm', 'session:read']) => ({ Authorization: `Bearer ${jwt.sign({ sub: 'scaleezy-crm-test', scope }, privateKey, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-crm-test', keyid: 'test-1', expiresIn: '5m' })}` });
const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const post = (path: string, headers: Record<string, string>, data: any = {}) => axios.post(`${BASE}${path}`, data, { headers, validateStatus: () => true, timeout: 60_000 });
const cookie = (r: any) => String((r.headers['set-cookie'] ?? []).find((c: string) => c.startsWith('token=')) ?? '').split(';')[0].slice(6);
const session = async (t: string) => axios.get(`${BASE}/auth/session`, { headers: as(t), validateStatus: () => true, timeout: 60_000 });
const crmAsks = (t: string) => post('/internal/session', crmKey(), { token: t });

const secret = () => { const verifier = crypto.randomBytes(32).toString('base64url'); return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }; };
const toCrm = async (t: string) => { const s = secret(); const r = await post('/auth/ticket', as(t), { app: 'crm', challenge: s.challenge }); return { ...s, r, ticket: r.data?.ticket as string }; };
const crmOpens = (x: { ticket: string; verifier: string }) => post('/internal/session/open', crmKey(), { ticket: x.ticket, verifier: x.verifier });
const toInventory = async (t: string) => { const s = secret(); const r = await post('/internal/session/ticket', crmKey(), { token: t, app: 'inventory', challenge: s.challenge }); return { ...s, r, ticket: r.data?.ticket as string }; };
const inventoryOpens = (x: { ticket: string; verifier: string }) => post('/auth/open', {}, { ticket: x.ticket, verifier: x.verifier });

async function main() {
  const [shop, other] = [await makeThrowawayShop('OneLogin'), await makeThrowawayShop('OneLoginTwo')];
  const S = Date.now().toString(36), PW = `Test-${S}-pw1`;
  const setModule = (module: string, on: boolean, clientId = shop.clientId) => prisma.clientModule.upsert({ where: { clientId_module: { clientId, module } }, create: { clientId, module, on, source: 'console' }, update: { on } });
  try {
    const find = (role: string, clientId = shop.clientId) => prisma.user.findFirstOrThrow({ where: { clientId, roles: { some: { role: { name: role } } } } });
    const [owner, sales, stock] = [await find('SUPER_ADMIN'), await find('SALES'), await find('WAREHOUSE')];
    const hash = await AuthService.hashPassword(PW);
    await prisma.user.updateMany({ where: { id: { in: [owner.id, sales.id, stock.id] } }, data: { password: hash } });
    const login = async (email: string, clientId?: string) => { const r = await post('/auth/login', {}, { email, password: PW, ...(clientId ? { clientId } : {}) }); return { r, token: cookie(r), user: r.data?.data?.user }; };

    console.log('\n1. Which apps each person is offered');
    check('Inventory-only shop: the owner has one app, so it opens at once', same((await login(owner.email)).user?.apps, ['inventory']));
    await setModule('crm', true); await setModule('pos', true); await setModule('logistics', true); await setModule('boutique', true);
    const o = await login(owner.email), s = await login(sales.email), w = await login(stock.email);
    check('owner of a shop with everything: Inventory, CRM and POS (not Logistics or Boutique)', same(o.user?.apps, ['inventory', 'crm', 'pos']), o.user?.apps);
    check('sales person: Inventory and CRM, no POS', same(s.user?.apps, ['inventory', 'crm']), s.user?.apps);
    check('stock person: Inventory only', same(w.user?.apps, ['inventory']), w.user?.apps);
    check('the sign-in answer has the shop\'s name', typeof o.user?.shopName === 'string' && o.user.shopName.includes('Throwaway OneLogin'), o.user?.shopName);
    const os = await session(o.token), oc = await crmAsks(o.token);
    check('the session says the same to the app and to CRM', same(os.data.apps, ['inventory', 'crm', 'pos']) && same(oc.data.apps, os.data.apps) && os.data.client?.name === o.user.shopName, os.data);
    check('somebody with only CRM permissions: CRM only', same(appsOf({ permissions: ['crm:sales'] }, ['inventory', 'crm', 'pos']), ['crm']));
    check('somebody with no permissions at all: no apps', same(appsOf({ permissions: [] }, ['inventory', 'crm', 'pos']), []));

    console.log('\n2. Inventory to CRM');
    const a = await toCrm(s.token), ac = await crmOpens(a);
    check('CRM opens, signed in as the same person of the same shop', a.r.status === 200 && ac.status === 200 && ac.data.session?.user?.id === sales.id && ac.data.session?.client?.id === shop.clientId, ac.data);
    check('...with the same permissions', same([...ac.data.session.user.permissions].sort(), [...(await session(s.token)).data.user.permissions].sort()));
    check('...and that sign-in is accepted when CRM asks again', (await crmAsks(ac.data.token)).status === 200);
    const exp = (t: string) => (jwt.decode(t) as any).exp;
    check('...it ends when the first one would have, not later', Math.abs(exp(ac.data.token) - exp(s.token)) <= 1, [exp(ac.data.token), exp(s.token)]);
    check('nothing about the ticket is kept in the open: only its hash', !(await prisma.signInTicket.findFirst({ where: { id: a.ticket } })));

    console.log('\n3. CRM to Inventory');
    const b = await toInventory(ac.data.token), bi = await inventoryOpens(b);
    check('Inventory opens and sets its own cookie', b.r.status === 200 && bi.status === 200 && !!cookie(bi) && !('token' in bi.data), { t: b.r.data, o: bi.data });
    check('...as the same person', (await session(cookie(bi))).data.user?.id === sales.id);

    console.log('\n4. Tickets that must not work');
    const again = await crmOpens(a);
    check('used twice: refused in plain words', again.status === 410 && again.data.reason === 'ticket_expired' && plain(again.data.message), again.data);
    const c = await toCrm(s.token);
    const stolen = await crmOpens({ ticket: c.ticket, verifier: secret().verifier });
    check('a ticket without its browser\'s secret: refused', stolen.status === 410, stolen.data);
    check('...and it is used up, so it cannot be tried again', (await crmOpens(c)).status === 410);
    check('a CRM ticket does not open Inventory', (await inventoryOpens(await toCrm(s.token))).status === 410);
    check('an Inventory ticket does not open CRM', (await crmOpens(await toInventory(s.token))).status === 410);
    const old = await toCrm(s.token);
    await prisma.signInTicket.updateMany({ where: { userId: sales.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    check('older than a minute: refused', (await crmOpens(old)).status === 410);
    const race = await toCrm(s.token);
    const five = await Promise.all([1, 2, 3, 4, 5].map(() => crmOpens(race)));
    check('five at the same moment: exactly one opens', five.filter(r => r.status === 200).length === 1, five.map(r => r.status));
    for (const [name, body] of [['nothing', {}], ['numbers', { ticket: 1, verifier: 2 }], ['long text', { ticket: 'x'.repeat(5000), verifier: 'y'.repeat(5000) }]] as const) {
      const r = await post('/auth/open', {}, body);
      check(`${name} sent as a ticket: refused, no crash`, r.status === 410 && plain(r.data.message) && !cookie(r), r.data);
    }

    console.log('\n5. Who may ask for a ticket');
    const ask = (t: string, body: any) => post('/auth/ticket', as(t), body);
    check('nobody signed in: refused', (await post('/auth/ticket', {}, { app: 'crm', challenge: secret().challenge })).status === 401);
    const no = await ask(w.token, { app: 'crm', challenge: secret().challenge });
    check('stock person asking for CRM: refused in plain words', no.status === 403 && no.data.reason === 'app_not_allowed' && plain(no.data.message), no.data);
    check('POS cannot be opened with a ticket (it has its own login)', (await ask(o.token, { app: 'pos', challenge: secret().challenge })).status === 400);
    check('a made-up app or a bad secret: refused', (await ask(o.token, { app: 'x', challenge: secret().challenge })).status === 400 && (await ask(o.token, { app: 'crm', challenge: 'short' })).status === 400);
    const scope = await post('/internal/session/open', crmKey(['session:read']), {});
    check('a service that is not CRM: refused', scope.status === 403, scope.data);
    check('CRM\'s doors without a service key: refused', (await post('/internal/session/open', {}, {})).status === 401);
    const junk = await post('/internal/session/ticket', crmKey(), { token: 'junk', app: 'inventory', challenge: secret().challenge });
    check('CRM asking for a sign-in that has ended: 401, authenticated false', junk.status === 401 && junk.data.authenticated === false, junk.data);
    const support = AuthService.generateToken({ userId: owner.id, clientId: shop.clientId, sessionVersion: owner.sessionVersion, viaConsole: true });
    check('support looking from the Console: Inventory only, no ticket to CRM', same((await session(support)).data.apps, ['inventory']) && (await toCrm(support)).r.status === 403);

    console.log('\n6. Things that change in between');
    const d = await toCrm(s.token);
    await setModule('crm', false);
    const off = await crmOpens(d);
    check('CRM switched off after the ticket was made: refused, says it is not switched on', off.status === 403 && off.data.reason === 'app_not_allowed' && plain(off.data.message), off.data);
    check('...and it is gone from the person\'s apps', same((await session(s.token)).data.apps, ['inventory']));
    await prisma.moduleSubscription.upsert({ where: { clientId_module: { clientId: shop.clientId, module: 'crm' } }, create: { clientId: shop.clientId, module: 'crm', enabledBy: 'verify-one-login' }, update: {} });
    check('...a feed left behind does not bring it back', same((await session(s.token)).data.apps, ['inventory']));
    await setModule('crm', true);
    const e = await toCrm(s.token), crmSide = (await crmOpens(await toCrm(s.token))).data.token;
    const put = await axios.patch(`${BASE}/team/members/${sales.id}/status`, { status: 'INACTIVE' }, { headers: as(o.token), validateStatus: () => true });
    check('person switched off after the ticket was made: refused', put.status === 200 && (await crmOpens(e)).status === 410, put.data);
    check('...and the CRM they had open stops', (await crmAsks(crmSide)).status === 401);
    await axios.patch(`${BASE}/team/members/${sales.id}/status`, { status: 'ACTIVE' }, { headers: as(o.token), validateStatus: () => true });

    console.log('\n7. Signing out');
    const [d1, d2] = [await login(owner.email), await login(owner.email)];
    const d1crm = (await crmOpens(await toCrm(d1.token))).data.token;
    const waiting = await toCrm(d1.token);
    await post('/auth/logout', as(d1.token));
    check('sign out in Inventory: Inventory and CRM both end on that device', (await session(d1.token)).status === 401 && (await crmAsks(d1crm)).status === 401);
    check('...a ticket made just before is useless', (await crmOpens(waiting)).status === 410);
    check('...the other device stays signed in', (await session(d2.token)).status === 200);
    const d2crm = (await crmOpens(await toCrm(d2.token))).data.token;
    const end = await post('/internal/session/end', crmKey(), { token: d2crm });
    check('sign out in CRM: both end on that device', end.status === 200 && (await session(d2.token)).status === 401 && (await crmAsks(d2crm)).status === 401, end.data);
    check('...signing out twice, or with junk, is not an error', (await post('/internal/session/end', crmKey(), { token: d2crm })).status === 200 && (await post('/internal/session/end', crmKey(), { token: 'junk' })).status === 200 && (await post('/auth/logout', as('junk'))).status === 200);
    check('...and signing in again works', (await session((await login(owner.email)).token)).status === 200);

    console.log('\n8. A sign-in from before this change');
    const before = jwt.sign({ sub: owner.id, clientId: shop.clientId, sv: owner.sessionVersion, iss: 'scal_easy_auth', aud: 'scal_easy_inventory' }, process.env.JWT_SECRET as string, { expiresIn: '1h' });
    const bs = await session(before);
    check('still works, with its apps', bs.status === 200 && same(bs.data.apps, ['inventory', 'crm', 'pos']), bs.data);
    check('...and can open CRM', (await crmOpens(await toCrm(before))).status === 200);

    console.log('\n9. One email in two shops');
    const owner2 = await find('SUPER_ADMIN', other.clientId);
    await prisma.user.update({ where: { id: owner2.id }, data: { email: owner.email, password: hash } });
    const two = await login(owner.email);
    check('asks which shop, by name', two.r.data.requiresWorkspaceSelection === true && two.r.data.workspaces?.length === 2 && two.r.data.workspaces.every((x: any) => /Throwaway/.test(x.businessName)), two.r.data);
    const [one, sec] = [await login(owner.email, shop.clientId), await login(owner.email, other.clientId)];
    check('each shop then has its own apps', same(one.user?.apps, ['inventory', 'crm', 'pos']) && same(sec.user?.apps, ['inventory']), [one.user?.apps, sec.user?.apps]);
    check('CRM opens on the chosen shop', (await crmOpens(await toCrm(one.token))).data.session?.client?.id === shop.clientId);

    console.log('\n9b. Signing in again without signing out (the sign-in page opened from a bookmark)');
    const signInOver = (token: string, email: string, password = PW) => post('/auth/login', { Cookie: `token=${token}` }, { email, password });
    const other1 = await login(sales.email);
    const b1 = await login(sales.email), b1crm = (await crmOpens(await toCrm(b1.token))).data.token;
    const wrong = await signInOver(b1.token, sales.email, 'Not-the-password-1');
    check('a wrong password ends nothing', wrong.status === 401 && (await session(b1.token)).status === 200 && (await crmAsks(b1crm)).status === 200, wrong.status);
    const reSigned = cookie(await signInOver(b1.token, sales.email));
    check('the same person again: the new sign-in works', (await session(reSigned)).status === 200);
    check('...and the one before has ended, in Inventory and in CRM', (await session(b1.token)).status === 401 && (await crmAsks(b1crm)).status === 401);
    const againCrm = (await crmOpens(await toCrm(reSigned))).data.token, next = cookie(await signInOver(reSigned, stock.email));
    check('somebody else on the same device: the person before ends in both', (await session(next)).data?.user?.id === stock.id && (await session(reSigned)).status === 401 && (await crmAsks(againCrm)).status === 401);
    check('a cookie that is junk never stops a sign-in', !!cookie(await signInOver('junk', sales.email)));
    check('the same login on another device stays signed in', (await session(other1.token)).status === 200);

    console.log('\n10. A shop with CRM and no Inventory');
    await setModule('inventory', false);
    const only = await login(owner.email, shop.clientId);
    check('the owner has CRM and POS, not Inventory', same(only.user?.apps, ['crm', 'pos']), only.user?.apps);
    check('...CRM opens from the sign-in page', (await crmOpens(await toCrm(only.token))).status === 200);
    check('...and Inventory is refused from CRM', (await toInventory(only.token)).r.status === 403);
  } finally { await shop.remove(); await other.remove(); }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { console.log(failures.map(f => ` - ${f}`).join('\n')); process.exitCode = 1; }
  await prisma.$disconnect();
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

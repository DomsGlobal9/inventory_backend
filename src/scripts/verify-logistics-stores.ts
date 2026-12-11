/**
 * Stores registered for courier pickup by themselves (11 Dec 2026), our half, over real HTTP: what is sent to Logistics, when,
 * and what the shop and the Console are told. Local servers only (4027 and the pretend Logistics on 4026).
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-logistics-stores.ts
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop } from './lib/throwaway-shop';
import { AuthService } from '../services/auth.service';

const API = 'http://localhost:4027/api/v1', LOG = 'http://localhost:4026';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)?.slice(0, 700)}`); };
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 8_000) => { const t = Date.now(); let v = await f(); while (!ok(v) && Date.now() - t < ms) { await wait(200); v = await f(); } return v; };
const seen = async () => (await axios.get(`${LOG}/__fake/stores`)).data as { stand_in: boolean; asked: any[]; now: any[] };
const fake = (p: string, body: unknown) => axios.post(`${LOG}/__fake/${p}`, body);

async function main() {
  const shop = await makeThrowawayShop('StoreA'), plain = await makeThrowawayShop('StoreB'), C = shop.clientId, L = shop.locationId;
  const admin = await prisma.platformAdmin.findFirstOrThrow({ where: { status: 'ACTIVE' }, select: { id: true, sessionVersion: true } });
  const consoleToken = AuthService.generatePlatformAdminToken({ platformAdminId: admin.id, sessionVersion: admin.sessionVersion });
  const req = async (cookie: string, method: string, p: string, data?: unknown) => { const r = await axios.request({ method, url: `${API}${p}`, data, validateStatus: () => true, timeout: 60_000, headers: { Cookie: cookie, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } }); return { status: r.status, data: r.data?.data ?? r.data, message: r.data?.message }; };
  const own = (method: string, p: string, data?: unknown, who: 'SUPER_ADMIN' | 'SALES' | 'WAREHOUSE' = 'SUPER_ADMIN') => req(`token=${shop.tokens[who]}`, method, p, data);
  const con = (method: string, p: string, data?: unknown) => req(`platform_admin_token=${consoleToken}`, method, `/admin/clients/${C}${p}`, data);
  const asked = async (id = L) => (await seen()).asked.filter(a => a.store === id);
  const state = async (id = L) => (await own('GET', '/logistics/stores')).data.stores?.find((s: any) => s.id === id);
  const switchOn = () => con('PUT', '/modules', { modules: { logistics: true } });
  try {
    console.log('1. SWITCHED ON WITH NOTHING FILLED IN');
    let r = await own('GET', '/logistics/stores'); check('before: this shop is not on Logistics', r.status === 200 && r.data.on === false && r.data.stores === null, r);
    await prisma.stockLocation.update({ where: { id: L }, data: { address: null, phone: null } });
    await own('PUT', `/locations/${L}`, { address: '12 MG Road, Hyderabad 500001', phone: '9849012345' }); await wait(700); check('a shop without Logistics: its stores are nobody\'s business', (await asked()).length === 0);
    await own('PUT', `/locations/${L}`, { address: '', phone: '' });
    r = await switchOn(); check('switched on all the same', r.status === 200, r); await wait(900);
    check('nothing half-filled is sent', (await asked()).length === 0, await asked());
    let s = await state(); check('the shop is told exactly what is missing', s.status === 'DETAILS_NEEDED' && /full address/.test(s.message) && /PIN code/.test(s.message) && /mobile number/.test(s.message), s);
    r = await con('GET', '/logistics'); const card = (k: string) => r.data.checks.find((c: any) => c.key === k); check('the Console too', card('pickups').ok === false && /Details missing: /.test(card('pickups').says) && card('addresses').ok === false && /PIN code/.test(card('addresses').says), r.data.checks);

    console.log('2. FILLED IN, BIT BY BIT');
    for (const [what, data, still] of [['an address with no PIN code', { address: '12 MG Road, Hyderabad', phone: '9849012345' }, /PIN code/], ['a landline', { address: '12 MG Road, Hyderabad 500001', phone: '040 2345 6789' }, /valid 10-digit mobile/], ['only a PIN code', { address: '500001', phone: '9849012345' }, /full address/]] as any[]) {
      r = await own('PUT', `/locations/${L}`, data); s = await state(); check(`${what}: saved, not sent, and the rest is asked for`, r.status === 200 && s.status === 'DETAILS_NEEDED' && still.test(s.message), s);
    }
    check('...still nothing sent', (await asked()).length === 0, await asked());
    await own('PUT', `/locations/${L}`, { address: ' Shop 4,  12 MG Road, Hyderabad - 500001 ', phone: '+91 98490 12345' });
    let a = await until(() => asked(), x => x.length > 0); check('complete: sent by itself, once, PIN code apart and number plain', a.length === 1 && a[0].pincode === '500001' && a[0].address === 'Shop 4, 12 MG Road, Hyderabad' && a[0].phone === '9849012345' && /@/.test(a[0].email) && a[0].contact_name.length > 1, a);
    s = await state(); check('the shop sees it is being set up, nothing to do', s.status === 'IN_PROGRESS' && /No action is needed/.test(s.message), s);

    console.log('3. READY, CHANGED, AND IN TROUBLE');
    await fake('store', { location_id: L, status: 'READY' }); s = await state(); check('ready', s.status === 'READY' && s.message === null, s); r = await con('GET', '/logistics'); check('...the Console says so', card('pickups').ok && card('addresses').ok, r.data.checks);
    await own('PUT', `/locations/${L}`, { name: 'Main Store' }); await wait(700); check('saved again with the same address: not registered a second time', (await asked()).length === 1);
    await own('PUT', `/locations/${L}`, { address: 'Shop 9, 40 Tank Bund Road, Hyderabad 500029' }); a = await until(() => asked(), x => x.length > 1); check('moved: the new address goes by itself', a.length === 2 && a[1].pincode === '500029', a);
    await fake('store', { location_id: L, status: 'ACTION_NEEDED', message: 'Shiprocket HTTP 422: phone_verified=0' }); s = await state(); check('a courier\'s raw words never reach the shop', s.status === 'ACTION_NEEDED' && !/shiprocket|http|_/i.test(s.message) && /verify the address/.test(s.message), s);
    await fake('store', { location_id: L, status: 'ACTION_NEEDED', message: 'Please confirm that this mobile number is correct.' }); s = await state(); check('...but a plain sentence does', s.message === 'Please confirm that this mobile number is correct.', s);

    console.log('4. MORE STORES, AND ONE THAT CLOSES');
    r = await own('POST', '/locations', { name: 'Guntur', code: 'GNT1', type: 'STORE', address: '14 Gandhi Road, Guntur 522002', phone: '9849055555' }); const G = r.data.id; a = await until(() => asked(G), x => x.length > 0); check('a new store is registered by itself', a.length === 1 && a[0].pincode === '522002', a);
    await own('PUT', `/locations/${G}`, { active: false }); let now = await until(seen, x => !x.now.some(n => n.location_id === G)); check('switched off: no longer used for pickups', !now.now.some(n => n.location_id === G), now.now); check('...and not asked about', (await state(G)) === undefined);
    await own('PUT', `/locations/${G}`, { active: true }); now = await until(seen, x => x.now.some(n => n.location_id === G)); check('switched on again: registered again', now.now.some(n => n.location_id === G));
    r = await own('DELETE', `/locations/${G}`); now = await until(seen, x => !x.now.some(n => n.location_id === G)); check('deleted: gone there too', r.status === 200 && !now.now.some(n => n.location_id === G), [r, now.now]);

    console.log('5. LOGISTICS AWAY');
    await fake('set', { deaf: true }); const t = Date.now(); r = await own('PUT', `/locations/${L}`, { address: 'Plot 7, Beach Road, Visakhapatnam 530002' }); check('a store is saved at once while Logistics is away', r.status === 200 && Date.now() - t < 3000, [r.status, Date.now() - t]);
    r = await own('GET', '/logistics/stores'); check('...the page says nothing wrong, no error', r.status === 200 && r.data.stores === null, r); r = await con('GET', '/logistics'); check('...the Console says it is not responding', r.status === 200 && r.data.reached === false && /not responding/.test(r.data.problem), r.data);
    await wait(500); await fake('set', { deaf: false }); const before = (await asked()).length;
    const { LogisticsStoresScheduler } = await import('../jobs/logistics-stores.scheduler'); Object.assign(process.env, { LOGISTICS_API_URL: `${LOG}/api/v1`, LOGISTICS_API_KEY: 'local-logistics-api-key-000000000000000000' });
    const run = await LogisticsStoresScheduler.runOnce(); a = await asked(); check('the hourly round sends what was missed', run.sent >= 1 && a.length === before + 1 && a.at(-1).pincode === '530002', [run, a.length, before]);
    await LogisticsStoresScheduler.runOnce(); check('...and a second round changes nothing', (await asked()).length === before + 1);

    console.log('6. WHO MAY SEE IT');
    for (const who of ['SALES', 'WAREHOUSE'] as const) check(`${who.toLowerCase()}: no`, (await own('GET', '/logistics/stores', undefined, who)).status === 403);
    check('signed out: no', (await req('', 'GET', '/logistics/stores')).status === 401); r = await req(`token=${plain.tokens.SUPER_ADMIN}`, 'GET', '/logistics/stores'); check('another shop: nothing of this one', r.data.on === false && r.data.stores === null, r);
    check('no partner is named anywhere', !/shiprocket|ithink/i.test(JSON.stringify([(await own('GET', '/logistics/stores')).data, (await con('GET', '/logistics')).data])));
    console.log(`  (Logistics: ${(await seen()).stand_in ? 'the stand-in of the agreed calls' : 'its real code'})`);
  } finally { await fake('set', { deaf: false }); await shop.remove().catch(() => undefined); await plain.remove().catch(() => undefined); }
}
main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.stack ?? e); }).finally(async () => { console.log(`\n${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

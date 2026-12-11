/**
 * Stores registered for courier pickup by themselves (11 Dec 2026), our half, over real HTTP: what is sent to Logistics, when,
 * and what the shop and the Console are told. Local servers only (4027 and the pretend Logistics on 4026).
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-logistics-stores.ts
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop } from './lib/throwaway-shop';
import { AuthService } from '../services/auth.service';
import { salesOrderService } from '../services/sales-order.service';
import { inventoryMutationService } from '../services/inventory-mutation.service';
import { collectPayment } from '../services/order-payments';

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
    s = await state(); check('...and meanwhile couriers still collect from the old one, and the shop knows', s.status === 'READY' && !s.attention && /new address is being registered/.test(s.message) && /previous address/.test(s.message), s);
    await fake('store', { location_id: L, status: 'ACTION_NEEDED', message: 'Please confirm that this mobile number is correct.' }); s = await state(); check('the new one has to be corrected: said with the reason, and the old one still works', s.status === 'READY' && s.attention && /confirm that this mobile number/.test(s.message), s); r = await con('GET', '/logistics'); check('...the Console shows it', card('pickups').ok === false && /Action needed/.test(card('pickups').says), card('pickups'));
    const n0 = (await asked()).length; await own('PUT', `/locations/${L}`, { phone: '9849054321' }); await until(() => asked(), x => x.length > n0); await wait(400); s = await until(() => state(), x => !x.attention); check('corrected: it goes on by itself', s.status === 'READY' && !s.attention, s);
    await fake('store', { location_id: L, status: 'READY' }); s = await state(); check('the new address is in use', s.status === 'READY' && s.message === null && !s.attention, s);
    await own('PUT', `/locations/${L}`, { address: 'Shop 9, 40 Tank Bund Road, Hyderabad 999999' }); s = await state(); check('a PIN code that does not exist: the shop is told which, and the old address still works', s.status === 'READY' && s.attention && /PIN code 999999 was not found/.test(s.message), s);
    await own('PUT', `/locations/${L}`, { address: 'Shop 9, 40 Tank Bund Road, Hyderabad 500029' }); s = await state(); check('put right again: nothing to do', s.status === 'READY' && !s.attention && s.message === null, s);
    const many = (await asked()).length; for (let i = 0; i < 5; i++) await state(); await Promise.all([1, 2, 3, 4].map(() => own('PUT', `/locations/${L}`, { address: 'Shop 9, 40 Tank Bund Road, Hyderabad 500029' }))); await wait(900); check('looked at and saved many times: never registered twice', (await asked()).length === many, [many, (await asked()).length]);

    console.log('4. MORE STORES, AND ONE THAT CLOSES');
    r = await own('POST', '/locations', { name: 'Guntur', code: 'GNT1', type: 'STORE', address: '14 Gandhi Road, Guntur 522002', phone: '9849055555' }); const G = r.data.id; a = await until(() => asked(G), x => x.length > 0); check('a new store is registered by itself', a.length === 1 && a[0].pincode === '522002', a);
    await fake('store', { location_id: G, status: 'ACTION_NEEDED', message: 'Shiprocket HTTP 422: phone_verified=0' }); s = await state(G); check('a courier\u2019s raw words never reach the shop', s.status === 'ACTION_NEEDED' && s.attention && !/shiprocket|http|_/i.test(s.message) && /verify the address/.test(s.message), s);
    r = await own('POST', '/locations', { name: 'Wrong PIN', code: 'WRG1', type: 'STORE', address: '2 Nowhere Street, Nocity 999999', phone: '9849055556' }); const W = r.data.id; s = await state(W); check('a first address with a wrong PIN code: not "being set up" for ever', s.status === 'ACTION_NEEDED' && /PIN code 999999 was not found/.test(s.message), s); await own('DELETE', `/locations/${W}`);
    r = await own('POST', '/locations', { name: 'Long', code: 'LNG1', type: 'STORE', address: `${'Building Number Forty Two, '.repeat(9)}Guntur 522002`, phone: '9849055557' }); s = await state(r.data.id); check('an address too long for a label: said, with how long it may be', s.status === 'ACTION_NEEDED' && /up to 150 characters/.test(s.message), s); await own('DELETE', `/locations/${r.data.id}`);
    await own('PUT', `/locations/${G}`, { active: false }); let now = await until(seen, x => !x.now.some(n => n.location_id === G)); check('switched off: no longer used for pickups', !now.now.some(n => n.location_id === G), now.now); check('...and not asked about', (await state(G)) === undefined);
    const gBefore = (await asked(G)).length; await own('PUT', `/locations/${G}`, { active: true }); now = await until(seen, x => x.now.some(n => n.location_id === G)); check('switched on again: used again, not registered a second time', now.now.some(n => n.location_id === G) && (await asked(G)).length === gBefore, await asked(G));
    r = await own('DELETE', `/locations/${G}`); now = await until(seen, x => !x.now.some(n => n.location_id === G)); check('deleted: gone there too', r.status === 200 && !now.now.some(n => n.location_id === G), [r, now.now]);

    console.log('5. LOGISTICS AWAY');
    await fake('set', { deaf: true }); const t = Date.now(); r = await own('PUT', `/locations/${L}`, { address: 'Plot 7, Beach Road, Visakhapatnam 530002' }); check('a store is saved at once while Logistics is away', r.status === 200 && Date.now() - t < 3000, [r.status, Date.now() - t]);
    r = await own('GET', '/logistics/stores'); check('...the page says nothing wrong, no error', r.status === 200 && r.data.stores === null, r); r = await con('GET', '/logistics'); check('...the Console says it is not responding', r.status === 200 && r.data.reached === false && /not responding/.test(r.data.problem), r.data);
    await wait(1500); await fake('set', { deaf: false }); const before = (await asked()).length;
    const { LogisticsStoresScheduler } = await import('../jobs/logistics-stores.scheduler'); Object.assign(process.env, { LOGISTICS_API_URL: `${LOG}/api/v1`, LOGISTICS_API_KEY: 'local-logistics-api-key-000000000000000000' });
    const run = await LogisticsStoresScheduler.runOnce(); a = await until(() => asked(), x => x.length > before); check('the hourly round sends what was missed', run.sent >= 1 && a.length === before + 1 && a.at(-1).pincode === '530002', [run, a.length, before]);
    await LogisticsStoresScheduler.runOnce(); check('...and a second round changes nothing', (await asked()).length === before + 1);

    console.log('5b. THE WHOLE CHAIN, NOTHING LINKED BY HAND');
    const { productId } = await prisma.productVariant.findUniqueOrThrow({ where: { id: shop.variantId }, select: { productId: true } }); await prisma.product.update({ where: { id: productId }, data: { hsnCode: '5007' } });
    await inventoryMutationService.applyMovement({ clientId: C, variantId: shop.variantId, locationId: L, movementType: 'IN', reason: 'PURCHASE_RECEIPT', quantityDelta: 50, unitCost: 400 } as any);
    let no = 0;
    const prices = (id: string) => until(() => own('GET', `/logistics/shipping/parcels/${id}/prices`), x => !/still being sent/.test(x.message ?? '')), book = async (id: string, o: any) => { await own('POST', `/logistics/shipping/parcels/${id}/book`, { priceId: o.priceId }); return (await until(() => own('GET', `/logistics/shipping/parcels/${id}`), x => x.data.state === 'BOOKED')).data; };
    const from = async () => (await seen() as any).booked_from as string[], staffCall = async (method: string, p: string, data?: unknown) => (await axios.request({ method, url: `${LOG}/api/v1/staff${p}`, data, headers: { 'x-api-key': 'local-logistics-money-key-0000000000000000' }, validateStatus: () => true }));
    // A second shop that has never been linked: its first parcel waits, and goes once its address is known.
    const fresh = (await own('POST', '/locations', { name: 'Chain Store', code: 'CHN1', type: 'STORE', address: '5 Canal Road, Vijayawada 520002', phone: '9849077777' })).data.id; await until(() => asked(fresh), x => x.length > 0);
    await prisma.inventoryStock.updateMany({ where: { clientId: C, locationId: L }, data: { locationId: fresh } }); const sendFrom = async () => { const o: any = await salesOrderService.createFullOrder(C, fresh, { customer: { id: shop.customerId, shippingAddress: '4 Temple Street, Vijayawada 520001' }, channel: 'ONLINE', sourceSystem: 'SCALEEZY_SHOP', externalOrderId: `ST-${Date.now()}-${++no}`, items: [{ variantId: shop.variantId, quantity: 1 }] }, 'ONLINE'); await salesOrderService.confirmOrder(C, o.id); await collectPayment(C, null, o.id, { method: 'UPI', amount: Number((await prisma.salesOrder.findUniqueOrThrow({ where: { id: o.id } })).total), key: `ST:${o.id}` } as any); r = await own('POST', '/logistics/parcels', { salesOrderId: o.id, items: [{ salesOrderItemId: o.items[0].id, quantity: 1 }], box: 'Medium', weightKg: 0.7 }); if (r.status >= 300) throw new Error(r.message); return r.data.id as string; };
    const p1 = await sendFrom(); r = await prices(p1); check('not registered yet: the parcel waits, with a plain sentence', r.status === 409 && /pickup is being set up/i.test(r.message), r);
    await fake('store', { location_id: fresh, status: 'READY' }); r = await prices(p1); check('one courier company knows the address: its prices are there, for the same parcel', r.status === 200 && r.data.options.length >= 3, r); const few = r.data.options.length;
    const f0 = (await from()).length, b1 = await book(p1, r.data.options[0]), f1 = (await from()).slice(f0); check('booked, and collected from THIS store\u2019s own registered address', b1.state === 'BOOKED' && f1.length === 1 && Number(f1[0]) > 900, [b1.state, f1]);
    r = await staffCall('GET', '/stores?show=todo'); const row = r.data?.stores?.find((x: any) => x.location_id === fresh); check('staff see one thing to do: the phone check at the other company', !!row && /phone/i.test(row.todo), r.data);
    r = await staffCall('POST', `/stores/${row?.id}/phone-verified`, { by: 'Asha' }); check('...pressed', r.status === 200, r.data); const p2 = await sendFrom(); r = await prices(p2); check('now both companies\u2019 couriers show', r.data.options.length > few, [few, r.data.options.map((o: any) => o.courier)]);
    const other = r.data.options.find((o: any) => o.courier === 'Blue Dart'), f2 = (await from()).length, b2 = await book(p2, other), f3 = (await from()).slice(f2); check('booked with the other company: from this store\u2019s own address there too', b2.state === 'BOOKED' && f3.length === 1 && /Chain Store$/.test(f3[0]), f3);

    console.log('6. WHO MAY SEE IT');
    for (const who of ['SALES', 'WAREHOUSE'] as const) check(`${who.toLowerCase()}: no`, (await own('GET', '/logistics/stores', undefined, who)).status === 403);
    check('signed out: no', (await req('', 'GET', '/logistics/stores')).status === 401); r = await req(`token=${plain.tokens.SUPER_ADMIN}`, 'GET', '/logistics/stores'); check('another shop: nothing of this one', r.data.on === false && r.data.stores === null, r);
    check('no partner is named anywhere', !/shiprocket|ithink/i.test(JSON.stringify([(await own('GET', '/logistics/stores')).data, (await con('GET', '/logistics')).data])));
    console.log(`  (Logistics: ${(await seen()).stand_in ? 'the stand-in of the agreed calls' : 'its real code'})`);
  } finally { await fake('set', { deaf: false }); await shop.remove().catch(() => undefined); await plain.remove().catch(() => undefined); }
}
main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.stack ?? e); }).finally(async () => { console.log(`\n${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

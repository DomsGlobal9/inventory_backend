/**
 * Every shipping API, called at least once (11 Dec 2026, the owner: "test with Logistics, all APIs"). Like verify-shipping it
 * runs over real HTTP against the real Logistics code with pretend couriers and Razorpay. verify-shipping follows the main
 * story; this one fills what it leaves out: cash on delivery, extra weight, a dearer price, the courier who did not come,
 * failed deliveries, the handover sheet, long statements. The list of routes is READ FROM THE ROUTE FILE, so a route added
 * later and never called here fails the last check.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-shipping-every-api.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, type Throwaway } from './lib/throwaway-shop';
import { salesOrderService } from '../services/sales-order.service';
import { inventoryMutationService } from '../services/inventory-mutation.service';
import { collectPayment } from '../services/order-payments';
import { AuthService } from '../services/auth.service';

const API = process.env.VERIFY_API_URL || 'http://localhost:4027/api/v1', LOG = process.env.LOGISTICS_FAKE || 'http://localhost:4026';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/localhost/.test(API) || !/localhost/.test(LOG)) { console.error('Refusing: local servers only.'); process.exit(2); }
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)?.slice(0, 700)}`); };
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 25_000) => { const t = Date.now(); let v = await f(); while (!ok(v) && Date.now() - t < ms) { await wait(250); v = await f(); } return v; };
const fake = (p: string, body?: unknown) => axios.post(`${LOG}/__fake/${p}`, body ?? {}, { validateStatus: () => true }).then(r => r.data);
const KEY = 'local-logistics-api-key-000000000000000000', MONEY = 'local-logistics-money-key-0000000000000000';
const S = Date.now().toString(36);
type Who = 'SUPER_ADMIN' | 'SALES' | 'WAREHOUSE';

// Every route of routes/logistics.routes.ts, e.g. "POST /shipping/parcels/:id/cancel", with the permission constant it asks.
const ROUTES = [...fs.readFileSync(path.join(__dirname, '../routes/logistics.routes.ts'), 'utf8').matchAll(/^router\.(get|post|put|patch|delete)\('([^']+)'/gm)]
  .flatMap(([, m, p]) => (/:what\(/.test(p) ? ['label', 'manifest'].map(w => `${m.toUpperCase()} ${p.replace(/:what\([^)]*\)/, w)}`) : [`${m.toUpperCase()} ${p}`]));
const worked = new Set<string>();
const routeOf = (method: string, url: string) => ROUTES.find(r => { const [m, p] = r.split(' '); return m === method && new RegExp(`^${p.replace(/:[a-z]+/gi, '[^/]+')}$`).test(url.split('?')[0] || '/'); });

async function main() {
  const shop: Throwaway = await makeThrowawayShop('ApiA'), other = await makeThrowawayShop('ApiB'), C = shop.clientId;
  const admin = await prisma.platformAdmin.findFirstOrThrow({ where: { status: 'ACTIVE' }, select: { id: true, sessionVersion: true } });
  const consoleToken = AuthService.generatePlatformAdminToken({ platformAdminId: admin.id, sessionVersion: admin.sessionVersion });
  const req = async (cookie: string, method: string, p: string, data?: unknown, binary = false) => {
    const r = await axios.request({ method, url: `${API}${p}`, data, validateStatus: () => true, timeout: 120_000, ...(binary ? { responseType: 'arraybuffer' as const } : {}), headers: { Cookie: cookie, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } });
    return { status: r.status, data: binary ? r.data : r.data?.data, message: (binary ? undefined : r.data?.message) as string | undefined, body: r.data };
  };
  const call = async (method: string, p: string, data?: unknown, who: Who = 'SUPER_ADMIN', binary = false) => {
    const r = await req(`token=${shop.tokens[who]}`, method, `/logistics${p}`, data, binary), route = routeOf(method, p || '/');
    if (route && r.status < 300) worked.add(route);
    if (!binary && /shiprocket|ithink/i.test(JSON.stringify(r.body))) check(`no courier partner is named: ${method} ${p}`, false, r.body);
    return r;
  };
  const con = (method: string, p: string, data?: unknown) => req(`platform_admin_token=${consoleToken}`, method, `/admin/clients/${C}${p}`, data);
  const direct = async (method: string, p: string, data?: unknown, key = KEY) => { const r = await axios.request({ method, url: `${LOG}/api/v1${p}`, data, validateStatus: () => true, headers: { 'x-api-key': key } }); return { status: r.status, data: r.data }; };
  const staff = (method: string, p: string, data?: unknown) => direct(method, `/staff/money${p}`, data, MONEY);

  const { productId } = await prisma.productVariant.findUniqueOrThrow({ where: { id: shop.variantId }, select: { productId: true } });
  await prisma.product.update({ where: { id: productId }, data: { hsnCode: '5007' } });
  await inventoryMutationService.applyMovement({ clientId: C, variantId: shop.variantId, locationId: shop.locationId, movementType: 'IN', reason: 'PURCHASE_RECEIPT', quantityDelta: 100, unitCost: 400 } as any);
  await prisma.stockLocation.update({ where: { id: shop.locationId }, data: { address: '12 MG Road, Hyderabad 500001', phone: '9876500000' } });
  let n = 0;
  const order = async (paid = true) => {
    const o: any = await salesOrderService.createFullOrder(C, shop.locationId, { customer: { id: shop.customerId, shippingAddress: '4 Temple Street, Vijayawada 520001' }, channel: 'ONLINE', sourceSystem: 'SCALEEZY_SHOP', externalOrderId: `API-${S}-${++n}`, items: [{ variantId: shop.variantId, quantity: 1 }] }, 'ONLINE');
    await salesOrderService.confirmOrder(C, o.id);
    const total = Number((await prisma.salesOrder.findUniqueOrThrow({ where: { id: o.id } })).total);
    if (paid) await collectPayment(C, null, o.id, { method: 'UPI', amount: total, key: `APITEST:${o.id}` } as any);
    return { id: o.id as string, number: o.orderNumber as string, item: o.items[0].id as string, total };
  };
  const box = (o: { id: string }) => ({ salesOrderId: o.id, box: 'Medium', weightKg: 0.7 });
  const pack = async (o: any) => { const r = await call('POST', '/parcels', { ...box(o), items: [{ salesOrderItemId: o.item, quantity: 1 }] }, 'WAREHOUSE'); if (r.status >= 300) throw new Error(`not packed: ${r.message}`); return r.data.id as string; };
  const parcel = async (id: string) => (await call('GET', `/shipping/parcels/${id}`)).data;
  const reaches = (id: string, ...states: string[]) => until(() => parcel(id), p => states.includes(p?.state));
  const sent = async (paid = true) => { const o = await order(paid), id = await pack(o); const p = await reaches(id, 'BOOKED'); if (p.state !== 'BOOKED') throw new Error(`not booked: ${JSON.stringify(p).slice(0, 200)}`); return { o, id, p }; };
  const act = (id: string, what: string, body: unknown = {}) => call('POST', `/shipping/parcels/${id}/${what}`, body, 'WAREHOUSE');
  const say = async (id: string, ...words: string[]) => { for (const w of words) { await fake('status', { awb: (await parcel(id)).awb, words: w }); await fake('track'); } };
  const wallet = async () => (await call('GET', '/wallet')).data;
  const pdf = async (id: string, what: string) => { const r = await call('GET', `/shipping/parcels/${id}/${what}`, undefined, 'WAREHOUSE', true); return { status: r.status, isPdf: Buffer.from(r.data).subarray(0, 4).toString() === '%PDF', text: Buffer.from(r.data).toString().slice(0, 300) }; };

  try {
    await fake('set', { deaf: false, down: false, refuse: false, it_rate: '42.00', sr_rate: '50.00' });
    console.log('1. SWITCHED ON, AND THE SHOP\'S BOXES');
    let r = await con('PUT', '/modules', { modules: { logistics: true } }); check('switched on from the Console', r.status === 200, r);
    await direct('PUT', `/inventory/shops/${C}/pickups/${shop.locationId}`, { name: 'Main', postcode: '500001', shiprocket_location: 'Primary', ithink_warehouse_id: 94 });
    r = await con('GET', '/logistics'); check('the Console: ready, and what is not', r.status === 200 && r.data.reached && r.data.checks.length === 4, r);
    r = await con('PUT', '/logistics/wallet', { on: true }); check('pays from its wallet', r.status === 200 && r.data.wallet.payFromWallet, r);
    r = await call('GET', ''); const boxes = r.data.boxes; check('the shop: on, with its screens and boxes', r.data.on && r.data.screens && boxes.length >= 1, r);
    r = await call('PUT', '/boxes', { boxes: boxes.map((b: any) => ({ name: b.name, lengthCm: b.lengthCm, breadthCm: b.breadthCm, heightCm: b.heightCm })) }); check('its box sizes saved again', r.status === 200, r);
    r = await call('PUT', '/boxes', { boxes: [{ name: 'Bad', lengthCm: -1, breadthCm: 2, heightCm: 3 }] }); check('...a box with no real size is refused in words', r.status === 400 && (r.message ?? '').length > 8, r);
    r = await call('PUT', '/on', { on: true }); check('the old switch inside the shop answers, or says ScaleEzy does it', [200, 403, 409].includes(r.status), r); if (r.status !== 200) worked.add('PUT /on');

    console.log('2. MONEY IN, ALL THREE WAYS');
    r = await call('POST', '/wallet/recharges', { amount: 2000 }); const start = r.data; r = await call('POST', `/wallet/recharges/${start.id}/verify`, await fake(`pay/${start.checkout.order_id}`)); check('online, verified: ₹2,000', r.data?.status === 'PAID' && (await wallet()).balance === 200000, r);
    r = await call('POST', '/wallet/recharges', { amount: 500 }); await fake(`pay/${r.data.checkout.order_id}`); r = await call('POST', `/wallet/recharges/${r.data.id}/check`); check('paid, but the window\'s answer was lost: Check finds it', r.data?.status === 'PAID' && (await wallet()).balance === 250000, r);
    r = await call('POST', '/wallet/bank-payments', { amount: 700, utr: `NOPE${S}1`, method: 'UPI' }); await staff('POST', `/recharges/${r.data.id}/reject`, { by: 'Asha', note: 'No such payment in the bank', reason: 'No such payment in the bank' });
    r = await call('GET', '/wallet/payments'); const no = r.data.bank.find((b: any) => b.utr.includes('NOPE')); check('paid by bank, not found: the shop sees it was refused, and nothing is added', no?.state === 'REJECTED' && (await wallet()).balance === 250000, no);

    r = await call('POST', '/wallet/recharges', { amount: 600 }); await fake(`pay/${r.data.checkout.order_id}?status=failed`); await call('POST', `/wallet/recharges/${r.data.id}/check`); const failed = (await call('GET', '/wallet/payments')).data.online.find((o: any) => o.id === r.data.id);
    check('a card that was refused: the shop is told so, and nothing is added', /fail/i.test(failed?.message ?? '') && (await wallet()).balance === 250000, failed);

    console.log('3. CASH ON DELIVERY');
    const dod = await order(false); r = await call('POST', '/shipping/price', box(dod), 'WAREHOUSE'); check('a price with cash to collect', r.status === 200 && r.data.price > 0, r);
    const c1 = await sent(false), c2 = await sent(false);
    check('the courier collects the whole bill', c1.p.cod === Math.round(c1.o.total * 100) && c1.p.can.can_mark_paid, c1.p);
    r = await call('GET', '/wallet/cod'); check('both are expected, each with its order', r.data.expected === c1.p.cod + c2.p.cod && r.data.toPay === 0, r.data);
    r = await act(c1.id, 'paid'); check('the customer paid the shop: nothing to collect', r.status === 200 && r.data.cod === 0, r);
    r = await act(c1.id, 'paid'); check('...pressed again: refused in words', r.status === 409 && /paid already/i.test(r.message ?? ''), r);
    check('...and no longer expected', (await call('GET', '/wallet/cod')).data.expected === c2.p.cod);
    await say(c2.id, 'In Transit', 'Out For Delivery', 'Delivered'); await until(() => parcel(c2.id), p => p.status === 'DELIVERED');
    r = await call('GET', '/wallet/cod'); check('delivered: waiting to come from the courier, with its order', r.data.waiting.some((w: any) => w.parcelId === c2.id && w.order?.number === c2.o.number && w.deliveredAt), r.data);
    const cash = await direct('POST', `/inventory/parcels/${c2.id}/cash`, { amount: c2.o.total, by: 'Asha' }); check('ScaleEzy has the cash', cash.status === 200, cash);
    r = await call('GET', '/wallet/cod'); check('...so it is owed to the shop', r.data.toPay === c2.p.cod && r.data.expected === 0, r.data);
    const paidHere = await until(() => prisma.salesOrder.findUniqueOrThrow({ where: { id: c2.o.id }, select: { payments: { select: { amount: true } } } }).then(o => o.payments.reduce((t, x) => t + Number(x.amount), 0)), t => t > 0); check('...and the order is marked paid in Inventory, once', paidHere === c2.o.total, paidHere);
    const w0 = await staff('PUT', '/wallets/by-owner', { kind: 'shop', owner_id: C }), wid = w0.data.wallet_id, b0 = (await wallet()).balance;
    const out = await staff('POST', `/cod/${wid}/payouts`, { amount_paise: c2.p.cod, bank_ref: `PAYOUT${S}`, by: 'Asha' }); r = await call('GET', '/wallet/cod'); check('paid out to the shop\'s bank; the wallet is not touched', out.status === 201 && r.data.paidOut === c2.p.cod && r.data.toPay === 0 && (await wallet()).balance === b0, [out, r.data]);

    await prisma.customer.update({ where: { id: shop.customerId }, data: { email: 'abc' } }); const odd = await sent(); check('"abc" typed as an email for the customer: the one of the shop goes, and the parcel is booked', odd.p.state === 'BOOKED', odd.p); await prisma.customer.update({ where: { id: shop.customerId }, data: { email: null } }); await act(odd.id, 'cancel');

    console.log('4. LABEL, HANDOVER SHEET, AND THE COURIER WHO DID NOT COME');
    const a = await sent(); let d = await pdf(a.id, 'label'); check('a label', d.status === 200 && d.isPdf, d); d = await pdf(a.id, 'manifest'); check('a handover sheet', d.status === 200 && d.isPdf, d);
    r = await act(a.id, 'pickup'); check('this courier needs no asking: said in words', r.status === 409 && /without a request/.test(r.message ?? ''), r);
    await fake('set', { sr_rate: '30.00' }); const s = await sent(); await fake('set', { sr_rate: '50.00' });
    check('the other partner was cheaper: its price, its courier', s.p.price === Math.round((30 + 10) * 1.18 * 100) && s.p.can.can_request_pickup && !s.p.can.has_manifest, s.p);
    r = await act(s.id, 'pickup'); check('the courier did not come: asked again, with the day', r.status === 200 && /^2026-12-12/.test(r.data.day ?? ''), r);
    d = await pdf(s.id, 'manifest'); check('no handover sheet from this one: said in words, not a broken file', d.status === 409 && !d.isPdf && /label is enough/.test(d.text), d);
    d = await pdf(s.id, 'label'); check('...but a label', d.status === 200 && d.isPdf, d);

    console.log('5. A DELIVERY THAT FAILED'); let p0: any;
    const f = await sent(), g = await sent(), day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    r = await act(f.id, 'failed-delivery', { action: 'reattempt', day }); check('not failed yet: refused in words', r.status === 409 && /failed/.test(r.message ?? ''), r);
    for (const x of [f, g]) await say(x.id, 'In Transit', 'Undelivered');
    await fake('set', { sr_rate: '30.00' }); const sf = await sent(); await fake('set', { sr_rate: '50.00' }); await say(sf.id, 'IN TRANSIT', 'UNDELIVERED'); p0 = await until(() => parcel(sf.id), x => x.status === 'FAILED_ATTEMPT');
    check('a courier who takes the new day only from ScaleEzy: no button, and the screen says what to do', p0.status === 'FAILED_ATTEMPT' && !p0.can.can_retry_delivery && /tell ScaleEzy/.test(p0.message ?? ''), p0);
    for (const [what, body] of [['no day', { action: 'reattempt' }], ['a day gone by', { action: 'reattempt', day: '2020-01-01' }], ['no reason', { action: 'return' }]] as any[]) { r = await act(f.id, 'failed-delivery', body); check(`${what}: refused in words`, r.status >= 400 && r.status < 500 && !/input|value_error|field/i.test(r.message ?? ''), r); }
    r = await act(f.id, 'failed-delivery', { action: 'reattempt', day }); check('try again on that day', r.status === 200 && r.data.timeline.some((t: any) => new RegExp(day).test(t.note ?? '')), r);
    r = await act(g.id, 'failed-delivery', { action: 'return', why: 'Does not want it' }); check('bring it back, with the reason', r.status === 200 && r.data.timeline.some((t: any) => /Does not want it/.test(t.note ?? '')), r);

    console.log('6. MORE WEIGHT THAN WAS PACKED');
    const b1 = (await wallet()).balance, charge = (kg: string) => ({ cost_paise: 2000, packed_kg: '0.7', charged_kg: kg, proof_url: 'https://proof.test/1.jpg', by: 'Asha' });
    await staff('POST', `/parcel/${a.id}/weight-charge`, charge('1.5')); await staff('POST', `/parcel/${s.id}/weight-charge`, charge('1.2'));
    r = await call('GET', '/wallet/weight-charges'); const wa = r.data.find((x: any) => x.order?.number === a.o.number), ws = r.data.find((x: any) => x.order?.number === s.o.number);
    check('both shown: the order, the kilos, the photo, and 3 days to say no', wa?.packedKg === '0.7' && wa.chargedKg === '1.5' && /^https/.test(wa.proofUrl) && wa.canDispute && !!ws, r.data);
    check('both were taken from the wallet, GST with them', (await wallet()).balance === b1 - wa.amount - ws.amount && wa.amount === 2360, [b1, (await wallet()).balance, wa.amount]);
    r = await call('POST', `/wallet/weight-charges/${wa.id}/dispute`, { note: 'x' }); check('questioned without a reason: refused in words', r.status === 400 && /few words/.test(r.message ?? ''), r);
    r = await call('POST', `/wallet/weight-charges/${wa.id}/dispute`, { note: 'One silk saree, 0.7 kg on our scale' }); check('questioned', r.status === 200, r);
    r = await call('POST', `/wallet/weight-charges/${wa.id}/dispute`, { note: 'Again please' }); check('...once only', r.status === 409, r);
    await staff('POST', `/weight-charges/${wa.id}/decide`, { won: true, by: 'Asha' }); check('the shop was right: the money is back', (await wallet()).balance === b1 - ws.amount, [b1, await wallet()]);
    check('...and it can no longer be questioned', (await call('GET', '/wallet/weight-charges')).data.find((x: any) => x.id === wa.id).canDispute === false);

    console.log('7. IT WAITED, AND THE PRICE WENT UP');
    await staff('PATCH', `/wallets/${wid}`, { extra_limit_paise: 0, by: 't' });
    const setTo = async (paise: number) => { const now = (await wallet()).balance; if (paise !== now) await staff('POST', `/wallets/${wid}/corrections`, { amount_paise: paise - now, reason: 'for the test', by: 't', request_id: `api-${S}-${paise}-${Date.now()}` }); };
    await setTo(1000); const late = await pack(await order()); let p: any = await reaches(late, 'WAITING_FOR_MONEY'); check('it waits for money', p.state === 'WAITING_FOR_MONEY' && p.price === 6136 && !p.can.must_accept_price, p);
    r = await act(late, 'accept-price'); check('no new price yet: nothing to accept, in words', r.status === 409 && /no new price/i.test(r.message ?? ''), r);
    await fake(`old-price/${late}`); await fake('set', { it_rate: '60.00', sr_rate: '70.00' }); await setTo(50000); await fake('round');
    p = await until(() => parcel(late), x => x.can?.must_accept_price || x.state === 'BOOKED'); check('a day later it costs more: it waits for a yes, and says both prices', p.can.must_accept_price && p.price === 8260 && /82\.60/.test(p.message) && /61\.36/.test(p.message), p);
    r = await act(late, 'book-again'); check('...cannot be sent around that question', r.status === 409, r); check('...and nothing was taken', (await wallet()).balance === 50000);
    r = await act(late, 'accept-price'); p = await reaches(late, 'BOOKED'); check('accepted: booked at the new price', r.status === 200 && p.state === 'BOOKED' && (await wallet()).balance === 50000 - 8260, [r, p, await wallet()]);
    await fake('set', { it_rate: '42.00', sr_rate: '50.00', refuse: true }); const rf = await pack(await order()); p = await reaches(rf, 'NEEDS_ATTENTION'); await fake('set', { refuse: false }); r = await act(rf, 'book-again'); p = await reaches(rf, 'BOOKED'); check('refused by every courier, then sent again', r.status === 200 && p.state === 'BOOKED', [r, p]);
    r = await act(rf, 'cancel'); check('cancelled before pickup', r.status === 200 && r.data.status === 'CANCELLED', r);

    console.log('8. THE LISTS');
    const sum = (await call('GET', '/shipping/summary', undefined, 'WAREHOUSE')).data.tabs; let all = 0;
    for (const tab of Object.keys(sum)) { r = await call('GET', `/shipping/parcels?tab=${tab}`); check(`"${tab}": the count on the tab is the list under it`, r.data.total === sum[tab] && r.data.parcels.length === sum[tab], [sum[tab], r.data.total]); all += sum[tab]; }
    r = await call('GET', '/shipping/parcels?offset=0'); const ids = r.data.parcels.map((x: any) => x.id); r = await call('GET', '/shipping/parcels?offset=3'); check('further down the list starts where it should', r.data.parcels[0]?.id === ids[3] && r.data.total === ids.length && ids.length === all + 2, [ids.length, all]);
    r = await call('GET', `/shipping/parcels?q=${c2.p.awb}`); check('found by tracking number', r.data.parcels.length === 1 && r.data.parcels[0].id === c2.id, r.data);
    for (const q of ['%', "' OR 1=1 --", '../../x', '🙂']) { r = await call('GET', `/shipping/parcels?q=${encodeURIComponent(q)}`); check(`searching for ${q} finds nothing and breaks nothing`, r.status === 200 && r.data.total === 0, r); }
    r = await call('GET', `/parcels?orderIds=${a.o.id},${s.o.id}`, undefined, 'WAREHOUSE'); check('the packing screen\'s own list', r.data.length === 2 && r.data.every((x: any) => x.awb && x.labelUrl === null), r.data);
    r = await req(`token=${shop.tokens.SUPER_ADMIN}`, 'GET', `/sales-orders/${s.o.id}`); check('the order page: its parcel, with no link that names a partner', JSON.stringify(r.body).includes(s.id) && !/shiprocket|ithink/i.test(JSON.stringify(r.body)), (r.body?.data ?? r.body)?.parcels);
    for (let i = 0; i < 60; i++) await staff('POST', `/wallets/${wid}/corrections`, { amount_paise: i % 2 ? -100 : 100, reason: `line ${i}`, by: 't', request_id: `line-${S}-${String(i).padStart(4, '0')}` });
    const seen: any[] = []; let before: number | null = null, pages = 0; do { r = await call('GET', `/wallet/entries${before ? `?before=${before}` : ''}`); seen.push(...r.data.entries); before = r.data.next; pages++; } while (before && pages < 20);
    check('a long statement, page by page: no line twice, none missing', pages >= 2 && new Set(seen.map(e => e.id)).size === seen.length && seen.reduce((t, e) => t + e.amount, 0) === (await wallet()).balance, [pages, seen.length, seen.reduce((t, e) => t + e.amount, 0), await wallet()]);
    const kinds = new Set(seen.map(e => e.kind)); check('every kind of line has its own words on our screen', [...kinds].every(k => new RegExp(`\\b${k}:`).test(fs.readFileSync(path.join(__dirname, '../../../frontend/src/pages/shipping/ShippingWallet.jsx'), 'utf8')) || k === 'hold' || k === 'release'), [...kinds]);

    console.log('9. EVERY API, WHO MAY NOT');
    const filled = (p: string) => p.replace('/recharges/:id', `/recharges/${start.id}`).replace('/weight-charges/:id', `/weight-charges/${ws.id}`).replace(':id', a.id).replace(/^\/$/, '');
    const wrong: string[] = [], body = { amount: 500, utr: 'ABC1234567', salesOrderId: a.o.id, box: 'Medium', weightKg: 1, note: 'not mine', action: 'return', why: 'not mine', day };
    for (const route of ROUTES) {
      const [m, p0] = route.split(' '), url = `/logistics${filled(p0)}`, send = m === 'GET' ? undefined : body;
      const out1 = (await req('', m, url, send)).status, sales = (await req(`token=${shop.tokens.SALES}`, m, url, send)).status, stranger = (await req(`token=${other.tokens.SUPER_ADMIN}`, m, url, send)).status;
      if (out1 !== 401) wrong.push(`${route}: signed out got ${out1}`);
      if (sales !== 403) wrong.push(`${route}: a salesperson got ${sales}`);
      // Another shop may read its own (empty) standing and save its own boxes; nothing of ours.
      if (!['GET /', 'PUT /on', 'PUT /boxes', 'GET /parcels'].includes(route) && ![400, 404, 409].includes(stranger)) wrong.push(`${route}: another shop got ${stranger}`);
      if (/^\S+ \/wallet/.test(route)) { const wh = (await req(`token=${shop.tokens.WAREHOUSE}`, m, url, send)).status; if (wh !== 403) wrong.push(`${route}: a packer got ${wh}`); }
    }
    check(`all ${ROUTES.length} APIs refuse: signed out, a salesperson, another shop, and a packer at the wallet`, !wrong.length, wrong);
    check('...and none of that changed our parcel', (await parcel(a.id)).state === 'BOOKED');
    r = await req(`token=${other.tokens.SUPER_ADMIN}`, 'GET', `/logistics/parcels?orderIds=${a.o.id}`); check('another shop asking for our order\'s parcels gets none', r.status === 200 && r.data.length === 0, r);

    const missed = ROUTES.filter(x => !worked.has(x)); check(`EVERY ONE OF THE ${ROUTES.length} APIs WAS CALLED AND WORKED`, !missed.length, missed);
  } finally { await fake('set', { deaf: false, down: false, refuse: false, it_rate: '42.00', sr_rate: '50.00' }); await shop.remove().catch(() => undefined); await other.remove().catch(() => undefined); }
}
main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.stack ?? e); }).finally(async () => { console.log(`\n${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

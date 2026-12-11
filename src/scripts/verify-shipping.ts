/**
 * Shipping with a wallet (PLAN-logistics.md 14), end to end over real HTTP: this server (4027) and a local Logistics server
 * running its real code with pretend couriers and a pretend Razorpay (PLAN-help/local-logistics/run.py, 4026).
 *   A. the Console's one switch: both sides, and back again when Logistics does not answer
 *   B. who may see what: owner, packer, salesperson, another shop
 *   C. what a courier would refuse is said before packing; packed, it waits with every courier's price and nothing is charged
 *   D. money in: online (paid, closed, wrong signature, twice) and by bank
 *   E. a courier picked and booked, charged once at the price shown; the label; no courier partner named anywhere
 *   F. cancelled before pickup: money back, pieces back, the order packs again; the books and the points are right
 *   G. not enough money: refused, nothing kept; money added: booked
 *   H. refused by the courier picked: no other is booked instead; cancel, put the address right, pack again
 *   I. on the way, delivery failed, try again, back to the shop; a collected parcel is never "unpacked"
 *   J. part of an order packed and unpacked; a message sent twice
 *   K. switching off
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-shipping.ts
 */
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
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 20_000) => { const t = Date.now(); let v = await f(); while (!ok(v) && Date.now() - t < ms) { await wait(250); v = await f(); } return v; };
const fake = (p: string, body?: unknown) => axios.post(`${LOG}/__fake/${p}`, body ?? {}, { validateStatus: () => true }).then(r => r.data);
const S = Date.now().toString(36);

async function main() {
  const shop: Throwaway = await makeThrowawayShop('ShipA'), other = await makeThrowawayShop('ShipB');
  const C = shop.clientId;
  const admin = await prisma.platformAdmin.findFirstOrThrow({ where: { status: 'ACTIVE' }, select: { id: true, sessionVersion: true } });
  const consoleToken = AuthService.generatePlatformAdminToken({ platformAdminId: admin.id, sessionVersion: admin.sessionVersion });
  const req = async (cookie: string, method: string, p: string, data?: unknown) => {
    const r = await axios.request({ method, url: `${API}${p}`, data, validateStatus: () => true, timeout: 120_000, headers: { Cookie: cookie, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } });
    return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined, body: r.data, type: String(r.headers['content-type'] ?? '') };
  };
  const call = (method: string, p: string, data?: unknown, who: 'SUPER_ADMIN' | 'SALES' | 'WAREHOUSE' = 'SUPER_ADMIN') => req(`token=${shop.tokens[who]}`, method, `/logistics${p}`, data);
  const con = (method: string, p: string, data?: unknown) => req(`platform_admin_token=${consoleToken}`, method, `/admin/clients/${C}${p}`, data);
  const direct = async (method: string, p: string, data?: unknown, key = 'local-logistics-api-key-000000000000000000') => (await axios.request({ method, url: `${LOG}/api/v1${p}`, data, validateStatus: () => true, headers: { 'x-api-key': key } }));

  const variant = await prisma.productVariant.findFirstOrThrow({ where: { clientId: C, product: { status: 'ACTIVE', trashedAt: null, isService: false } }, select: { id: true } });
  await inventoryMutationService.applyMovement({ clientId: C, variantId: variant.id, locationId: shop.locationId, movementType: 'IN', reason: 'PURCHASE_RECEIPT', quantityDelta: 100, unitCost: 400 } as any);
  await prisma.stockLocation.update({ where: { id: shop.locationId }, data: { address: '12 MG Road, Hyderabad 500001', phone: '9876500000' } });
  const theProduct = (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id }, select: { productId: true } })).productId;
  const stock = async () => { const s = await prisma.inventoryStock.findFirstOrThrow({ where: { variantId: variant.id, locationId: shop.locationId } }); return `${s.quantity}/${s.reservedQty}`; };
  let n = 0;
  const order = async (pin: string | null = '520001', quantity = 2, paid = true) => {
    const o: any = await salesOrderService.createFullOrder(C, shop.locationId, { customer: { id: shop.customerId, shippingAddress: `4 Temple Street, Vijayawada${pin ? ` ${pin}` : ''}` }, channel: 'ONLINE', sourceSystem: 'SCALEEZY_SHOP', externalOrderId: `SHIP-${S}-${++n}`, items: [{ variantId: variant.id, quantity }] }, 'ONLINE');
    await salesOrderService.confirmOrder(C, o.id);
    const row = await prisma.salesOrder.findUniqueOrThrow({ where: { id: o.id } });
    if (paid) await collectPayment(C, null, o.id, { method: 'UPI', amount: Number(row.total), key: `SHIPTEST:${o.id}` } as any);
    return { id: o.id as string, number: o.orderNumber as string, item: o.items[0].id as string };
  };
  type O = Awaited<ReturnType<typeof order>>;
  const state = async (o: O) => { const r = await prisma.salesOrder.findUniqueOrThrow({ where: { id: o.id }, include: { items: true } }); return `${r.status}:${r.items[0].fulfilledQty}`; };
  /** Packed and sent; then the couriers' prices; then one booked (the cheapest, unless told). */
  const send = async (o: O, quantity = 2) => call('POST', '/parcels', { salesOrderId: o.id, items: [{ salesOrderItemId: o.item, quantity }], box: 'Medium', weightKg: 0.7 }, 'WAREHOUSE');
  const prices = (id: string, who: any = 'WAREHOUSE') => until(() => call('GET', `/shipping/parcels/${id}/prices`, undefined, who), r => !/still being sent/.test(r.message ?? ''), 15_000);
  const book = (id: string, priceId: string, who: any = 'WAREHOUSE') => call('POST', `/shipping/parcels/${id}/book`, { priceId }, who);
  const pack = async (o: O, quantity = 2) => { const p = await send(o, quantity); if (p.status >= 300) return p; const q = await prices(p.data.id); if (q.status === 200) await book(p.data.id, q.data.options[0].priceId); return p; };
  const parcel = (id: string) => call('GET', `/shipping/parcels/${id}`);
  const reaches = (id: string, ...states: string[]) => until(() => parcel(id), r => states.includes(r.data?.state), 25_000);
  const money = async () => { const w = (await call('GET', '/wallet')).data; return w ? `${w.balance}/${w.held}` : 'none'; };
  const ours = (id: string) => prisma.logisticsParcel.findUniqueOrThrow({ where: { id } });
  const noNames = (what: string, v: unknown) => check(`no courier partner is named: ${what}`, !/shiprocket|ithink|razorpay_key|api-key/i.test(JSON.stringify(v)), v);

  try {
    await fake('set', { deaf: false, down: false, refuse: false, it_rate: '49.56', sr_rate: '50.00' });
    console.log('A. ONE SWITCH, BOTH SIDES');
    let r = await con('GET', '/logistics'); check('before: off, and it says so', r.status === 200 && r.data.on === false && r.data.configured === true, r);
    check('the shop has no shipping screens yet', (await call('GET', '')).data.screens === false);
    r = await con('PUT', '/modules', { modules: { logistics: true } }); check('switched on', r.status === 200 && r.data.modules.includes('logistics'), r);
    const there = async () => (await direct('GET', '/inventory/shops')).data.find((s: any) => s.client_id === C);
    check('Logistics has the shop, on', JSON.stringify(await there()).includes('true'), await there());
    check('the shop has the screens now', (await call('GET', '')).data.screens === true);
    r = await con('GET', '/logistics');
    const lines = Object.fromEntries(r.data.checks.map((c: any) => [c.key, c.ok]));
    await prisma.product.update({ where: { id: theProduct }, data: { hsnCode: '5007' } });
    check('the store is not linked to a pickup: it warns', lines.pickups === false && lines.addresses === true && r.data.reached, r.data.checks);
    const early = await order(), ep = await send(early); r = await prices(ep.data.id); check('prices before the pickup is linked: a sentence, not an error', r.status === 409 && /pickup is being set up/i.test(r.message ?? ''), r);
    await direct('PUT', `/inventory/shops/${C}/pickups/${shop.locationId}`, { name: 'Main', postcode: '500001', shiprocket_location: 'Primary', ithink_warehouse_id: 94 });
    r = await con('GET', '/logistics'); check('linked: the warning goes', r.data.checks.find((c: any) => c.key === 'pickups').ok === true, r.data.checks);
    noNames('the Console\'s answer', r.data);

    console.log('B. WHO MAY SEE WHAT');
    check('a packer sees no wallet', (await call('GET', '/wallet', undefined, 'WAREHOUSE')).status === 403 && (await call('GET', '/wallet/entries', undefined, 'WAREHOUSE')).status === 403);
    check('a packer cannot put money in', (await call('POST', '/wallet/recharges', { amount: 500 }, 'WAREHOUSE')).status === 403 && (await call('POST', '/wallet/bank-payments', { amount: 500, utr: 'ABC123456' }, 'WAREHOUSE')).status === 403);
    check('a packer sees the parcels', (await call('GET', '/shipping/summary', undefined, 'WAREHOUSE')).status === 200);
    check('...and no money in that answer', !/balance|wallet/i.test(JSON.stringify((await call('GET', '/shipping/summary', undefined, 'WAREHOUSE')).data)));
    check('a salesperson sees neither', (await call('GET', '/shipping/summary', undefined, 'SALES')).status === 403 && (await call('GET', '/wallet', undefined, 'SALES')).status === 403);
    check('nobody signed out', (await req('', 'GET', '/logistics/wallet')).status === 401);
    const adminRole = await prisma.role.findFirstOrThrow({ where: { clientId: C, name: 'ADMIN' }, include: { permissions: { include: { permission: true } } } });
    check('an Admin role has both money permissions', ['shipping:wallet_view', 'shipping:wallet_recharge'].every(k => adminRole.permissions.some(p => p.permission.key === k)));

    console.log('C. THE PRICE, AND THE WALLET SWITCHED ON');
    await prisma.product.update({ where: { id: theProduct }, data: { hsnCode: '5007' } });
    r = await prices(ep.data.id); check('the pickup is linked: that parcel has its prices now', r.status === 200 && r.data.options.length >= 2, r); await call('POST', `/shipping/parcels/${ep.data.id}/cancel`, {}, 'WAREHOUSE');
    await prisma.customer.update({ where: { id: shop.customerId }, data: { email: null } });
    await prisma.product.update({ where: { id: theProduct }, data: { hsnCode: null } }); const bare = await order();
    const sBare = await stock(); r = await send(bare); check('a product with no HSN code: refused before packing, with the product to open, nothing moved', r.status === 400 && /HSN/.test(r.message ?? '') && (r.body.details ?? r.body.error?.details)?.fix?.[0]?.productId === theProduct && await stock() === sBare && await state(bare) === 'CONFIRMED:0', r);
    await prisma.product.update({ where: { id: theProduct }, data: { hsnCode: '5007' } });
    for (const [what, o, body, says] of [['no PIN code', await order(null), {}, /PIN code/], ['no weight', bare, { weightKg: 0 }, /weight/i], ['an unknown box', bare, { box: 'Sofa' }, /box/i]] as any[]) {
      r = await call('POST', '/parcels', { salesOrderId: o.id, items: [{ salesOrderItemId: o.item, quantity: 2 }], box: 'Medium', weightKg: 0.7, ...body }, 'WAREHOUSE'); check(`${what}: told in words, nothing packed`, r.status === 400 && says.test(r.message ?? '') && await state(o) === 'CONFIRMED:0', r);
    }
    r = await con('PUT', '/logistics/wallet', { on: true }); check('the Console switches the wallet on', r.status === 200 && r.data.wallet.payFromWallet === true, r);
    await prisma.loyaltySettings.upsert({ where: { clientId: C }, create: { clientId: C, enabled: true, earnOnlineShop: true, pointsPer100: 1 }, update: { enabled: true, earnOnlineShop: true } });
    const points = async () => (await prisma.customer.findUniqueOrThrow({ where: { id: shop.customerId } })).loyaltyPoints; const p0 = await points();
    const first = await order(), before = await stock(), sentOut = await send(first), id1 = sentOut.data.id; check('packed and sent', sentOut.status === 201 || sentOut.status === 200, sentOut);
    { const now = (await call('GET', '/shipping/parcels?tab=to_book', undefined, 'WAREHOUSE')).data; check('it is on the Logistics page at once, even while it is still on its way there', now.parcels.filter((p: any) => p.id === id1).length === 1 && now.total === now.parcels.length, now); }
    r = await reaches(id1, 'WAITING_FOR_COURIER'); check('it lands in Logistics by itself and waits: nothing booked, no courier, no charge', r.data.state === 'WAITING_FOR_COURIER' && !r.data.awb && r.data.can.can_book && r.data.can.can_cancel && r.data.price === null && await money() === '0/0', r.data);
    check('it is under "To book"', (await call('GET', '/shipping/parcels?tab=to_book')).data.parcels.some((p: any) => p.id === id1) && (await call('GET', '/shipping/summary')).data.tabs.to_book === 1);
    r = await prices(id1); const opts = r.data.options; check('every courier with its price, cheapest first: 49.56 with GST in it + 10 + 18% of 10 = ₹61.36', r.status === 200 && opts[0].price === 6136 && opts[0].cheapest && opts.length >= 5 && opts.every((o: any, i: number) => !i || o.price >= opts[i - 1].price), opts);
    check('each courier once, names tidy, one fastest', new Set(opts.map((o: any) => o.courier.toLowerCase())).size === opts.length && !opts.some((o: any) => /_|\d\s*kg/i.test(o.courier)) && opts.filter((o: any) => o.fastest).length === 1 && opts.find((o: any) => o.fastest).days === Math.min(...opts.map((o: any) => o.days)), opts); noNames('the prices', r.data);
    check('the wallet is empty: every price says how much is missing', opts.every((o: any) => !o.enough && o.shortBy === o.price), opts);
    r = await req(`token=${other.tokens.SUPER_ADMIN}`, 'GET', `/logistics/shipping/parcels/${id1}/prices`); check('another shop gets no prices of ours', [404, 409].includes(r.status), r);
    r = await call('GET', `/shipping/parcels/${id1}/prices`, undefined, 'SALES'); check('a salesperson gets none', r.status === 403, r.status);

    console.log('D. MONEY IN');
    r = await call('POST', '/wallet/recharges', { amount: 100 }); check('₹100 is under the smallest (₹500), in words', r.status === 400 && /500/.test(r.message ?? ''), r);
    for (const amount of [0, -5, 'abc', 9e9]) { r = await call('POST', '/wallet/recharges', { amount }); check(`"${amount}" is refused in words`, r.status === 400 && !/nan|input|value/i.test(r.message ?? ''), r); }
    r = await call('POST', '/wallet/recharges', { amount: 500 }); const start = r.data;
    check('₹500 opens the payment window', r.status === 201 && start.checkout.amount === 50000 && /^order_/.test(start.checkout.order_id) && start.checkout.key.startsWith('rzp_test_'), r);
    check('nothing is in the wallet yet', await money() === '0/0');
    r = await call('POST', `/wallet/recharges/${start.id}/check`); check('not paid yet: Check says so and adds nothing', r.status === 200 && r.data.status !== 'PAID' && await money() === '0/0', r);
    r = await call('POST', `/wallet/recharges/${start.id}/verify`, { razorpay_order_id: start.checkout.order_id, razorpay_payment_id: 'pay_TEST999999', razorpay_signature: 'a'.repeat(64) });
    check('a made-up payment is refused and adds nothing', r.status >= 400 && await money() === '0/0', r);
    const paid = await fake(`pay/${start.checkout.order_id}`);
    r = await call('POST', `/wallet/recharges/${start.id}/verify`, paid); check('paid: ₹500 is in', r.status === 200 && r.data.status === 'PAID' && await money() === '50000/0', [r, await money()]);
    await Promise.all([call('POST', `/wallet/recharges/${start.id}/verify`, paid), call('POST', `/wallet/recharges/${start.id}/check`), call('POST', `/wallet/recharges/${start.id}/verify`, paid)]);
    check('told three more times at once: still ₹500', await money() === '50000/0', await money());
    r = await call('POST', '/wallet/bank-payments', { amount: 1000, utr: `HDFC ${S} 1234`, method: 'BANK' }); check('paid by bank: waiting, nothing added', r.status === 201 && r.data.state === 'PENDING' && await money() === '50000/0', r);
    const again = await call('POST', '/wallet/bank-payments', { amount: 1000, utr: `hdfc-${S}-1234`, method: 'BANK' }); check('the same payment number twice: refused in words', again.status === 409 && /already/i.test(again.message ?? ''), again);
    const pays = (await call('GET', '/wallet/payments')).data; check('the shop sees it is waiting', pays.bank.some((b: any) => b.state === 'PENDING' && b.amount === 100000) && pays.online.some((o: any) => o.status === 'PAID'), pays);
    await direct('POST', `/staff/money/recharges/${r.data.id}/confirm`, { by: 'Asha' }, 'local-logistics-money-key-0000000000000000');
    check('ScaleEzy sees the money: ₹1,500 in all', await money() === '150000/0', await money());

    console.log('E. PACKED AND BOOKED');
    r = await prices(id1); const list1 = r.data.options; check('with money in: every one can be booked', list1.every((o: any) => o.enough && o.shortBy === 0), list1);
    const pick = list1.find((o: any) => o.courier === 'Blue Dart') ?? list1[1], shownPrice = pick.price; await fake('set', { it_rate: '55.00', sr_rate: '62.00' });   // dearer a moment later
    r = await book(id1, 'nonsense'); check('a price that does not exist: refused in words, nothing kept', r.status === 409 && /expired/i.test(r.message ?? '') && await money() === '150000/0', r);
    r = await book(id1, ''); check('no courier picked: refused in words', r.status === 400 && /select a courier/i.test(r.message ?? ''), r);
    const standing = async () => (await axios.get(`${LOG}/__fake/standing`)).data.standing.length as number, standing0 = await standing();
    const twice = await Promise.all([book(id1, pick.priceId), book(id1, pick.priceId), book(id1, pick.priceId)]); check('Book pressed three times at once: never an error page', twice.every(x => x.status === 200 || x.status === 409), twice.map(x => [x.status, x.message]));
    r = await reaches(id1, 'BOOKED'); check('booked with the courier picked, not the cheapest', r.data.state === 'BOOKED' && !!r.data.awb && r.data.courier === pick.courier, [pick, r.data]);
    check('charged once, at the price shown, not the dearer one', r.data.price === shownPrice && await money() === `${150000 - shownPrice}/0`, [r.data.price, await money()]);
    check('only one courier is standing for it', (await standing()) - standing0 === 1, [standing0, await standing()]);
    { const again = await prices(id1); check('booked already: no more prices, in words', again.status === 409 && /already booked/i.test(again.message ?? ''), again); }
    check('the order and the customer are with it', r.data.order.number === first.number && !!r.data.order.id, r.data.order);
    await fake('set', { it_rate: '49.56', sr_rate: '50.00' });
    const list = await call('GET', '/shipping/parcels?tab=to_hand_over'); check('it is under "To hand over"', list.data.parcels.some((p: any) => p.id === id1) && (await call('GET', '/shipping/summary')).data.tabs.to_hand_over === 1, list);
    check('found by order number', (await call('GET', `/shipping/parcels?q=${first.number}`)).data.parcels.some((p: any) => p.id === id1));
    const lab = await axios.get(`${API}/logistics/shipping/parcels/${id1}/label`, { headers: { Cookie: `token=${shop.tokens.WAREHOUSE}` }, responseType: 'arraybuffer', validateStatus: () => true });
    check('the label is a PDF, through us', lab.status === 200 && String(lab.headers['content-type']).includes('pdf') && Buffer.from(lab.data).subarray(0, 4).toString() === '%PDF');
    noNames('the parcel', r.data); noNames('the list', list.data); noNames('the statement', (await call('GET', '/wallet/entries')).data);
    const st = (await call('GET', '/wallet/entries')).data.entries; check('the statement names the order', st.some((e: any) => e.order?.number === first.number && e.amount === -shownPrice), st);
    for (const [m, p] of [['GET', ''], ['POST', '/cancel'], ['POST', '/book-again'], ['GET', '/label']]) { r = await req(`token=${other.tokens.SUPER_ADMIN}`, m, `/logistics/shipping/parcels/${id1}${p}`); check(`another shop: ${m} ${p || 'parcel'} is refused`, [404, 409].includes(r.status), r.status); }

    console.log('F. CANCELLED BEFORE PICKUP');
    await until(() => ours(id1), p => p.status === 'BOOKED');
    const day = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const dayBook = async () => { const b = (await req(`token=${shop.tokens.SUPER_ADMIN}`, 'GET', `/daybook?date=${day}`)).data; return b; };
    const b1 = await dayBook(); const p1 = await points(); check('sent out: the customer earned points', p1 > p0, [p0, p1]);
    check('sent out: the pieces have left', await stock() !== before && await state(first) === 'DISPATCHED:2', [before, await stock(), await state(first)]);
    r = await call('POST', `/shipping/parcels/${id1}/cancel`, {}, 'WAREHOUSE'); check('cancelled', r.status === 200 && (r.data.state === 'CANCELLED' || r.data.status === 'CANCELLED'), r);
    check('the full price is back', await money() === '150000/0', await money());
    check('the pieces are back and still held for the order', await stock() === before, [before, await stock()]);
    check('the order waits to be packed again', await state(first) === 'CONFIRMED:0', await state(first));
    check('its sale is off the books', await prisma.salesLedger.count({ where: { salesOrderId: first.id } }) === 0);
    check('...and they are taken back', await points() === p0, [p0, await points()]);
    const b2 = await dayBook();
    if (b1 && b2) { const g = (b: any) => JSON.stringify(b.sales ?? b); check('the Day Book no longer counts it as a sale or a customer return', !/"CUSTOMER_RETURN"/.test(JSON.stringify(b2)) && g(b1) !== g(b2), b2.sales ?? Object.keys(b2)); }
    else check('the Day Book could be read', false, [b1, b2]);
    r = await call('POST', `/shipping/parcels/${id1}/cancel`, {}, 'WAREHOUSE'); await wait(2500);
    check('pressed again, and Logistics\' own message arrives: nothing moves twice', await stock() === before && await state(first) === 'CONFIRMED:0' && await money() === '150000/0', [await stock(), await state(first)]);
    const ret = await prisma.dispatchItem.findFirstOrThrow({ where: { dispatch: { salesOrderId: first.id } } });
    r = await req(`token=${shop.tokens.SUPER_ADMIN}`, 'POST', '/returns', { salesOrderId: first.id, reason: 'OTHER', items: [{ dispatchItemId: ret.id, quantity: 1 }] }); check('nothing that was never sent can be "returned"', r.status >= 400 && r.status < 500, r);
    const pk2 = await pack(first); r = await reaches(pk2.data.id, 'BOOKED'); check('packed again: a new parcel, booked, one price taken', r.data.state === 'BOOKED' && await money() === `${150000 - 6136}/0` && await state(first) === 'DISPATCHED:2', [r.data, await money()]);
    check('sent for real: the points are earned once', await points() === p1, [p1, await points()]);

    console.log('G. WAITING FOR MONEY');
    const wid = (await call('GET', '/wallet')).data; await con('PUT', '/logistics/wallet', { on: true });
    const w = (await direct('PUT', '/staff/money/wallets/by-owner', { kind: 'shop', owner_id: C }, 'local-logistics-money-key-0000000000000000')).data;
    await direct('PATCH', `/staff/money/wallets/${w.wallet_id}`, { extra_limit_paise: 0, by: 't' }, 'local-logistics-money-key-0000000000000000');
    await direct('POST', `/staff/money/wallets/${w.wallet_id}/corrections`, { amount_paise: 5900 - wid.balance, reason: 'for the test', by: 't', request_id: `t-${S}-000001` }, 'local-logistics-money-key-0000000000000000');
    const poor = await order(); const pk3 = await send(poor); r = await prices(pk3.data.id);
    check('₹59 in the wallet, ₹61.36 to send: short by ₹2.36', !r.data.options[0].enough && r.data.options[0].shortBy === 236, r.data.options[0]);
    r = await book(pk3.data.id, r.data.options[0].priceId); check('booked all the same: refused, with how much to add', r.status === 409 && /2\.36/.test(r.message ?? '') && (r.body.details ?? r.body.error?.details)?.shortBy === 236, r);
    check('...it still waits, and nothing is taken or kept', (await parcel(pk3.data.id)).data.state === 'WAITING_FOR_COURIER' && await money() === '5900/0', await money());
    r = await call('POST', '/wallet/recharges', { amount: 500 }); await call('POST', `/wallet/recharges/${r.data.id}/verify`, await fake(`pay/${r.data.checkout.order_id}`)); await wait(1500);
    check('money added: nothing is booked by itself, the person still picks', (await parcel(pk3.data.id)).data.state === 'WAITING_FOR_COURIER' && await money() === '55900/0', await money());
    r = await prices(pk3.data.id); const stale = r.data.options[0].priceId; await fake('old-prices'); r = await book(pk3.data.id, stale); check('prices seen long ago: asked to look again, nothing booked', r.status === 409 && /expired/i.test(r.message ?? '') && await money() === '55900/0', r);
    r = await prices(pk3.data.id); await book(pk3.data.id, r.data.options[0].priceId); r = await reaches(pk3.data.id, 'BOOKED'); check('looked again and booked', r.data.state === 'BOOKED' && await money() === `${55900 - 6136}/0`, [r.data.state, await money()]);

    console.log('H. THE COURIERS SAY NO');
    const bad1 = await order(); const held = await stock(), m0 = await money();
    const pk4 = await send(bad1); r = await prices(pk4.data.id); const tried = r.data.options[0]; await fake('set', { refuse: true }); r = await book(pk4.data.id, tried.priceId); check('Book answers at once that this courier said no, in words', r.status === 200 && r.data.state === 'WAITING_FOR_COURIER' && /Nothing was charged/.test(r.data.message ?? ''), r);
    r = await until(() => parcel(pk4.data.id), x => x.data.state === 'WAITING_FOR_COURIER' && !!x.data.message); check('the courier picked says no: back to choosing, with why, and no other courier instead', r.data.state === 'WAITING_FOR_COURIER' && /select another courier/i.test(r.data.message ?? '') && !r.data.awb && r.data.can.can_book, r.data); noNames('the reason', r.data);
    check('...and the money is free again', await money() === m0, [m0, await money()]);
    await fake('set', { refuse: false });
    r = await call('POST', `/shipping/parcels/${pk4.data.id}/cancel`, {}, 'WAREHOUSE'); check('cancelled and unpacked', await state(bad1) === 'CONFIRMED:0' && await stock() === held, [r.status, await state(bad1), await stock(), held]);
    r = await req(`token=${shop.tokens.SUPER_ADMIN}`, 'PUT', `/shipping/orders/${bad1.id}/address`, { name: 'Asha Rao', phone: '9849012345', line: '9 New Road, near the temple, Guntur', pincode: '522001' });
    check('its address can be changed again', r.status === 200 && /522001/.test(r.data.shippingAddress), r);
    const pk5 = await pack(bad1); r = await reaches(pk5.data.id, 'BOOKED'); check('packed again and booked', r.data.state === 'BOOKED', r.data);

    console.log('I. ON THE WAY, AND BACK');
    const say = async (pid: string, words: string) => { await fake('status', { awb: (await parcel(pid)).data.awb, words }); await fake('track'); };
    const id5 = pk5.data.id;
    await say(id5, 'In Transit'); r = await until(() => parcel(id5), x => x.data.status === 'IN_TRANSIT'); check('the courier has it', r.data.status === 'IN_TRANSIT' && !r.data.can.can_cancel, r.data);
    r = await call('POST', `/shipping/parcels/${id5}/cancel`, {}, 'WAREHOUSE'); check('too late to cancel, in words', r.status === 409 && /already/i.test(r.message ?? ''), r);
    const out = await state(bad1);
    const post = async (status: string) => { const { fromLogistics } = await import('../services/logistics/parcels'); return fromLogistics(C, id5, { status, at: new Date().toISOString() }); };
    await until(() => ours(id5), p => p.status === 'IN_TRANSIT'); await post('CANCELLED');
    check('a collected parcel the courier cancels is never put back as stock', await state(bad1) === out, [out, await state(bad1)]);

    console.log('J. PART OF AN ORDER, AND A MESSAGE TWICE');
    const part = await order('520001', 5); const s0 = await stock();
    const a = await pack(part, 2); await reaches(a.data.id, 'BOOKED'); const bb = await pack(part, 3); await reaches(bb.data.id, 'BOOKED');
    check('both parcels out: all 5 sent', await state(part) === 'DISPATCHED:5');
    await until(() => ours(bb.data.id), p => p.status === 'BOOKED');
    const { fromLogistics } = await import('../services/logistics/parcels');
    const at = new Date().toISOString(), msg = { status: 'CANCELLED', at, note: 'Unpacked before it was booked' };
    await Promise.all([1, 2, 3].map(() => fromLogistics(C, bb.data.id, msg).catch(e => e.message)));
    check('3 of 5 unpacked once, though it was said three times at once', await state(part) === 'PARTIALLY_DISPATCHED:2' && await stock() === `${Number(s0.split('/')[0]) - 2}/${Number(s0.split('/')[1]) - 2}`, [await state(part), s0, await stock()]);
    const led = await prisma.salesLedger.count({ where: { salesOrderId: part.id } }); check('only the parcel that went is on the books', led === 1, led);

    console.log('K. SWITCHING OFF, AND LOGISTICS AWAY');
    r = await con('PUT', '/modules', { modules: { logistics: false } }); check('refused while parcels are out, in words', r.status === 409 && /still with Logistics/.test(r.message ?? ''), r);
    const c2 = other.clientId, con2 = (m: string, p: string, d?: unknown) => req(`platform_admin_token=${consoleToken}`, m, `/admin/clients/${c2}${p}`, d);
    await fake('set', { deaf: true });
    r = await con2('PUT', '/modules', { modules: { logistics: true } }); check('Logistics does not answer: it stays off, and says what to do', r.status === 503 && /stays off/.test(r.message ?? ''), r);
    check('...off everywhere: the Console, and the shop', (await con2('GET', '/modules')).data.modules.includes('logistics') === false && (await req(`token=${other.tokens.SUPER_ADMIN}`, 'GET', '/logistics')).data.on === false);
    r = await call('GET', '/wallet'); check('the wallet while Logistics is away: a sentence', r.status === 503 && /not available right now/i.test(r.message ?? ''), r);
    r = await con('PUT', '/logistics/wallet', { on: false }); check('the Console while it is away: a sentence', r.status === 503 && !/http|fetch|json/i.test(r.message ?? ''), r);
    await fake('set', { deaf: false });
    r = await con2('PUT', '/modules', { modules: { logistics: true } }); check('a second client on', r.status === 200, r);
    r = await con2('PUT', '/modules', { modules: { logistics: false } }); check('...and off, both sides', r.status === 200 && JSON.stringify((await direct('GET', '/inventory/shops')).data.find((s: any) => s.client_id === c2)).includes('false') && (await req(`token=${other.tokens.SUPER_ADMIN}`, 'GET', '/logistics')).data.on === false, r);
  } finally { await fake('set', { deaf: false, down: false, refuse: false, it_rate: '49.56', sr_rate: '50.00' }); await shop.remove().catch(() => undefined); await other.remove().catch(() => undefined); }
}
main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.stack ?? e); }).finally(async () => {
  console.log(`\n${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0);
});

/**
 * The price of a parcel, worked out here by hand and compared with what Logistics says, what the wallet pays and what the
 * statement shows (11 Dec 2026: GST was added twice on one courier partner's rates). One partner's rate has GST in it, the
 * other's has not (until an invoice says otherwise), and our margin is Rs 10:
 *   with GST in it:     rate + 10 + 18% of 10
 *   without:           (rate + 10) + 18%
 * Real Logistics code (4026) with pretend couriers; local database only.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-shipping-gst.ts
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop } from './lib/throwaway-shop';
import { salesOrderService } from '../services/sales-order.service';
import { inventoryMutationService } from '../services/inventory-mutation.service';
import { collectPayment } from '../services/order-payments';
import { AuthService } from '../services/auth.service';

const API = 'http://localhost:4027/api/v1', LOG = 'http://localhost:4026', KEY = 'local-logistics-api-key-000000000000000000', MONEY = 'local-logistics-money-key-0000000000000000';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)?.slice(0, 900)}`); };
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 25_000) => { const t = Date.now(); let v = await f(); while (!ok(v) && Date.now() - t < ms) { await wait(250); v = await f(); } return v; };
const fake = (p: string, body?: unknown) => axios.post(`${LOG}/__fake/${p}`, body ?? {}).then(r => r.data);
const round = (x: number) => Math.round(x + 1e-9);                                   // half a paisa goes up
/** By hand, in paise. `inside`: the partner's rate has GST in it. */
const byHand = (rate: number, inside: boolean) => { const r = round(rate * 100); return inside ? r + 1000 + round(1000 * 0.18) : r + 1000 + round((r + 1000) * 0.18); };

async function main() {
  const shop = await makeThrowawayShop('GstA'), C = shop.clientId, S = Date.now().toString(36);
  const admin = await prisma.platformAdmin.findFirstOrThrow({ where: { status: 'ACTIVE' }, select: { id: true, sessionVersion: true } });
  const consoleToken = AuthService.generatePlatformAdminToken({ platformAdminId: admin.id, sessionVersion: admin.sessionVersion });
  const req = async (cookie: string, method: string, p: string, data?: unknown) => { const r = await axios.request({ method, url: `${API}${p}`, data, validateStatus: () => true, timeout: 140_000, headers: { Cookie: cookie, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } }); return { status: r.status, data: r.data?.data, message: r.data?.message }; };
  const call = (method: string, p: string, data?: unknown) => req(`token=${shop.tokens.SUPER_ADMIN}`, method, `/logistics${p}`, data);
  const direct = async (method: string, p: string, data?: unknown, key = KEY) => (await axios.request({ method, url: `${LOG}/api/v1${p}`, data, validateStatus: () => true, headers: { 'x-api-key': key } }));
  const staff = (method: string, p: string, data?: unknown) => direct(method, `/staff/money${p}`, data, MONEY);
  try {
    const { productId } = await prisma.productVariant.findUniqueOrThrow({ where: { id: shop.variantId }, select: { productId: true } });
    await prisma.product.update({ where: { id: productId }, data: { hsnCode: '5007' } });
    await inventoryMutationService.applyMovement({ clientId: C, variantId: shop.variantId, locationId: shop.locationId, movementType: 'IN', reason: 'PURCHASE_RECEIPT', quantityDelta: 100, unitCost: 400 } as any);
    await prisma.stockLocation.update({ where: { id: shop.locationId }, data: { address: '12 MG Road, Hyderabad 500001', phone: '9876500000' } });
    await req(`platform_admin_token=${consoleToken}`, 'PUT', `/admin/clients/${C}/modules`, { modules: { logistics: true } });
    await direct('PUT', `/inventory/shops/${C}/pickups/${shop.locationId}`, { name: 'Main', postcode: '500001', shiprocket_location: 'Primary', ithink_warehouse_id: 94 });
    await req(`platform_admin_token=${consoleToken}`, 'PUT', `/admin/clients/${C}/logistics/wallet`, { on: true });
    const r0 = await call('POST', '/wallet/recharges', { amount: 5000 }); await call('POST', `/wallet/recharges/${r0.data.id}/verify`, await fake(`pay/${r0.data.checkout.order_id}`));
    const balance = async () => (await call('GET', '/wallet')).data.balance as number;
    let n = 0;
    const send = async (paid = true) => {
      const o: any = await salesOrderService.createFullOrder(C, shop.locationId, { customer: { id: shop.customerId, shippingAddress: '4 Temple Street, Vijayawada 520001' }, channel: 'ONLINE', sourceSystem: 'SCALEEZY_SHOP', externalOrderId: `GST-${S}-${++n}`, items: [{ variantId: shop.variantId, quantity: 1 }] }, 'ONLINE');
      await salesOrderService.confirmOrder(C, o.id);
      if (paid) await collectPayment(C, null, o.id, { method: 'UPI', amount: Number((await prisma.salesOrder.findUniqueOrThrow({ where: { id: o.id } })).total), key: `GST:${o.id}` } as any);
      const p = await call('POST', '/parcels', { salesOrderId: o.id, items: [{ salesOrderItemId: o.items[0].id, quantity: 1 }], box: 'Medium', weightKg: 0.7 }); if (p.status >= 300) throw new Error(p.message);
      return p.data.id as string;
    };
    const prices = async (id: string) => (await until(() => call('GET', `/shipping/parcels/${id}/prices`), r => !/still being sent/.test(r.message ?? ''))).data.options as any[];
    const parcel = async (id: string) => (await call('GET', `/shipping/parcels/${id}`)).data;
    const book = async (id: string, o: any) => { await call('POST', `/shipping/parcels/${id}/book`, { priceId: o.priceId }); return until(() => parcel(id), p => p.state === 'BOOKED'); };
    const raw = async (id: string) => (await direct('GET', `/inventory/shops/${C}/parcels/${id}/prices`)).data.options as any[];
    const named = (list: any[], name: string) => list.find(o => o.courier === name);

    console.log('1. THE REAL EXAMPLE: A RATE OF 148.73 WITH GST IN IT');
    await fake('set', { it_rate: '148.73', sr_rate: '400.00' }); const a = await send(); let o = await prices(a);
    check('Rs 148.73 + 10 + 1.80 = Rs 160.53 (it was Rs 187.30, GST twice)', byHand(148.73, true) === 16053 && named(o, 'Delhivery Surface')?.price === 16053, o);
    check('if it comes back: Rs 148.73, GST not added again', named(o, 'Delhivery Surface')?.returnPrice === 14873, o);
    const b0 = await balance(), pa = await book(a, named(o, 'Delhivery Surface')); check('the wallet pays exactly that', b0 - await balance() === 16053 && pa.price === 16053, [b0 - await balance(), pa.price]);
    const line = (await call('GET', '/wallet/entries')).data.entries.find((e: any) => e.order?.id === pa.order.id && e.amount < 0); check('the statement says exactly that', line?.amount === -16053, line);
    await call('POST', `/shipping/parcels/${a}/cancel`, {}); check('cancelled: exactly that comes back', await balance() === b0, [b0, await balance()]);

    console.log('2. THE OTHER PARTNER: GST STILL ADDED');
    await fake('set', { it_rate: '400.00', sr_rate: '50.00' }); const s = await send(); o = await prices(s);
    check('(50 + 10) + 18% = Rs 70.80, as before', byHand(50, false) === 7080 && named(o, 'Blue Dart')?.price === 7080, o); const b1 = await balance(); await book(s, named(o, 'Blue Dart')); check('...and the wallet pays that', b1 - await balance() === 7080, b1 - await balance());

    console.log('3. MANY RATES, EVERY PAISA');
    const off: any[] = []; const id = await send();
    for (const [it, sr] of [['42.00', '50.00'], ['0.01', '0.03'], ['99.99', '33.33'], ['148.73', '247.22'], ['313.22', '234.22'], ['61.05', '61.05'], ['1234.56', '987.65']]) {
      await fake('set', { it_rate: it, sr_rate: sr }); const list = await prices(id); const want: Record<string, number[]> = {};
      const add = (name: string, v: number) => (want[name] ??= []).push(v);
      for (const [name, more] of [['Delhivery Surface', 0], ['Xpressbees Surface', 6.5], ['Ekart Surface', 11], ['Blue Dart Air', 58]] as [string, number][]) add(name, byHand(Number((Number(it) + more).toFixed(2)), true));
      for (const [name, more] of [['Blue Dart', 0], ['DTDC Surface', 9], ['Delhivery Surface', 4], ['Delhivery Air', 31]] as [string, number][]) add(name, byHand(Number((Number(sr) + more).toFixed(2)), false));
      for (const [name, all] of Object.entries(want)) { const got = named(list, name)?.price, least = Math.min(...all); if (got !== least) off.push({ it, sr, name, got, should: least, either: all }); }
      if (list.some((x, i) => i && x.price < list[i - 1].price)) off.push({ it, sr, order: list.map(x => [x.courier, x.price]) });
    }
    check('each courier at the LOWEST price the shop could pay, to the paisa, cheapest first', !off.length, off);

    console.log('4. THE SAME COURIER AT BOTH PARTNERS');
    // Rate 62 with GST in it costs the shop 73.80; rate 58 without costs 80.24. The lower RATE is the dearer PRICE.
    await fake('set', { it_rate: '62.00', sr_rate: '54.00' }); o = await prices(id); const inLogistics = (await raw(id));
    check('Delhivery Surface at Rs 73.80, not Rs 80.24', byHand(62, true) === 7380 && byHand(58, false) === 8024 && named(o, 'Delhivery Surface')?.price === 7380, inLogistics.map(x => [x.courier_name, x.price_paise]));
    check('Logistics\' own order is by what the shop pays', inLogistics.every((x, i) => !i || x.price_paise >= inLogistics[i - 1].price_paise) && inLogistics[0].cheapest, inLogistics.map(x => [x.courier_name, x.price_paise, x.cheapest]));

    // Exactly the same name at both: iThink asks 62 + 11 = 73 with GST in it (84.80 to the shop), Shiprocket 54 + 12 = 66 without (89.68).
    await fake('set', { twin: 12 }); const both = (await raw(id)).filter(x => /^ekart surface$/i.test(x.courier_name)); check('one name at both partners: once, at Rs 84.80 and not Rs 89.68', byHand(73, true) === 8480 && byHand(66, false) === 8968 && both.length === 1 && both[0].price_paise === 8480, both);
    await fake('set', { twin: 4 }); const turned = (await raw(id)).filter(x => /^ekart surface$/i.test(x.courier_name)); check('...and the one of the other partner when that is lower (58 without GST: Rs 80.24)', byHand(58, false) === 8024 && turned.length === 1 && turned[0].price_paise === 8024, turned);
    const tb = await balance(), chosen = (await prices(id)).find(x => /^ekart surface$/i.test(x.courier)), tp = await book(id, chosen); check('...booked: that one, at that price', tp.courier === 'Ekart Surface' && tb - await balance() === 8024, [tp.courier, tb - await balance()]); await fake('set', { twin: 500 });

    console.log('5. COMES BACK, AND MORE WEIGHT');
    await fake('set', { it_rate: '100.00', sr_rate: '400.00' }); const back = await send(); o = await prices(back); const bb = await balance(), pb = await book(back, named(o, 'Delhivery Surface'));
    const w = await staff('POST', `/parcel/${back}/weight-charge`, { cost_paise: 2360, packed_kg: '0.7', charged_kg: '2', proof_url: 'https://proof.test/1.jpg', by: 'Asha' }); check('extra weight billed at Rs 23.60 with GST in it: the shop pays Rs 23.60', w.status === 201 && w.data.amount_paise === 2360, w.data);
    for (const words of ['In Transit', 'RTO Initiated', 'RTO Delivered']) { await fake('status', { awb: pb.awb, words }); await fake('track'); } await until(() => parcel(back), p => p.status === 'RTO_DELIVERED');
    const paid = bb - await balance(); check('sent 111.80 + weight 23.60 + return 100.00 = Rs 235.40 in all', paid === 11180 + 2360 + 10000, paid);
  } finally { await fake('set', { it_rate: '49.56', sr_rate: '50.00', refuse: false, deaf: false, twin: 500 }); await shop.remove().catch(() => undefined); }
}
main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.stack ?? e); }).finally(async () => { console.log(`\n${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

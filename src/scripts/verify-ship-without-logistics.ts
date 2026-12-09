/**
 * Shipping without ScaleEzy Logistics (owner 9 Dec), the parts verify-couriers does not cover, on the LOCAL copy:
 *   - "Customer collects": no tracking number asked, delivered at once, the fixed name CRM ignores ("Collected at the shop")
 *   - a parcel ScaleEzy Logistics carries can't be typed over or marked delivered by hand; bulk Mark delivered skips it
 *   - where ONE order goes: saved address or a new one (gift), the customer's own address untouched, locked once sent
 *   DATABASE_URL=<local> DIRECT_URL=<local> TEST_API_URL=http://localhost:4027/api/v1 ROLE_TOKENS=<tokens> IDS=<ids> npx tsx src/scripts/verify-ship-without-logistics.ts
 */
import fs from 'node:fs';
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { parcels, orderAddress, PICKUP_NAME } from '../services/shipping';
import { salesOrderService } from '../services/sales-order.service';

if (!/localhost:55433/.test(process.env.DATABASE_URL || '')) { console.error('refusing: LOCAL database only'); process.exit(1); }
const API = process.env.TEST_API_URL || 'http://localhost:4027/api/v1';
const tokens = JSON.parse(fs.readFileSync(process.env.ROLE_TOKENS!, 'utf8'));
const ids = JSON.parse(fs.readFileSync(process.env.IDS!, 'utf8'));
const C = ids.clientId;
let fails = 0, passes = 0;
const check = (what: string, good: boolean, got?: unknown) => { if (good) passes++; else fails++; console.log(`${good ? 'PASS' : 'FAIL'}  ${what}${good ? '' : `  (got ${JSON.stringify(got)?.slice(0, 260)})`}`); };
const owner = axios.create({ baseURL: API, headers: { Cookie: `token=${tokens.SUPER_ADMIN}`, Origin: 'http://localhost:5183' }, validateStatus: () => true });

let n = 0;
async function freshOrder(qty = 2) {
  // An online order like verify-couriers makes, confirmed, from a variant with stock at the store.
  const v = await prisma.productVariant.findFirst({ where: { clientId: C, product: { soldBy: 'PIECE', status: 'ACTIVE' }, stocks: { some: { locationId: ids.locationId, quantity: { gte: 5 } } } }, select: { id: true } });
  if (!v) throw new Error('no stocked variant in the local shop');
  const o: any = await salesOrderService.createFullOrder(C, ids.locationId, {
    customer: { id: ids.customerId, shippingAddress: '12-3 Gandhi Road, Vijayawada 520001' },
    channel: 'ONLINE', sourceSystem: 'SCALEEZY_SHOP', externalOrderId: `VSWL-${Date.now()}-${n++}`,
    items: [{ variantId: v.id, quantity: qty }]
  } as any, 'ONLINE');
  await salesOrderService.confirmOrder(C, o.id);
  return { id: o.id as string, itemId: o.items[0].id as string };
}

async function main() {
  // ---- Customer collects
  const a = await freshOrder();
  let r = await owner.post('/dispatches', { salesOrderId: a.id, items: [{ salesOrderItemId: a.itemId, quantity: 2 }], courier: { method: 'PICKUP' } });
  check('Customer collects: the parcel is made', r.status === 201, r.data);
  const pk = await prisma.dispatch.findFirst({ where: { salesOrderId: a.id }, select: { courierName: true, status: true, deliveredAt: true, trackingNumber: true } });
  check(`it is named "${PICKUP_NAME}" (the name CRM ignores), no tracking number`, pk?.courierName === 'Collected at the shop' && !pk?.trackingNumber, pk);
  check('handed over, so delivered at once', pk?.status === 'DELIVERED' && !!pk?.deliveredAt, pk);
  const view = (await owner.get(`/sales-orders/${a.id}`)).data;
  const p0 = (view?.data ?? view)?.parcels?.[0];
  check('the order page sees a pickup that needs no number', p0?.pickup === true && p0?.needsNumber === false, p0);

  // ---- a parcel ScaleEzy Logistics carries: never typed over here
  const b = await freshOrder(1);
  r = await owner.post('/dispatches', { salesOrderId: b.id, items: [{ salesOrderItemId: b.itemId, quantity: 1 }], courier: null });
  const d = await prisma.dispatch.findFirst({ where: { salesOrderId: b.id }, select: { id: true } });
  await prisma.logisticsParcel.create({ data: { clientId: C, dispatchId: d!.id, salesOrderId: b.id, status: 'BOOKED', boxName: 'Small', weightGrams: 500, locationId: ids.locationId, lengthCm: 30, breadthCm: 25, heightCm: 5, payload: {} } as any });
  let refused: any = null;
  try { await parcels.setDelivered(C, d!.id, true); } catch (e: any) { refused = e; }
  check('a Logistics parcel can\'t be marked delivered by hand', refused?.statusCode === 409 && /Logistics carries this parcel/.test(refused?.message), refused?.message);
  refused = null;
  try { await parcels.setParcel(C, d!.id, { trackingNumber: 'X123' }); } catch (e: any) { refused = e; }
  check('...nor given a tracking number by hand', refused?.statusCode === 409, refused?.message);
  const many = await parcels.deliverMany(C, [b.id]);
  check('bulk Mark delivered skips it, saying Logistics updates it', many.parcels === 0 && many.skipped.some((s: any) => /Logistics/.test(s.why)), many);
  await prisma.logisticsParcel.deleteMany({ where: { dispatchId: d!.id } });

  // ---- where one order goes
  const c = await freshOrder(1);
  const custBefore = await prisma.customer.findUnique({ where: { id: ids.customerId }, select: { shippingAddress: true } });
  const saved = await prisma.customerAddress.create({ data: { clientId: C, customerId: ids.customerId, label: 'VerifyShip', name: 'Meena R', phone: '9848022338', line: '4-12 Gandhi Road, Guntur', pincode: '522002' } });
  let got = await orderAddress.forOrder(C, c.id);
  check('the order lists the customer\'s saved addresses, not locked', got.saved.some((x: any) => x.id === saved.id) && got.locked === false, got);
  r = await owner.put(`/shipping/orders/${c.id}/address`, { addressId: saved.id });
  check('deliver to a saved address: copied onto the order', r.status === 200 && /Meena R · 9848022338\n4-12 Gandhi Road, Guntur\n522002/.test(r.data?.data?.shippingAddress ?? ''), r.data);
  r = await owner.put(`/shipping/orders/${c.id}/address`, { name: 'Lakshmi', phone: '9000012345', line: '22 Temple Street, Tirupati', pincode: '517501', save: false });
  check('a gift: another name and phone, for this order only', r.status === 200 && /^Lakshmi · (\+91)?9000012345/.test(r.data?.data?.shippingAddress ?? ''), r.data);
  const custAfter = await prisma.customer.findUnique({ where: { id: ids.customerId }, select: { shippingAddress: true } });
  check('the customer\'s own address is untouched', custAfter?.shippingAddress === custBefore?.shippingAddress, { before: custBefore, after: custAfter });
  r = await owner.put(`/shipping/orders/${c.id}/address`, { name: 'X', phone: '1', line: 'short', pincode: '12' });
  check('a bad address is refused in words', r.status === 400 && /look right|Who is|full address|PIN/.test(r.data?.message ?? ''), r.data);
  r = await owner.put(`/shipping/orders/${c.id}/address`, { name: 'Lakshmi', phone: '9000012345', line: '22 Temple Street, Tirupati', pincode: '51750' });
  check('a 5-digit PIN code is refused', r.status === 400 && /PIN code/.test(r.data?.message ?? ''), r.data);
  await owner.post('/dispatches', { salesOrderId: c.id, items: [{ salesOrderItemId: c.itemId, quantity: 1 }], courier: { method: 'PICKUP' } });
  got = await orderAddress.forOrder(C, c.id);
  r = await owner.put(`/shipping/orders/${c.id}/address`, { addressId: saved.id });
  check('once it has left the shop the address is locked', got.locked === true && r.status === 409 && /left the shop/.test(r.data?.message ?? ''), r.data);
  await prisma.customerAddress.delete({ where: { id: saved.id } });

  // ---- the address slip goes to whoever receives it: a gift's receiver, else the buyer
  const courier = await prisma.shopCourier.findFirst({ where: { clientId: C, active: true, needsNumber: true }, select: { id: true } });
  const g = await freshOrder(1);
  await owner.put(`/shipping/orders/${g.id}/address`, { name: 'Lakshmi', phone: '9000012345', line: '22 Temple Street, Tirupati', pincode: '517501' });
  await owner.post('/dispatches', { salesOrderId: g.id, items: [{ salesOrderItemId: g.itemId, quantity: 1 }], courier: { courierId: courier!.id, trackingNumber: `G${Date.now().toString().slice(-8)}` } });
  const gd = await prisma.dispatch.findFirst({ where: { salesOrderId: g.id }, select: { id: true } });
  const gl: any = await parcels.label(C, gd!.id);
  check("a gift's slip is addressed to the receiver (name and phone)", gl?.to?.name === 'Lakshmi' && /9000012345/.test(gl?.to?.phone ?? '') && /Temple Street/.test(gl?.to?.address ?? '') && !/Lakshmi/.test(gl?.to?.address ?? ''), gl?.to);
  const nOrder = await freshOrder(1);
  await owner.post('/dispatches', { salesOrderId: nOrder.id, items: [{ salesOrderItemId: nOrder.itemId, quantity: 1 }], courier: { courierId: courier!.id, trackingNumber: `N${Date.now().toString().slice(-8)}` } });
  const nd = await prisma.dispatch.findFirst({ where: { salesOrderId: nOrder.id }, select: { id: true } });
  const nl: any = await parcels.label(C, nd!.id);
  const buyer = await prisma.customer.findUnique({ where: { id: ids.customerId }, select: { name: true } });
  check('an ordinary slip is addressed to the buyer', nl?.to?.name === buyer?.name && /Gandhi Road/.test(nl?.to?.address ?? ''), nl?.to);

  console.log(fails ? `\n${passes} passed | ${fails} FAILED` : `\nALL ${passes} PASSED`);
}
main().catch(e => { console.error('ERROR', e); fails++; }).finally(() => prisma.$disconnect().then(() => process.exit(fails ? 1 : 0)));

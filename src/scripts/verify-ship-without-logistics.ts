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
import * as logistics from '../services/logistics/parcels';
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
  const courier = (await prisma.shopCourier.findFirst({ where: { clientId: C, active: true, needsNumber: true }, select: { id: true } })) ?? (await prisma.shopCourier.create({ data: { clientId: C, name: 'DTDC', key: 'dtdc', active: true, needsNumber: true } as any, select: { id: true } }));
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

  // ---- With ScaleEzy Logistics ON (9 Dec): only a collect is handed over by hand; a gift goes to Logistics
  //      with the receiver's name and phone. Switched on just for this part and off again whatever happens.
  const wasOn = await logistics.isOn(C);
  const packed: string[] = [];
  const store = await prisma.stockLocation.findUnique({ where: { id: ids.locationId }, select: { address: true, phone: true } });
  try {
    if (!wasOn) await prisma.moduleSubscription.create({ data: { clientId: C, module: 'logistics', enabledBy: 'verify-ship-without-logistics' } });
    // Packing needs the store's own address and phone (the courier picks up there); give the test store one if it has none.
    if (!store?.address?.trim() || !store?.phone?.trim()) {
      await prisma.stockLocation.update({ where: { id: ids.locationId }, data: { address: store?.address?.trim() || '1 Test Road, Vijayawada 520001', phone: store?.phone?.trim() || '+919848011111' } });
    }
    const q = await freshOrder(1);
    const dtdc = await prisma.shopCourier.findFirst({ where: { clientId: C, active: true, needsNumber: true }, select: { id: true } });
    const byHand = await owner.post('/dispatches', { salesOrderId: q.id, items: [{ salesOrderItemId: q.itemId, quantity: 1 }], courier: { courierId: dtdc!.id, trackingNumber: `L${Date.now().toString().slice(-8)}` } });
    check('Logistics on: sending by courier by hand is still refused', byHand.status === 409 && /Pick and pack/.test(byHand.data?.message ?? ''), byHand.data);
    const collect = await owner.post('/dispatches', { salesOrderId: q.id, items: [{ salesOrderItemId: q.itemId, quantity: 1 }], courier: { method: 'PICKUP' } });
    const cd = await prisma.dispatch.findFirst({ where: { salesOrderId: q.id }, select: { id: true, status: true, courierName: true } });
    const forLogistics = cd ? await prisma.logisticsParcel.count({ where: { dispatchId: cd.id } }) : -1;
    check('Logistics on: the customer collecting at the shop is allowed, delivered at once, nothing for Logistics', collect.status === 201 && cd?.status === 'DELIVERED' && cd?.courierName === PICKUP_NAME && forLogistics === 0, { status: collect.status, cd, forLogistics });

    const gift = await freshOrder(1);
    await owner.put(`/shipping/orders/${gift.id}/address`, { name: 'Lakshmi', phone: '9000012345', line: '22 Temple Street, Tirupati', pincode: '517501' });
    const lp: any = await logistics.pack(C, { id: null, name: 'Verify' }, { salesOrderId: gift.id, weightKg: 0.6, lengthCm: 30, breadthCm: 25, heightCm: 5, items: [{ salesOrderItemId: gift.itemId, quantity: 1 }] });
    const row = await prisma.logisticsParcel.findFirst({ where: { salesOrderId: gift.id }, select: { id: true, payload: true } });
    if (row) packed.push(row.id);
    const cust: any = (row?.payload as any)?.customer;
    check('Logistics on: a gift goes to Logistics with the receiver\'s name, phone and address', cust?.name === 'Lakshmi' && /9000012345/.test(cust?.phone ?? '') && /Temple Street/.test(cust?.address?.text ?? '') && !/Lakshmi/.test(cust?.address?.text ?? '') && cust?.address?.pincode === '517501', { lp: !!lp, cust });

    const plain = await freshOrder(1);
    await logistics.pack(C, { id: null, name: 'Verify' }, { salesOrderId: plain.id, weightKg: 0.6, lengthCm: 30, breadthCm: 25, heightCm: 5, items: [{ salesOrderItemId: plain.itemId, quantity: 1 }] });
    const row2 = await prisma.logisticsParcel.findFirst({ where: { salesOrderId: plain.id }, select: { id: true, payload: true } });
    if (row2) packed.push(row2.id);
    const buyer2 = await prisma.customer.findUnique({ where: { id: ids.customerId }, select: { name: true } });
    const c2: any = (row2?.payload as any)?.customer;
    check('Logistics on: an ordinary order goes to Logistics with the buyer\'s name and address', c2?.name === buyer2?.name && /Gandhi Road/.test(c2?.address?.text ?? ''), c2);
  } finally {
    // the packed stand-ins leave Logistics' list (their dispatches stay as ordinary sent parcels), then switch off
    if (packed.length) {
      await prisma.moduleEvent.deleteMany({ where: { clientId: C, module: 'logistics', rowId: { in: packed } } });
      await prisma.logisticsParcel.deleteMany({ where: { id: { in: packed } } });
    }
    if (!wasOn) await prisma.moduleSubscription.deleteMany({ where: { clientId: C, module: 'logistics' } });
    await prisma.stockLocation.update({ where: { id: ids.locationId }, data: { address: store?.address ?? null, phone: store?.phone ?? null } });
  }

  console.log(fails ? `\n${passes} passed | ${fails} FAILED` : `\nALL ${passes} PASSED`);
}
main().catch(e => { console.error('ERROR', e); fails++; }).finally(() => prisma.$disconnect().then(() => process.exit(fails ? 1 : 0)));

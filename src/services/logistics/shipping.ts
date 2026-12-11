import { prisma } from '../../lib/prisma';
import { badRequest, conflict, notFound } from '../../utils/httpError';
import { toMinor } from '../pricing';
import { receiverOf } from '../shipping/receiver';
import { call, configured, hasScreens, pdf, seg, shopPath } from './api';
import { boxes, codMinorFor, fixFirst, isOn, PINCODE } from './parcels';

/**
 * What a shop sees and does about shipping (PLAN-logistics.md 14): its wallet, the price before a box is closed, and its
 * parcels after. Logistics holds all of it; this asks for the signed-in shop only, and adds what only we know (the
 * customer and the order behind a parcel). Amounts here are whole paise.
 */
type By = { id: string | null; name: string | null };
const nameOf = (by: By) => (by.name || 'The shop').slice(0, 200);

/** The screens are offered: the shop is on Logistics, and the Logistics server has them. */
export async function screensOn(clientId: string) {
  return configured() && (await isOn(clientId)) && (await hasScreens(clientId));
}
async function must(clientId: string) {
  if (!(await isOn(clientId))) throw conflict('Logistics is not switched on for this shop.');
}

/* ── the wallet ──────────────────────────────────────────────────────────────────────────────── */

export async function wallet(clientId: string) {
  await must(clientId);
  const w = await call('GET', `${shopPath(clientId)}/wallet`);
  return {
    inUse: !!w.in_use, balance: w.balance_paise, held: w.held_paise, canSpend: w.can_spend_paise, extraLimit: w.extra_limit_paise,
    low: !!w.low, lowLine: w.low_line_paise, minRecharge: w.min_recharge_paise, online: !!w.recharge_enabled, testMode: w.recharge_mode === 'test',
    // Where "I paid by bank" is paid to, as ScaleEzy words it (LOGISTICS_PAY_TO). Not set: the shop is told to ask.
    payTo: process.env.LOGISTICS_PAY_TO?.trim().slice(0, 300) || null
  };
}

/** Every line in and out, newest first. A parcel's line names its order, so a person knows which one it was. */
export async function entries(clientId: string, before?: unknown) {
  await must(clientId);
  const n = Number(before);
  const r = await call('GET', `${shopPath(clientId)}/wallet/entries?limit=50${Number.isInteger(n) && n > 0 ? `&before=${n}` : ''}`);
  const ids = [...new Set((r.entries as any[]).filter(e => e.ref_kind === 'parcel' && e.ref_id).map(e => String(e.ref_id)))];
  const ours = await ordersOf(clientId, ids);
  return {
    next: r.next_before ?? null,
    entries: (r.entries as any[]).map(e => ({
      id: e.id, kind: e.kind, text: e.text, amount: e.amount_paise, held: e.held_paise, balance: e.balance_after, at: e.created_at,
      reason: e.reason ?? null, utr: e.utr ?? null, order: ours.get(String(e.ref_id)) ?? null
    }))
  };
}

const ageOf = (at: string) => Date.now() - new Date(/Z|[+-]\d\d:?\d\d$/.test(at) ? at : `${at}Z`).getTime();
/** Payments still on their way into the wallet: online ones not settled, and bank ones ScaleEzy has not seen yet. */
export async function payments(clientId: string) {
  await must(clientId);
  const [online, bank] = await Promise.all([
    call<any[]>('GET', `${shopPath(clientId)}/wallet/recharges`),
    call<any[]>('GET', `${shopPath(clientId)}/wallet/bank-recharges`)
  ]);
  return {
    // One never paid is asked about for two days, then it is only clutter. A payment that failed stays CREATED, with why.
    online: online.filter(r => r.status !== 'CREATED' || ageOf(r.created_at) < 2 * 86_400_000).slice(0, 20).map(r => ({ id: r.id, amount: Math.round(Number(r.amount) * 100), status: r.status, at: r.created_at, message: ['FAILED', 'CREATED'].includes(r.status) ? r.message ?? null : null })),
    bank: bank.filter(r => r.method !== 'ONLINE').slice(0, 20).map(r => ({ id: r.id, amount: r.amount_paise, utr: r.utr, method: r.method, state: r.state, at: r.created_at, by: r.requested_by, note: r.state === 'REJECTED' ? r.note ?? null : null }))
  };
}

const rupeesIn = (v: unknown) => {
  const paise = Math.round(Number(v) * 100);
  if (!Number.isFinite(paise) || paise <= 0 || paise > 500_000_00) throw badRequest('Type an amount up to ₹5,00,000.');
  return paise;
};

/** Pay online: what Razorpay's window is opened with. Nothing is in the wallet until Logistics has checked the payment. */
export async function startRecharge(clientId: string, body: any, by: By) {
  await must(clientId);
  const paise = rupeesIn(body?.amount);
  const r = await call('POST', `${shopPath(clientId)}/wallet/recharges`, { body: { amount: (paise / 100).toFixed(2), by: nameOf(by) } });
  const c = r.checkout;
  return { id: r.recharge.id, checkout: { key: c.key_id, order_id: c.order_id, amount: c.amount, currency: c.currency, name: c.name, description: c.description, mode: c.mode } };
}
const rechargeView = (r: any) => ({ id: r.id, status: r.status, amount: Math.round(Number(r.amount) * 100), credited: r.credited == null ? null : Math.round(Number(r.credited) * 100), message: r.message ?? null });
const whole = (v: unknown) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw notFound('That payment was not found.'); return n; };
export async function verifyRecharge(clientId: string, id: unknown, body: any) {
  await must(clientId);
  const pick = (k: string) => String(body?.[k] ?? '');
  return rechargeView(await call('POST', `${shopPath(clientId)}/wallet/recharges/${whole(id)}/verify`, {
    body: { razorpay_order_id: pick('razorpay_order_id'), razorpay_payment_id: pick('razorpay_payment_id'), razorpay_signature: pick('razorpay_signature') }
  }));
}
export async function checkRecharge(clientId: string, id: unknown) {
  await must(clientId);
  return rechargeView(await call('POST', `${shopPath(clientId)}/wallet/recharges/${whole(id)}/sync`, { body: {} }));
}
/** "I paid by bank": waits until ScaleEzy sees it. The same payment number counts once, whoever types it. */
export async function bankPayment(clientId: string, body: any, by: By) {
  await must(clientId);
  const utr = String(body?.utr ?? '').trim();
  if (utr.length < 6 || utr.length > 60) throw badRequest('Type the payment number (UTR) from your bank or UPI app.');
  const r = await call('POST', `${shopPath(clientId)}/wallet/bank-recharges`, { body: { amount_paise: rupeesIn(body?.amount), utr, method: body?.method === 'BANK' ? 'BANK' : 'UPI', by: nameOf(by) } });
  return { id: r.id, amount: r.amount_paise, utr: r.utr, state: r.state, at: r.created_at };
}

export async function weightCharges(clientId: string) {
  await must(clientId);
  const rows = await call<any[]>('GET', `${shopPath(clientId)}/wallet/weight-charges`);
  const ours = await ordersOf(clientId, rows.filter(r => r.ref_kind === 'parcel').map(r => String(r.ref_id)));
  return rows.map(r => ({
    id: r.id, amount: r.amount_paise, packedKg: r.packed_kg ?? null, chargedKg: r.charged_kg ?? null, proofUrl: /^https:\/\//.test(r.proof_url ?? '') ? r.proof_url : null,
    state: r.state, until: r.dispute_until, note: r.dispute_note ?? null, at: r.created_at, canDispute: r.state === 'CHARGED' && new Date(r.dispute_until).getTime() > Date.now(), order: ours.get(String(r.ref_id)) ?? null
  }));
}
export async function disputeWeight(clientId: string, id: unknown, body: any, by: By) {
  await must(clientId);
  const note = String(body?.note ?? '').trim().slice(0, 400);
  if (note.length < 3) throw badRequest('Say in a few words why the weight is wrong.');
  await call('POST', `${shopPath(clientId)}/wallet/weight-charges/${whole(id)}/dispute`, { body: { note: `${note} (${nameOf(by).slice(0, 90)})` } });
  return { sent: true };
}
export async function cod(clientId: string) {
  await must(clientId);
  const r = await call('GET', `${shopPath(clientId)}/cod`);
  const ours = await ordersOf(clientId, (r.waiting ?? []).map((w: any) => String(w.parcel_id)));
  return {
    expected: r.expected_paise, toPay: r.to_pay_paise, paidOut: r.paid_out_paise,
    waiting: (r.waiting ?? []).map((w: any) => ({ parcelId: w.parcel_id, amount: w.amount_paise, deliveredAt: w.delivered_at ?? null, late: !!w.late, order: ours.get(String(w.parcel_id)) ?? null }))
  };
}

/* ── the price, before the box is closed ─────────────────────────────────────────────────────── */

/** What sending this box costs. Free to ask. `priceId` goes with the pack, so this is the price charged. */
export async function price(clientId: string, body: any) {
  await must(clientId);
  const kg = Number(body?.weightKg);
  if (!Number.isFinite(kg) || kg <= 0 || kg > 100) throw badRequest('Weigh the parcel and enter its weight in kg.');
  const box = (await boxes(clientId)).find(b => b.name.toLowerCase() === String(body?.box ?? '').trim().toLowerCase());
  if (!box) throw badRequest('Choose one of your box sizes.');
  const order = await prisma.salesOrder.findFirst({
    where: { id: String(body?.salesOrderId ?? ''), clientId, deletedAt: null },
    select: {
      id: true, locationId: true, total: true, roundOff: true, writtenOff: true, sourceSystem: true, payOnDelivery: true, shippingAddress: true, customerName: true, customerPhone: true,
      customer: { select: { name: true, phone: true } }, payments: { select: { kind: true, amount: true } },
      dispatches: { where: { status: { not: 'CANCELLED' } }, select: { id: true }, take: 1 }
    }
  });
  if (!order) throw notFound('That order was not found.');
  const fix = await fixFirst(clientId, order.id, Array.isArray(body?.itemIds) ? body.itemIds.map(String) : undefined);
  if (fix.length) throw Object.assign(badRequest(fix[0].say), { details: { code: 'FIX_FIRST', fix } });
  const pin = PINCODE.exec(receiverOf(order).address!)![0];
  const r = await call('POST', `${shopPath(clientId)}/shipping-price`, {
    body: {
      location_id: order.locationId, delivery_postcode: pin, weight: kg, length: box.lengthCm, breadth: box.breadthCm, height: box.heightCm,
      cod: codMinorFor(order, !order.dispatches.length) > 0, declared_value: toMinor(order.total) / 100
    }
  });
  return {
    priceId: r.price_id, price: r.price_paise, returnPrice: r.return_price_paise, courier: r.courier_name, days: r.estimated_delivery_days ?? null,
    walletInUse: !!r.wallet_in_use, enough: !!r.enough, shortBy: r.short_by_paise
  };
}

/* ── parcels ─────────────────────────────────────────────────────────────────────────────────── */

export const TABS = ['to_fix', 'being_booked', 'to_hand_over', 'on_the_way', 'failed_attempts', 'returning', 'delivered'] as const;
type OurOrder = { id: string; number: string | null; customer: string | null; place: string | null; dispatchId: string };

/** The order and customer behind each parcel: ours, never asked of Logistics. */
async function ordersOf(clientId: string, parcelIds: string[]): Promise<Map<string, OurOrder>> {
  if (!parcelIds.length) return new Map();
  const rows = await prisma.logisticsParcel.findMany({ where: { clientId, id: { in: parcelIds } }, select: { id: true, salesOrderId: true, dispatchId: true, payload: true } });
  return new Map(rows.map(r => {
    const p = r.payload as any;
    return [r.id, { id: r.salesOrderId, number: p?.order_number ?? null, customer: p?.customer?.name ?? null, place: p?.customer?.address?.pincode ?? null, dispatchId: r.dispatchId }];
  }));
}
/** Two couriers refusing for the same reason is one reason to read, not two. */
const once = (text: unknown) => (typeof text === 'string' && text ? text.replace(/^([^:]*: )?(.*)$/s, (_, head = '', rest) => head + [...new Set(String(rest).split('; '))].join('; ')) : null);
const view = (p: any, order: OurOrder | null) => ({
  id: p.parcel_id, orderNumber: p.order_number, dispatchNumber: p.dispatch_number, state: p.state, status: p.status ?? null, statusAt: p.status_at ?? null, message: once(p.message) ?? (p.status === 'FAILED_ATTEMPT' && !p.can?.can_retry_delivery ? 'Ring the customer and agree a day, then tell ScaleEzy. This courier takes the new day from ScaleEzy.' : null),
  courier: p.courier_name ?? null, awb: p.awb ?? null, trackingUrl: p.tracking_url ?? null, price: p.price_paise ?? null, returnPrice: p.return_price_paise ?? null,
  paid: !!p.paid, refunded: p.refunded_paise ?? 0, cod: p.cod_paise ?? 0, waitingSince: p.waiting_since ?? null, bookedAt: p.booked_at ?? null, packedAt: p.received_at ?? null,
  can: p.can, timeline: p.timeline ?? null, order
});

/** How many are on each tab. Nothing about money: that is the wallet's own route, with its own permission. */
export async function summary(clientId: string) {
  await must(clientId);
  return { tabs: (await call('GET', `${shopPath(clientId)}/shipping-summary`)).tabs };
}
export async function list(clientId: string, q: any) {
  await must(clientId);
  const tab = TABS.includes(q?.tab) ? q.tab : null;
  const find = typeof q?.q === 'string' ? q.q.trim().slice(0, 60) : '';
  const offset = Math.max(0, Math.trunc(Number(q?.offset) || 0));
  const r = await call('GET', `${shopPath(clientId)}/parcels?limit=50&offset=${offset}${tab ? `&tab=${tab}` : ''}${find ? `&q=${seg(find)}` : ''}`);
  const ours = await ordersOf(clientId, r.parcels.map((p: any) => p.parcel_id));
  return { total: r.total, parcels: r.parcels.map((p: any) => view(p, ours.get(p.parcel_id) ?? null)) };
}
const parcelPath = (clientId: string, id: string) => `${shopPath(clientId)}/parcels/${seg(id)}`;
async function ownParcel(clientId: string, id: unknown) {
  await must(clientId);
  const row = await prisma.logisticsParcel.findFirst({ where: { id: String(id ?? ''), clientId }, select: { id: true } });
  if (!row) throw notFound('That parcel was not found.');
  return row.id;
}
const shown = async (clientId: string, p: any) => view(p, (await ordersOf(clientId, [p.parcel_id])).get(p.parcel_id) ?? null);

export async function one(clientId: string, id: unknown) {
  const own = await ownParcel(clientId, id);
  const p = await call('GET', parcelPath(clientId, own)).catch(async (e) => {
    if ((e?.statusCode ?? e?.status) !== 404) throw e;
    // Packed a moment ago and Logistics has not been told yet: it is on its way there, not missing.
    const row = await prisma.logisticsParcel.findUniqueOrThrow({ where: { id: own }, select: { status: true, packedAt: true, payload: true } });
    const sent = row.payload as any;
    return { parcel_id: own, order_number: sent?.order_number ?? null, dispatch_number: sent?.dispatch_number ?? null, state: row.status === 'CANCELLED' ? 'CANCELLED' : 'READY', status: row.status, received_at: row.packedAt, can: {}, timeline: [] };
  });
  return shown(clientId, p);
}
/** Cancel before pickup. Logistics cancels with the courier, gives the price back and tells us; the unpack happens then. */
export async function cancel(clientId: string, id: unknown, by: By) {
  const own = await ownParcel(clientId, id);
  const done = await call('POST', `${parcelPath(clientId, own)}/cancel`, { body: { by: nameOf(by) } });
  // Its message to us may still be on its way: the order is put right now, and that message then changes nothing.
  if (done.state === 'CANCELLED' || done.status === 'CANCELLED') {
    const { fromLogistics } = await import('./parcels');
    await fromLogistics(clientId, own, { status: 'CANCELLED', at: done.status_at ?? undefined, note: 'Cancelled by the shop' }).catch(e => console.error(`[Logistics] unpack after cancel of ${own}: ${e?.message}`));
  }
  return shown(clientId, done);
}
export async function bookAgain(clientId: string, id: unknown) {
  const own = await ownParcel(clientId, id);
  return shown(clientId, await call('POST', `${parcelPath(clientId, own)}/book-again`, { body: {} }));
}
export async function acceptPrice(clientId: string, id: unknown) {
  const own = await ownParcel(clientId, id);
  return shown(clientId, await call('POST', `${parcelPath(clientId, own)}/accept-price`, { body: {} }));
}
export async function askPickup(clientId: string, id: unknown) {
  const own = await ownParcel(clientId, id);
  const r = await call('POST', `${parcelPath(clientId, own)}/pickup-request`, { body: {} });
  return { requested: true, day: r.pickup_date ?? null };
}
/** After a failed delivery: try again on a day, or bring it back. */
export async function failedDelivery(clientId: string, id: unknown, body: any, by: By) {
  const own = await ownParcel(clientId, id);
  const again = body?.action !== 'return';
  if (again && !/^\d{4}-\d{2}-\d{2}$/.test(String(body?.day ?? ''))) throw badRequest('Choose the day to try again.');
  if (!again && String(body?.why ?? '').trim().length < 3) throw badRequest('Say why it should come back.');
  return shown(clientId, await call('POST', `${parcelPath(clientId, own)}/failed-delivery`, {
    body: again ? { action: 'reattempt', reattempt_date: body.day, by: nameOf(by) } : { action: 'return', remark: String(body.why).trim().slice(0, 200), by: nameOf(by) }
  }));
}
/** The customer paid the shop another way: the courier collects nothing. */
export async function paidToShop(clientId: string, id: unknown, by: By) {
  const own = await ownParcel(clientId, id);
  return shown(clientId, await call('POST', `${parcelPath(clientId, own)}/paid`, { body: { by: nameOf(by) } }));
}
export async function document(clientId: string, id: unknown, what: 'label' | 'manifest') {
  return pdf(`${parcelPath(clientId, await ownParcel(clientId, id))}/${what}`);
}

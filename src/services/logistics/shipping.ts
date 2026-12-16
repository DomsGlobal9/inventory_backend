import { prisma } from '../../lib/prisma';
import { badRequest, conflict, notFound } from '../../utils/httpError';
import { call, configured, hasScreens, pdf, seg, shopPath } from './api';
import { courierName, friendly } from './words';
import { isOn } from './parcels';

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
    online: online.filter(r => r.status !== 'CREATED' || ageOf(r.created_at) < 2 * 86_400_000).slice(0, 20).map(r => ({ id: r.id, amount: Math.round(Number(r.amount) * 100), status: r.status, at: r.created_at, message: ['FAILED', 'CREATED'].includes(r.status) && r.message ? friendly(r.message, 'The payment was not successful. Please try again.') : null })),
    bank: bank.filter(r => r.method !== 'ONLINE').slice(0, 20).map(r => ({ id: r.id, amount: r.amount_paise, utr: r.utr, method: r.method, state: r.state, at: r.created_at, by: r.requested_by, note: r.state === 'REJECTED' ? r.note ?? null : null }))
  };
}

// Only a plain number (or a number typed as text) counts: Number([500]) is 500, so a list must not slip through as one.
const rupeesIn = (v: unknown) => {
  const plain = typeof v === 'number' || (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v));
  const paise = plain ? Math.round(Number(v) * 100) : NaN;
  if (!Number.isFinite(paise) || paise <= 0) throw badRequest('Please enter a valid amount.');
  if (paise > 500_000_00) throw badRequest('The maximum amount is ₹5,00,000.');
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
const whole = (v: unknown) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw notFound('This payment was not found.'); return n; };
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
  if (utr.length < 6 || utr.length > 60) throw badRequest('Please enter the transaction reference (UTR) from your bank or UPI app.');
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
  if (note.length < 3) throw badRequest('Please enter the reason for the dispute.');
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

/* ── the couriers' prices, and booking the one chosen ────────────────────────────────────────── */

/**
 * Every courier that can take this parcel, cheapest first (11 Dec 2026, the owner: packing only sends the parcel, the person
 * compares and books on the Logistics page). Free to ask. Each has its own priceId, which is what is booked: which partner
 * is behind it, only Logistics knows. The same courier twice is one line, at the lower price.
 */
export async function prices(clientId: string, id: unknown) {
  const r = await call('GET', `${parcelPath(clientId, await ownParcel(clientId, id))}/prices`).catch(e => {
    throw e?.statusCode === 404 ? conflict('This parcel is still being sent to Logistics. Please try again in a few seconds.') : e;
  });
  const all = (r.options as any[]).filter(o => o?.price_id && Number.isFinite(o.price_paise)).map(o => ({
    priceId: String(o.price_id), courier: courierName(o.courier_name), price: o.price_paise as number, returnPrice: (o.return_price_paise ?? null) as number | null,
    days: (o.estimated_delivery_days ?? null) as number | null, enough: o.enough !== false, shortBy: Number(o.short_by_paise) || 0
  })).sort((a, b) => a.price - b.price || (a.days ?? 99) - (b.days ?? 99));
  const seen = new Set<string>(), out = all.filter(o => { const k = o.courier.toLowerCase(); return seen.has(k) ? false : !!seen.add(k); });
  if (!out.length) throw conflict('No courier is available for this parcel right now. Please verify the PIN code and weight, or try again later.');
  const days = out.map(o => o.days).filter((d): d is number => d != null), quickest = new Set(days).size > 1 ? Math.min(...days) : null;
  const fastest = quickest == null ? -1 : out.findIndex(o => o.days === quickest);
  return { walletInUse: !!r.wallet_in_use, partial: r.partial === true, validUntil: r.valid_until ?? null, options: out.map((o, i) => ({ ...o, cheapest: i === 0, fastest: i === fastest })) };
}
export async function book(clientId: string, id: unknown, body: any, by: By) {
  const own = await ownParcel(clientId, id), priceId = String(body?.priceId ?? '');
  if (!/^[A-Za-z0-9_.:-]{4,100}$/.test(priceId)) throw badRequest('Please select a courier.');
  return shown(clientId, await call('POST', `${parcelPath(clientId, own)}/book`, { body: { price_id: priceId, by: nameOf(by) }, timeoutMs: 130_000 }));
}

/* ── parcels ─────────────────────────────────────────────────────────────────────────────────── */

export const TABS = ['to_book', 'to_fix', 'being_booked', 'to_hand_over', 'on_the_way', 'failed_attempts', 'returning', 'delivered'] as const;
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
/** Why it waits. Never a courier's raw answer, and never nothing: a parcel that needs somebody says what to do. */
const reason = (p: any) => friendly(p.message, p.state === 'NEEDS_ATTENTION' ? 'No courier could accept this parcel. Please verify the address and phone number, then try again. If it continues, contact ScaleEzy.'
  : ['UNKNOWN', 'WAITING_FOR_SCALEEZY'].includes(p.state) ? 'This parcel is with ScaleEzy for review. No action is needed from you.' : null as any);
const view = (p: any, order: OurOrder | null) => ({
  id: p.parcel_id, orderNumber: p.order_number, dispatchNumber: p.dispatch_number, state: p.state, status: p.status ?? null, statusAt: p.status_at ?? null, message: reason(p) ?? (p.status === 'FAILED_ATTEMPT' && !p.can?.can_retry_delivery ? 'Redelivery for this courier is arranged by ScaleEzy. Please confirm a day with the customer and contact ScaleEzy.' : null),
  courier: p.courier_name ? courierName(p.courier_name) : null, awb: p.awb ?? null, trackingUrl: p.tracking_url ?? null, price: p.price_paise ?? null, returnPrice: p.return_price_paise ?? null,
  paid: !!p.paid, refunded: p.refunded_paise ?? 0, cod: p.cod_paise ?? 0, waitingSince: p.waiting_since ?? null, bookedAt: p.booked_at ?? null, packedAt: p.received_at ?? null,
  can: p.can, timeline: p.timeline ? p.timeline.map((t: any) => ({ ...t, note: friendly(t.note) })) : null, order
});

/**
 * Packed a moment ago and not at Logistics yet (our message to it takes a second or two). The packer has just landed on
 * "To book", so the order shows there at once, as being sent, instead of seeming lost. Ours first, then one question each.
 */
async function onTheirWay(clientId: string) {
  const rows = await prisma.logisticsParcel.findMany({ where: { clientId, status: 'READY', packedAt: { gt: new Date(Date.now() - 10 * 60_000) } }, orderBy: { packedAt: 'desc' }, take: 10, select: { id: true } });
  const seen = await Promise.all(rows.map(r => call('GET', parcelPath(clientId, r.id), { timeoutMs: 6_000 }).then(() => null, e => (e?.statusCode === 404 ? r.id : null))));
  return Promise.all(seen.filter((id): id is string => !!id).map(id => one(clientId, id)));
}

/** How many are on each tab. Nothing about money: that is the wallet's own route, with its own permission. */
export async function summary(clientId: string) {
  await must(clientId);
  const [there, coming] = await Promise.all([call('GET', `${shopPath(clientId)}/shipping-summary`), onTheirWay(clientId)]);
  return { tabs: { ...there.tabs, to_book: (there.tabs.to_book ?? 0) + coming.length } };
}
export async function list(clientId: string, q: any) {
  await must(clientId);
  const tab = TABS.includes(q?.tab) ? q.tab : null;
  const find = typeof q?.q === 'string' ? q.q.trim().slice(0, 60) : '';
  const offset = Math.max(0, Math.trunc(Number(q?.offset) || 0));
  const coming = tab === 'to_book' && !find && !offset ? await onTheirWay(clientId) : [];
  const r = await call('GET', `${shopPath(clientId)}/parcels?limit=50&offset=${offset}${tab ? `&tab=${tab}` : ''}${find ? `&q=${seg(find)}` : ''}`);
  const ours = await ordersOf(clientId, r.parcels.map((p: any) => p.parcel_id));
  // It may have arrived between the two questions: then it is there once, as Logistics has it.
  const new1 = coming.filter(c => !r.parcels.some((p: any) => p.parcel_id === c.id));
  return { total: r.total + new1.length, parcels: [...new1, ...r.parcels.map((p: any) => view(p, ours.get(p.parcel_id) ?? null))] };
}
const parcelPath = (clientId: string, id: string) => `${shopPath(clientId)}/parcels/${seg(id)}`;
async function ownParcel(clientId: string, id: unknown) {
  await must(clientId);
  const row = await prisma.logisticsParcel.findFirst({ where: { id: String(id ?? ''), clientId }, select: { id: true } });
  if (!row) throw notFound('This parcel was not found.');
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
  if (again && !/^\d{4}-\d{2}-\d{2}$/.test(String(body?.day ?? ''))) throw badRequest('Please select the redelivery day.');
  if (!again && String(body?.why ?? '').trim().length < 3) throw badRequest('Please enter the reason for the return.');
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

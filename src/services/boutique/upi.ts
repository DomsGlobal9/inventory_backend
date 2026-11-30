import { prisma } from '../../lib/prisma';
import * as upi from '../online-shop/upi';
import { problem, type Actor } from './index';

/**
 * Pay by UPI in a boutique's online shop, on the boutique door (30 Nov 2026, owner: "we added the UPI QR to the shop --
 * add it to the boutique doc and the API registry"). The SAME code as Inventory's Settings → Payments and the Orders
 * panel (services/online-shop/upi.ts); nothing here decides anything of its own.
 *
 *   GET  /settings/upi                   how the shop takes UPI (any)
 *   PUT  /settings/upi                   { way: DIRECT | RAZORPAY, upiId?, upiName? }            settings:write
 *   GET  /upi-payments                   payments waiting for the shop to check its bank (any); ?orderNumber= one order's
 *   POST /upi-payments/{id}/received     the money is in the bank: the order is paid and confirmed  orders:write
 *   POST /upi-payments/{id}/not-received not in the bank: the shopper is asked; cancelled after a day orders:write
 *
 * The shopper's side is the Shop API (payWay "UPI", then /upi/{token}); every step comes to the boutique's server as
 * upi.to_check / upi.received / upi.not_received / upi.cancelled on the signed feed.
 */
const mustAct = (a: Actor) => { if (!a.can.includes('orders:write')) throw problem('This person may not act on orders.', 403); };
const mustOwn = (a: Actor) => { if (!a.can.includes('settings:write')) throw problem('Only the owner may change how the shop takes payments (settings:write).', 403); };

export async function settings(a: Actor) {
  const s = await upi.upiSettings(a.clientId);
  return { hasShop: s.hasShop, on: s.on, way: s.way, upiId: s.upiId, upiName: s.upiName, razorpayReady: s.razorpayReady, ready: s.ready, testLink: s.testLink };
}

export async function saveSettings(a: Actor, body: any) {
  mustOwn(a);
  const s = await upi.saveUpiSettings(a.clientId, body ?? {});
  return { ...(await settings(a)), upiHolderName: s.holder ?? null };
}

/** The shop's own words for a payment's state. */
const STATE: Record<string, string> = {
  AWAITING: 'Waiting for the shopper to pay', TO_CHECK: 'To check: the shopper says paid', NOT_RECEIVED: 'Not received: the shopper was asked',
  RECEIVED: 'Received', EXPIRED: 'Cancelled: no UPI Ref. No. in 30 minutes', CANCELLED: 'Cancelled'
};

async function shaped(clientId: string, rows: Awaited<ReturnType<typeof upi.toCheck>>) {
  const orders = await prisma.salesOrder.findMany({ where: { clientId, id: { in: rows.map(r => r.salesOrderId) } }, select: { id: true, orderNumber: true, customerName: true, originApp: true } });
  const by = new Map(orders.map(o => [o.id, o]));
  return rows.map(r => ({
    id: r.id, orderNumber: by.get(r.salesOrderId)?.orderNumber ?? null, customerName: by.get(r.salesOrderId)?.customerName ?? null,
    app: by.get(r.salesOrderId)?.originApp ?? null, state: r.status, stateWords: STATE[r.status] ?? r.status,
    amount: r.amount, upiRefNo: r.utr, paidTo: r.upiId, shopperSaidPaidAt: r.claimedAt, decidedAt: r.decidedAt,
    cancelsAt: r.status === 'NOT_RECEIVED' || r.status === 'AWAITING' ? r.expiresAt : null
  }));
}

export async function list(a: Actor, q: { orderNumber?: string }) {
  if (q?.orderNumber) {
    const o = await prisma.salesOrder.findFirst({ where: { clientId: a.clientId, orderNumber: String(q.orderNumber).trim() }, select: { id: true } });
    if (!o) throw problem('That order was not found.', 404);
    return shaped(a.clientId, await upi.toCheck(a.clientId, o.id));
  }
  return shaped(a.clientId, await upi.toCheck(a.clientId));
}

const who = (a: Actor) => ({ id: null, name: `${a.name} (Boutique app)` });

export async function received(a: Actor, id: string) {
  mustAct(a);
  return shaped(a.clientId, await upi.received(a.clientId, who(a), String(id)));
}

export async function notReceived(a: Actor, id: string) {
  mustAct(a);
  return shaped(a.clientId, await upi.notReceived(a.clientId, who(a), String(id)));
}

/**
 * A customer brings something back to the counter: take it back and pay them back, in one go.
 *
 * The ordinary return is built for a parcel: booked, then received, checked and completed as it
 * travels. At the counter the piece is already in the cashier's hand, so here the same steps run
 * together in one transaction -- the same code (return.service) books it, restocks it and settles
 * loyalty points, and then the money going back is RECORDED: cash, UPI, card, or store credit.
 *
 * THE RULES
 *   Who        Anyone with return:counter (salespeople, by default), or whoever may both book and
 *              finish returns.
 *   Window     The shop may set how many days after a sale a return is taken without a manager.
 *   Limit      The shop may set the most a salesperson pays back on one return without a manager.
 *              A manager (return:complete) is never stopped by either; the screen still says so.
 *   Money      What the customer paid for those pieces, net of every discount, never the tag. The
 *              share they paid with loyalty points goes back as points, not money.
 *   Exchange   The money becomes store credit, spent straight away on the new pieces at New sale.
 *   Twice      The screen makes one key per return; a retried Complete is the same return.
 */
import { Prisma, ReturnReason } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { runTransaction } from '../../lib/txRetry';
import { badRequest, conflict, forbidden, notFound } from '../../utils/httpError';
import { grants, holdsEverything } from '../../config/permissions';
import { portionOf, toMinor, fromMinor } from '../pricing';
import { returnService } from '../return.service';
import { shareOfBill, shareBetween } from '../loyalty';
import { post as postCredit, rupees } from '../store-credit';
import { normalisePhone } from '../../lib/phone';
import * as onlinePayments from '../payments/online-payment.service';
import { OnlineShopRuleError } from '../online-shop/rules';
import { addTo, isMeasured, noSplit, splitWords } from '../../lib/units';

/** Cloth sold by length (or weight): what "Cut cloth can be returned" is about. Pieces and packets return as always. */
const isCutCloth = (product: { soldBy?: string | null }) => isMeasured(product.soldBy);
import { refundOntoVouchers } from '../gift-vouchers';

export type Actor = { id: string; clientId: string; name?: string | null; permissions?: string[]; roles?: string[] };
const may = (a: Actor, key: string) => holdsEverything(a.permissions, a.roles) || grants(a.permissions ?? [], key);
const isManager = (a: Actor) => may(a, 'return:complete');
function requireCounter(a: Actor) {
  if (!(may(a, 'return:counter') || (may(a, 'return:create') && may(a, 'return:complete')))) {
    throw forbidden('Taking returns at the counter is not part of your role. Ask the owner.');
  }
}

// VOUCHER only from the till (pos-returns): the part of a bill paid by gift voucher goes back onto it.
export type RefundMethod = 'CASH' | 'UPI' | 'CARD' | 'CREDIT' | 'VOUCHER';
const METHODS: RefundMethod[] = ['CASH', 'UPI', 'CARD', 'CREDIT'];
const METHOD_WORD: Record<RefundMethod, string> = { CASH: 'cash', UPI: 'UPI', CARD: 'card', CREDIT: 'store credit', VOUCHER: 'the gift voucher' };
/**
 * The counter's ways, plus ONLINE: back through Razorpay to however the customer paid. Only for a bill
 * paid online, and only from the counter's screens -- the till records what IT did, and cannot send
 * a Razorpay refund.
 */
export type CounterMethod = RefundMethod | 'ONLINE';
const COUNTER_METHODS: CounterMethod[] = [...METHODS, 'ONLINE'];
const DAY = 86_400_000;

// ── The shop's rules ───────────────────────────────────────────────────────────────────────

export async function getRules(clientId: string) {
  const s = await prisma.clientSettings.findUnique({ where: { clientId }, select: { returnWindowDays: true, counterReturnMax: true } });
  return { returnWindowDays: s?.returnWindowDays ?? null, counterReturnMax: s?.counterReturnMax === null || s?.counterReturnMax === undefined ? null : Number(s.counterReturnMax) };
}

export async function saveRules(actor: Actor, input: { returnWindowDays?: unknown; counterReturnMax?: unknown }) {
  if (!isManager(actor)) throw forbidden('Setting the return rules needs someone who can finish returns. Ask the owner.');
  const data: { returnWindowDays?: number | null; counterReturnMax?: Prisma.Decimal | null } = {};
  if (input.returnWindowDays !== undefined) {
    const v = input.returnWindowDays;
    if (v === null || v === '') data.returnWindowDays = null;
    else if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 3650) data.returnWindowDays = v;
    else throw badRequest('Days for returns must be a whole number from 0 to 3650, or empty for no limit.');
  }
  if (input.counterReturnMax !== undefined) {
    const v = input.counterReturnMax;
    if (v === null || v === '') data.counterReturnMax = null;
    else if (typeof v === 'number' && v >= 0 && v <= 10_000_000 && Math.round(v * 100) === v * 100) data.counterReturnMax = new Prisma.Decimal(v);
    // Too large is said as too large (20 Dec 2026): ₹1,00,05,000 IS an amount in rupees, and the old words claimed it was not.
    else if (typeof v === 'number' && v > 10_000_000) throw badRequest('The most a salesperson may pay back can be up to ₹1,00,00,000. Type a smaller amount, or leave it empty for no limit.');
    else throw badRequest('The most a salesperson may pay back must be an amount in rupees, or empty for no limit.');
  }
  await prisma.clientSettings.upsert({ where: { clientId: actor.clientId }, create: { clientId: actor.clientId, ...data }, update: data });
  return getRules(actor.clientId);
}

// ── Finding the bill ───────────────────────────────────────────────────────────────────────

/**
 * The bills a customer might be bringing back from: by bill number ("SO-000123", or just "123"),
 * or by the customer's phone number or name. Every line with what can still come back.
 */
export async function findSales(actor: Actor, rawQ: unknown) {
  requireCounter(actor);
  const q = typeof rawQ === 'string' ? rawQ.trim() : '';
  if (q.length < 2) throw badRequest('Type the bill number, or the customer\'s phone number or name.');
  const digits = q.replace(/\D/g, '');
  const phone = normalisePhone(q);
  const or: Prisma.SalesOrderWhereInput[] = [
    { orderNumber: { contains: q, mode: 'insensitive' } },
    { customerName: { contains: q, mode: 'insensitive' } },
    { customer: { name: { contains: q, mode: 'insensitive' } } }
  ];
  if (phone.ok) or.push({ customer: { phone: phone.value } }, { customerPhone: phone.value });
  else if (digits.length >= 4) or.push({ customer: { phone: { contains: digits } } }, { orderNumber: { endsWith: digits.padStart(6, '0') } });

  const orders = await prisma.salesOrder.findMany({
    where: { clientId: actor.clientId, deletedAt: null, status: { not: 'CANCELLED' }, dispatches: { some: { status: { not: 'CANCELLED' } } }, OR: or },
    orderBy: { createdAt: 'desc' },
    take: 15,
    select: { id: true }
  });
  return Promise.all(orders.map(o => saleForReturn(actor.clientId, o.id)));
}

/** One bill for the return screen, opened from its order or receipt. */
export async function saleForCounter(actor: Actor, orderId: string) {
  requireCounter(actor);
  return saleForReturn(actor.clientId, orderId);
}

/** One bill as the return screen needs it. */
export async function saleForReturn(clientId: string, orderId: string) {
  const [order, rules] = await Promise.all([
    prisma.salesOrder.findFirst({
      where: { id: orderId, clientId, deletedAt: null },
      select: {
        id: true, orderNumber: true, createdAt: true, total: true, status: true, locationId: true, customerName: true,
        customer: { select: { id: true, name: true, phone: true, storeCreditPaise: true, loyaltyPoints: true } },
        location: { select: { name: true } },
        payments: { select: { kind: true, method: true, amount: true } },
        dispatches: {
          where: { status: { not: 'CANCELLED' } },
          select: {
            id: true, dispatchNumber: true,
            items: {
              select: {
                id: true, quantity: true, returnedQty: true,
                returnItems: { where: { salesReturn: { status: { in: ['REQUESTED', 'RECEIVED', 'INSPECTED'] } } }, select: { quantity: true } },
                salesOrderItem: {
                  select: {
                    id: true, quantity: true, totalPrice: true, unitPrice: true,
                    variant: { select: { sku: true, colorName: true, size: true, product: { select: { title: true, soldBy: true, cutReturnable: true, minCut: true } } } }
                  }
                }
              }
            }
          }
        }
      }
    }),
    getRules(clientId)
  ]);
  if (!order) throw notFound('That bill was not found.');
  const days = Math.floor((Date.now() - order.createdAt.getTime()) / DAY);
  const lines = order.dispatches.flatMap(d => d.items.map(i => {
    const open = i.returnItems.reduce((s, r) => s + r.quantity, 0);
    const v = i.salesOrderItem.variant;
    return {
      dispatchItemId: i.id,
      salesOrderItemId: i.salesOrderItem.id,
      title: v.product.title, colorName: v.colorName, size: v.size, sku: v.sku,
      sold: i.quantity, returned: i.returnedQty, onOpenReturn: open,
      /*
       * Cut cloth (17 Dec 2026, the whole-app walk). Fabric is kept in centimetres, so the screen needs the unit to
       * show "3.50 m", not "350 pieces". And a cut the shop does not take back (the product's own "Cut cloth can be
       * returned", off by default, which the online shop tells the customer) was offered for return like a piece.
       */
      soldBy: v.product.soldBy, minCut: v.product.minCut,
      cutNotTaken: isCutCloth(v.product) && !v.product.cutReturnable,
      canReturn: isCutCloth(v.product) && !v.product.cutReturnable ? 0 : Math.max(0, i.quantity - i.returnedQty - open),
      paidEach: Number(i.salesOrderItem.quantity ? Number(i.salesOrderItem.totalPrice) / i.salesOrderItem.quantity : 0)
    };
  }));
  const paidWith = [...new Set(order.payments.filter(p => p.kind === 'PAYMENT').map(p => p.method))];
  // Paid online: what is still the customer's to get back, after Razorpay refunds and counter refunds.
  const room = paidWith.includes('ONLINE') ? await onlinePayments.roomToGiveBack(prisma, clientId, order.id, false) : null;
  return {
    id: order.id, orderNumber: order.orderNumber, createdAt: order.createdAt, daysAgo: days,
    total: Number(order.total), store: order.location?.name ?? null, locationId: order.locationId,
    customer: order.customer ? {
      id: order.customer.id, name: order.customer.name,
      phone: order.customer.phone ? `••••${order.customer.phone.slice(-4)}` : null,
      storeCredit: order.customer.storeCreditPaise / 100, points: order.customer.loyaltyPoints
    } : (order.customerName ? { id: null, name: order.customerName, phone: null, storeCredit: 0, points: 0 } : null),
    paidWith,
    paidOnline: room ? { left: room.leftPaise / 100, backOnline: room.onlineBackPaise / 100, backElsewhere: room.elsewherePaise / 100 } : null,
    lines,
    window: rules.returnWindowDays === null ? null : { days: rules.returnWindowDays, over: days > rules.returnWindowDays }
  };
}

// ── What it comes to ───────────────────────────────────────────────────────────────────────

type LineIn = { dispatchItemId: string; quantity: number; condition?: 'RESTOCK' | 'DAMAGED' };

function checkLines(raw: unknown): LineIn[] {
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest('Choose what is coming back.');
  if (raw.length > 100) throw badRequest('A return can have 100 lines at most.');
  const seen = new Set<string>();
  return raw.map((l: any) => {
    if (!l || typeof l.dispatchItemId !== 'string') throw badRequest('Choose what is coming back.');
    if (seen.has(l.dispatchItemId)) throw badRequest('The same item is on the return twice. Change its number instead.');
    seen.add(l.dispatchItemId);
    if (!Number.isInteger(l.quantity) || l.quantity <= 0) throw badRequest('Return whole pieces, at least one.');
    const condition = l.condition ?? 'RESTOCK';
    if (condition !== 'RESTOCK' && condition !== 'DAMAGED') throw badRequest('Say whether each piece goes back on sale or is damaged.');
    return { dispatchItemId: l.dispatchItemId, quantity: l.quantity, condition };
  }).filter(l => l.quantity > 0);
}

/**
 * The money for these pieces, worked out the way the return itself will: each line's share of what
 * was paid for it, after earlier returns of the same line; then the share paid with points.
 */
async function worth(db: Prisma.TransactionClient | typeof prisma, clientId: string, orderId: string, lines: LineIn[]) {
  const items = await db.dispatchItem.findMany({
    where: { id: { in: lines.map(l => l.dispatchItemId) }, dispatch: { clientId, salesOrderId: orderId, status: { not: 'CANCELLED' } } },
    select: {
      id: true, quantity: true, returnedQty: true,
      returnItems: { where: { salesReturn: { status: { in: ['REQUESTED', 'RECEIVED', 'INSPECTED'] } } }, select: { quantity: true } },
      salesOrderItem: { select: { id: true, quantity: true, totalPrice: true, variant: { select: { product: { select: { title: true, soldBy: true, cutReturnable: true } } } } } }
    }
  });
  if (items.length !== lines.length) throw badRequest('An item on this return is not on that bill. Search for the bill again.');
  let totalMinor = 0;
  for (const l of lines) {
    const it = items.find(i => i.id === l.dispatchItemId)!;
    const product = it.salesOrderItem.variant?.product;
    if (product && isCutCloth(product) && !product.cutReturnable) {
      throw Object.assign(conflict(`${product.title} is cut cloth, and it is set not to be taken back once cut. To take it back, tick "Cut cloth can be returned" on the product first.`), { details: { code: 'CUT_CLOTH', dispatchItemId: l.dispatchItemId } });
    }
    const open = it.returnItems.reduce((s, r) => s + r.quantity, 0);
    const can = it.quantity - it.returnedQty - open;
    if (l.quantity > can) {
      throw Object.assign(conflict(can <= 0 ? 'Those pieces have already come back.' : `Only ${can} of that item can still come back.`), { details: { code: 'TOO_MANY', dispatchItemId: l.dispatchItemId, canReturn: Math.max(0, can) } });
    }
    const earlier = await db.salesReturnItem.aggregate({
      where: { salesOrderItemId: it.salesOrderItem.id, salesReturn: { status: { not: 'REJECTED' } } },
      _sum: { quantity: true }
    });
    const before = earlier._sum.quantity ?? 0;
    totalMinor += portionOf(toMinor(it.salesOrderItem.totalPrice as any), it.salesOrderItem.quantity, before, Math.min(before + l.quantity, it.salesOrderItem.quantity));
  }
  const share = await shareOfBill(db, clientId, orderId, totalMinor);
  const pointsBackMinor = share?.backMinor ?? 0;
  const moneyMinor = totalMinor - pointsBackMinor;
  const creditBackMinor = await creditShare(db, clientId, orderId, moneyMinor);
  return {
    valueMinor: totalMinor,
    moneyMinor,
    // Of that, what was paid with store credit goes back as store credit; the rest is real money.
    creditBackMinor,
    cashMinor: moneyMinor - creditBackMinor,
    pointsBack: share?.back ?? 0,
    pointsBackMinor,
    pointsTakenBack: share?.takeBack ?? 0
  };
}

/**
 * Of `moneyMinor` going back on a bill, the part the customer had paid with store credit. It goes
 * back as store credit whatever the cashier chooses -- otherwise returning a bill paid with credit
 * "for cash" would turn credit into money, which only a manager may do (payOut). Worked out
 * cumulatively over the bill's completed returns, like the points share.
 */
/**
 * Exported because a POS return has to put money back by exactly the same rules.
 *
 * Not copied into the POS module: this is the arithmetic that decides how much of a refund goes
 * back as store credit rather than cash, and two copies of that is one rule and one slow divergence
 * that surfaces in somebody's books months later.
 */
export async function creditShare(db: Prisma.TransactionClient | typeof prisma, clientId: string, orderId: string, moneyMinor: number, excludeReturnId?: string) {
  if (moneyMinor <= 0) return 0;
  const pays = await db.salesOrderPayment.findMany({
    // Settlement rows wear CREDIT without being store credit -- an exchange paid in goods. Counted
    // here they would send a later refund back as credit the customer never had.
    where: { clientId, salesOrderId: orderId, kind: 'PAYMENT', settlesReturnId: null },
    select: { method: true, amount: true }
  });
  const creditPaid = pays.filter(p => p.method === 'CREDIT').reduce((a, p) => a + toMinor(p.amount as any), 0);
  const moneyPaid = pays.filter(p => p.method !== 'POINTS').reduce((a, p) => a + toMinor(p.amount as any), 0);
  if (creditPaid <= 0 || moneyPaid <= 0) return 0;
  const earlier = await db.salesReturn.findMany({
    where: { clientId, salesOrderId: orderId, status: 'COMPLETED', ...(excludeReturnId ? { id: { not: excludeReturnId } } : {}) },
    select: { refundTotal: true }
  });
  const before = earlier.reduce((a, r) => a + toMinor(r.refundTotal as any), 0);
  return Math.min(moneyMinor, shareBetween(creditPaid, moneyPaid, before, before + moneyMinor));
}

/**
 * The money going back on a return, when the bill was paid ONLINE -- two rules the counter never
 * needed while every bill was paid at the counter:
 *
 *   - never more than is left of what was paid. The owner may already have refunded part of it
 *     through Razorpay; a cash refund for the same piece on top of that paid the same money twice.
 *   - it can go back through Razorpay (ONLINE), to however the customer paid, instead of from the
 *     drawer. The refund is written inside this transaction and sent once it commits.
 *
 * A bill not paid online goes straight to writeRefund, exactly as before.
 */
async function giveBack(tx: Prisma.TransactionClient, input: Omit<Parameters<typeof writeRefund>[1], 'method'> & { method: CounterMethod | null }): Promise<CounterMethod | null> {
  const room = await onlinePayments.roomToGiveBack(tx, input.clientId, input.orderId);
  if (!room) {
    if (input.method === 'ONLINE') throw badRequest('This bill was not paid online. Give the money back another way.');
    return writeRefund(tx, { ...input, method: input.method as RefundMethod | null });
  }
  if (input.moneyMinor > room.leftPaise) {
    const already = [
      room.onlineBackPaise > 0 ? `${rupees(room.onlineBackPaise)} through Razorpay` : '',
      room.elsewherePaise > 0 ? `${rupees(room.elsewherePaise)} at the counter` : ''
    ].filter(Boolean).join(' and ');
    throw badRequest(room.leftPaise <= 0
      ? `Everything paid for this bill has already been given back (${already}). Nothing more can go back on it.`
      : `Only ${rupees(room.leftPaise)} of this bill is left to give back — ${already} already went back. This return comes to ${rupees(input.moneyMinor)}.`);
  }
  if (input.method !== 'ONLINE') return writeRefund(tx, { ...input, method: input.method });

  // A store-credit share, if the bill had one, still goes back as credit; the rest through Razorpay.
  if (input.creditBackMinor > 0) await writeRefund(tx, { ...input, moneyMinor: input.creditBackMinor, method: 'CREDIT' });
  const onlineMinor = input.moneyMinor - input.creditBackMinor;
  if (onlineMinor <= 0) return input.creditBackMinor > 0 ? 'CREDIT' : null;
  try {
    await onlinePayments.refundForReturn(tx, {
      clientId: input.clientId, salesOrderId: input.orderId, returnId: input.returnId, returnNumber: input.returnNumber,
      amountPaise: onlineMinor, requestedById: input.userId
    });
  } catch (e) {
    if (e instanceof OnlineShopRuleError) throw badRequest(e.message);
    throw e;
  }
  return 'ONLINE';
}

/**
 * The refund rows for one return: the store-credit share as credit, the rest the way chosen. Store
 * credit rows also add to the customer's credit. Returns the method recorded on the return.
 */
export async function writeRefund(tx: Prisma.TransactionClient, input: {
  clientId: string; orderId: string; returnId: string; returnNumber: string; locationId: string; customerId: string | null;
  moneyMinor: number; creditBackMinor: number; method: RefundMethod | null; reference: string | null;
  /** Null when no person did it -- a POS return is applied by a machine, and receivedById is nullable. */
  userId: string | null;
  exchange?: boolean;
}): Promise<RefundMethod | null> {
  const creditMinor = input.method === 'CREDIT' ? input.moneyMinor : input.creditBackMinor;
  const otherMinor = input.moneyMinor - creditMinor;
  if (otherMinor > 0 && !input.method) throw badRequest('Say how the money goes back: cash, UPI, card or store credit.');
  if (creditMinor > 0) {
    if (!input.customerId) throw badRequest('Store credit needs a customer on the bill. Give the money back another way.');
    await tx.salesOrderPayment.create({
      data: { clientId: input.clientId, salesOrderId: input.orderId, locationId: input.locationId, kind: 'REFUND', method: 'CREDIT', amount: fromMinor(creditMinor), reference: null, salesReturnId: input.returnId, receivedById: input.userId }
    });
    await postCredit(tx, {
      clientId: input.clientId, customerId: input.customerId, kind: 'FROM_RETURN', amountPaise: creditMinor,
      onceKey: `FROM_RETURN:${input.returnId}`, salesOrderId: input.orderId, salesReturnId: input.returnId, createdById: input.userId,
      note: input.exchange ? `Exchange: return ${input.returnNumber}` : input.method === 'CREDIT' ? `Return ${input.returnNumber}` : `Return ${input.returnNumber}: the part paid with store credit`
    });
  }
  if (otherMinor > 0 && input.method === 'VOUCHER') {
    // Never money out: back onto the voucher(s) that paid this bill (the code, if given, picks one).
    const codes = await refundOntoVouchers(tx, input.clientId, { orderId: input.orderId, returnId: input.returnId, paise: otherMinor, code: input.reference, locationId: input.locationId });
    await tx.salesOrderPayment.create({
      data: { clientId: input.clientId, salesOrderId: input.orderId, locationId: input.locationId, kind: 'REFUND', method: 'VOUCHER', amount: fromMinor(otherMinor), reference: codes.join(', ').slice(0, 40), salesReturnId: input.returnId, receivedById: input.userId }
    });
  } else if (otherMinor > 0) {
    await tx.salesOrderPayment.create({
      data: { clientId: input.clientId, salesOrderId: input.orderId, locationId: input.locationId, kind: 'REFUND', method: input.method!, amount: fromMinor(otherMinor), reference: input.reference, salesReturnId: input.returnId, receivedById: input.userId }
    });
  }
  return otherMinor > 0 ? input.method : creditMinor > 0 ? 'CREDIT' : null;
}

/** What the screen shows before Complete: the money, the points, and anything needing a manager. */
export async function preview(actor: Actor, input: { orderId?: unknown; lines?: unknown }) {
  requireCounter(actor);
  if (typeof input.orderId !== 'string') throw badRequest('Choose the bill first.');
  const lines = checkLines(input.lines);
  const sale = await saleForReturn(actor.clientId, input.orderId);
  const w = await worth(prisma, actor.clientId, input.orderId, lines);
  const rules = await getRules(actor.clientId);
  return {
    // Real money going back (what the cashier hands over); store credit shown apart.
    money: w.cashMinor / 100,
    creditBack: w.creditBackMinor / 100,
    value: w.valueMinor / 100,
    pointsBack: w.pointsBack,
    pointsBackValue: w.pointsBackMinor / 100,
    pointsTakenBack: w.pointsTakenBack,
    needsManager: needsManager(actor, sale.daysAgo, w.cashMinor, rules)
  };
}

function needsManager(actor: Actor, daysAgo: number, moneyMinor: number, rules: { returnWindowDays: number | null; counterReturnMax: number | null }): string | null {
  const reasons: string[] = [];
  if (rules.returnWindowDays !== null && daysAgo > rules.returnWindowDays) {
    reasons.push(`this bill is ${daysAgo} ${daysAgo === 1 ? 'day' : 'days'} old and your shop takes returns within ${rules.returnWindowDays} ${rules.returnWindowDays === 1 ? 'day' : 'days'}`);
  }
  if (rules.counterReturnMax !== null && moneyMinor > Math.round(rules.counterReturnMax * 100)) {
    reasons.push(`${rupees(moneyMinor)} is more than the ${rupees(Math.round(rules.counterReturnMax * 100))} a salesperson may pay back`);
  }
  if (!reasons.length) return null;
  const sentence = reasons.join(', and ');
  return isManager(actor)
    ? `Note: ${sentence}. You may still take it back.`
    : `A manager needs to take this return: ${sentence}.`;
}

// ── Taking it back ─────────────────────────────────────────────────────────────────────────

const REASONS: ReturnReason[] = ['DAMAGED_IN_TRANSIT', 'DEFECTIVE', 'WRONG_ITEM', 'SIZE_ISSUE', 'CUSTOMER_REJECTED', 'OTHER'];

function cleanReference(method: RefundMethod, raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const t = String(raw).trim().slice(0, 40);
  if (!/^[A-Za-z0-9 ./@_-]*$/.test(t)) throw badRequest('A reference can only have letters, digits, spaces and . / @ _ -');
  if (method === 'CARD' && /\d{12,}/.test(t.replace(/[\s-]/g, ''))) throw badRequest('Never type the card number. Use the last 4 digits or the approval code.');
  return t || null;
}

export async function complete(actor: Actor, input: {
  key?: unknown; orderId?: unknown; locationId?: unknown; lines?: unknown; reason?: unknown; note?: unknown;
  refund?: { method?: unknown; reference?: unknown } | null; exchange?: unknown;
}) {
  requireCounter(actor);
  const key = typeof input.key === 'string' && /^[0-9a-f-]{36}$/i.test(input.key) ? input.key : null;
  if (!key) throw badRequest('Reload the return screen and try again.');
  if (typeof input.orderId !== 'string') throw badRequest('Choose the bill first.');
  if (typeof input.locationId !== 'string' || !input.locationId) throw badRequest('Choose the store you are at in the top bar.');
  const orderId = input.orderId, locationId = input.locationId;
  const lines = checkLines(input.lines);
  const reason = REASONS.includes(input.reason as ReturnReason) ? (input.reason as ReturnReason) : null;
  if (!reason) throw badRequest('Say why it is coming back.');
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 500) : undefined;
  const exchange = input.exchange === true;
  const method: CounterMethod | null = exchange ? 'CREDIT' : (COUNTER_METHODS.includes(input.refund?.method as CounterMethod) ? input.refund!.method as CounterMethod : null);

  // The same press again: the same return, whatever happened to the first answer.
  const already = await prisma.salesReturn.findFirst({ where: { counterKey: key }, select: { id: true, clientId: true, salesOrderId: true } });
  if (already) {
    if (already.clientId !== actor.clientId || already.salesOrderId !== orderId) throw conflict('This return was already completed for another bill. Start a new return.');
    return { replayed: true, ...(await summary(actor.clientId, already.id)) };
  }

  const [sale, location, rules] = await Promise.all([
    saleForReturn(actor.clientId, orderId),
    prisma.stockLocation.findFirst({ where: { id: locationId, clientId: actor.clientId, active: true }, select: { id: true } }),
    getRules(actor.clientId)
  ]);
  if (!location) throw badRequest('That store was not found. Choose your store in the top bar.');
  const before = await worth(prisma, actor.clientId, orderId, lines);
  if (before.cashMinor > 0 && !method) throw badRequest('Say how the money goes back: cash, UPI, card or store credit.');
  if (method === 'CREDIT' && !sale.customer?.id) throw badRequest('Store credit needs a customer on the bill. Give the money back another way.');
  const reference = method && method !== 'ONLINE' ? cleanReference(method, input.refund?.reference) : null;
  // Store credit going back is not money leaving the drawer, so only the rest counts to the limit.
  const block = needsManager(actor, sale.daysAgo, before.cashMinor, rules);
  if (block && !isManager(actor)) throw forbidden(block);

  const returnId = await runTransaction(async tx => {
    const created = await returnService.createReturnIn(tx, actor.clientId, orderId, lines.map(l => ({ dispatchItemId: l.dispatchItemId, quantity: l.quantity })), note, reason);
    for (const item of created.items) {
      const l = lines.find(x => x.dispatchItemId === item.dispatchItemId)!;
      await tx.salesReturnItem.update({ where: { id: item.id }, data: { disposition: l.condition } });
    }
    await tx.salesReturn.update({ where: { id: created.id }, data: { status: 'INSPECTED', atCounter: true, counterKey: key, locationId } });
    await returnService.completeReturnIn(tx, actor.clientId, created.id, { restockAt: locationId });

    // What is left to pay back, after the points share went back as points; of it, the store-credit
    // share goes back as credit and the rest the way chosen.
    const done = await tx.salesReturn.findUniqueOrThrow({ where: { id: created.id }, select: { refundTotal: true, returnNumber: true } });
    const moneyMinor = toMinor(done.refundTotal as any);
    if (moneyMinor > 0) {
      const creditBackMinor = await creditShare(tx, actor.clientId, orderId, moneyMinor, created.id);
      const recorded = await giveBack(tx, {
        clientId: actor.clientId, orderId, returnId: created.id, returnNumber: done.returnNumber, locationId,
        customerId: sale.customer?.id ?? null, moneyMinor, creditBackMinor, method, reference, userId: actor.id, exchange
      });
      await tx.salesReturn.update({
        where: { id: created.id },
        data: { refundStatus: 'REFUNDED', refundMethod: recorded, refundedAt: new Date(), refundedById: actor.id }
      });
    }
    return created.id;
  }, {
    label: 'take a return at the counter',
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    tooSlowMessage: 'Taking this return back took too long, so nothing was recorded. Try again.',
    // A retry after a lost answer finds the return the first attempt made.
    alreadyDone: async () => (await prisma.salesReturn.findFirst({ where: { counterKey: key }, select: { id: true } }))?.id ?? null
  }).catch(async (e: any) => {
    // Two presses racing: the other one made it.
    const winner = await prisma.salesReturn.findFirst({ where: { counterKey: key, clientId: actor.clientId }, select: { id: true } });
    if (winner) return winner.id;
    throw e;
  });

  return { replayed: false, exchange, ...(await summary(actor.clientId, returnId)) };
}

/** What the screen shows once done. */
async function summary(clientId: string, returnId: string) {
  const r = await prisma.salesReturn.findFirstOrThrow({
    where: { id: returnId, clientId },
    select: {
      id: true, returnNumber: true, refundTotal: true, refundMethod: true, pointsBack: true, pointsBackValue: true, pointsTakenBack: true,
      salesOrder: { select: { id: true, orderNumber: true, customer: { select: { id: true, name: true, storeCreditPaise: true } } } },
      items: { select: { quantity: true, disposition: true, dispatchItem: { select: { salesOrderItem: { select: { variant: { select: { product: { select: { soldBy: true } } } } } } } } } }
    }
  });
  // Cloth is counted in centimetres, so what came back is said in words: "1 piece and 1.00 m".
  const splitOf = (items: typeof r.items) => items.reduce((s, i) => addTo(s, i.dispatchItem?.salesOrderItem?.variant?.product.soldBy, i.quantity), noSplit());
  const back = splitOf(r.items), onSale = splitOf(r.items.filter(i => i.disposition === 'RESTOCK'));
  const money = Number(r.refundTotal);
  // How it actually went back, from the refund rows: "₹1,000 in cash and ₹2,000 in store credit".
  const rows = await prisma.salesOrderPayment.findMany({ where: { clientId, salesReturnId: r.id, kind: 'REFUND' }, select: { method: true, amount: true }, orderBy: { amount: 'asc' } });
  const online = r.refundMethod === 'ONLINE' ? await onlinePayments.refundOfReturn(clientId, r.id) : null;
  // A Razorpay refund is not in the books until Razorpay has sent it; the screen says it is on its way.
  const words = rows.filter(x => x.method !== 'ONLINE')
    .map(x => `${rupees(toMinor(x.amount as any))} in ${METHOD_WORD[x.method as RefundMethod] ?? x.method}`).join(' and ');
  return {
    returnId: r.id, returnNumber: r.returnNumber, orderId: r.salesOrder.id, orderNumber: r.salesOrder.orderNumber,
    customer: r.salesOrder.customer ? { id: r.salesOrder.customer.id, name: r.salesOrder.customer.name, storeCredit: r.salesOrder.customer.storeCreditPaise / 100 } : null,
    pieces: r.items.reduce((s, i) => s + i.quantity, 0),
    backOnSale: r.items.filter(i => i.disposition === 'RESTOCK').reduce((s, i) => s + i.quantity, 0),
    cameBackWords: splitWords(back), backOnSaleWords: splitWords(onSale), cloth: back.metres > 0 || back.kilograms > 0,
    money, refundMethod: r.refundMethod, refundWords: words || null, online,
    pointsBack: r.pointsBack, pointsBackValue: Number(r.pointsBackValue), pointsTakenBack: r.pointsTakenBack
  };
}

// ── A return finished the long way, paid back afterwards ───────────────────────────────────

/**
 * Record how the money went back on a completed return that still says "refund owed" -- the parcel
 * flow finishes a return without any money moving, and this is where the counter says it paid.
 */
export async function recordRefund(actor: Actor, returnId: string, input: { method?: unknown; reference?: unknown; locationId?: unknown }) {
  if (!isManager(actor) && !may(actor, 'return:counter')) throw forbidden('Paying back a return is not part of your role.');
  const method = COUNTER_METHODS.includes(input.method as CounterMethod) ? input.method as CounterMethod : null;
  if (!method) throw badRequest('Say how the money went back: cash, UPI, card or store credit.');
  const reference = method === 'ONLINE' ? null : cleanReference(method, input.reference);
  const ret = await prisma.salesReturn.findFirst({
    where: { id: returnId, clientId: actor.clientId },
    select: { id: true, status: true, refundStatus: true, refundTotal: true, returnNumber: true, locationId: true, salesOrderId: true, salesOrder: { select: { locationId: true, customerId: true } } }
  });
  if (!ret) throw notFound('Return not found');
  if (ret.status !== 'COMPLETED') throw conflict('Finish the return first; then record how the money went back.');
  if (ret.refundStatus !== 'PENDING') throw conflict(ret.refundStatus === 'REFUNDED' ? 'The money for this return has already been recorded.' : 'Nothing is owed on this return.');
  if (method === 'CREDIT' && !ret.salesOrder.customerId) throw badRequest('Store credit needs a customer on the bill.');
  const locationId = (typeof input.locationId === 'string' && input.locationId) || ret.locationId || ret.salesOrder.locationId;
  if (!locationId) throw badRequest('Choose the store you are at in the top bar.');
  await payOut(actor.clientId, ret, { method, reference, locationId, userId: actor.id });
  return summary(actor.clientId, ret.id);
}

/** The money of one finished return, once: whoever claims the return first pays it, a second try is refused. */
async function payOut(
  clientId: string,
  ret: { id: string; returnNumber: string; refundTotal: unknown; salesOrderId: string; salesOrder: { customerId: string | null } },
  { method, reference, locationId, userId }: { method: CounterMethod; reference: string | null; locationId: string; userId: string | null }
) {
  const moneyMinor = toMinor(ret.refundTotal as any);
  await prisma.$transaction(async tx => {
    const claimed = await tx.salesReturn.updateMany({
      where: { id: ret.id, refundStatus: 'PENDING' },
      data: { refundStatus: 'REFUNDED', refundMethod: method, refundedAt: new Date(), refundedById: userId }
    });
    if (claimed.count === 0) throw conflict('The money for this return has just been recorded by somebody else.');
    const creditBackMinor = await creditShare(tx, clientId, ret.salesOrderId, moneyMinor, ret.id);
    const recorded = await giveBack(tx, {
      clientId, orderId: ret.salesOrderId, returnId: ret.id, returnNumber: ret.returnNumber, locationId,
      customerId: ret.salesOrder.customerId, moneyMinor, creditBackMinor, method, reference, userId
    });
    if (recorded !== method) await tx.salesReturn.update({ where: { id: ret.id }, data: { refundMethod: recorded } });
  }, { timeout: 20000, maxWait: 15000 });
}

/**
 * The money of a finished return, sent back by itself when the order was paid online -- for a door where finishing the
 * return is the last step a person takes (Boutique). Nothing happens, and the return keeps saying the money is owed,
 * when the order was not paid online: a person then gives it back by hand and records it with recordRefund.
 */
export async function payBackOnline(clientId: string, returnId: string): Promise<void> {
  const ret = await prisma.salesReturn.findFirst({
    where: { id: returnId, clientId, status: 'COMPLETED', refundStatus: 'PENDING' },
    select: { id: true, refundTotal: true, returnNumber: true, locationId: true, salesOrderId: true, salesOrder: { select: { locationId: true, customerId: true } } }
  });
  const room = ret && await onlinePayments.roomToGiveBack(prisma, clientId, ret.salesOrderId, false);
  if (!ret || !room) return;
  // All of it went back before the goods did (a refund on the order): nothing is owed any more. Only once that money
  // has really gone -- a refund still on its way may yet fail.
  if (room.leftPaise <= 0) {
    const gone = await prisma.onlineRefund.aggregate({ where: { onlinePaymentId: room.onlinePaymentId, status: 'PROCESSED' }, _sum: { amountPaise: true } });
    if ((gone._sum.amountPaise ?? 0) + room.elsewherePaise >= room.paidPaise) {
      await prisma.salesReturn.updateMany({
        where: { id: ret.id, refundStatus: 'PENDING' },
        data: { refundStatus: 'REFUNDED', refundMethod: 'ONLINE', refundedAt: new Date(), refundedById: null }
      });
      return;
    }
  }
  const locationId = ret.locationId || ret.salesOrder.locationId;
  if (!locationId) return;
  await payOut(clientId, ret, { method: 'ONLINE', reference: null, locationId, userId: null });
}

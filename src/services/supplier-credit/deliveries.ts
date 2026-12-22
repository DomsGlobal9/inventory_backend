import { inventoryMutationService } from '../inventory-mutation.service';
import { generateSequentialCode } from '../../utils/codeGenerator';
import {
  Actor, Db, GST_MONTHS, LIVE_STATES, PIECES_LEFT_STATES, TERMS_WORDS, addMonths, dateWords, dueFrom, leftOf, owedFor, problem,
  shown, toBaseQty, toPaise, unitWord
} from './rules';
import { lockDelivery as lockItemsThenDelivery, moneyOf, refreshStatus, releaseHolds } from './status';
import { checkNewItem, makeNewItem, NewItemIn } from '../new-item';

/**
 * Receiving, adding to, extending, cancelling, losses, payments and settling a credit delivery. Every function takes
 * the caller's transaction: the boutique door wraps its writes in its own (with its request id); Inventory's routes
 * open one. A delivery row is locked (FOR UPDATE) before it is changed, so two people settling at once settle once.
 */

type LineIn = { variantId?: string; newItem?: NewItemIn; quantity: unknown; agreedPrice: unknown };

async function lockDelivery(tx: Db, clientId: string, id: string) {
  await lockItemsThenDelivery(tx, clientId, id);
  const c = await tx.consignment.findFirst({ where: { id, clientId }, include: { lines: true } });
  if (!c) throw problem('That credit delivery is not in this shop.', 404);
  return c;
}

async function itemOf(tx: Db, clientId: string, variantId: string) {
  const v = await tx.productVariant.findFirst({
    where: { id: variantId, clientId, boutiqueDeletedAt: null },
    include: { product: { select: { title: true, soldBy: true, isService: true, trashedAt: true } }, stocks: true }
  });
  if (!v) throw problem('That item is not in this shop. Search for it again.', 404);
  return v;
}
const nameOf = (v: { sku: string; product: { title: string } }) => `${v.product.title} (${v.sku})`;

/** Lines as given -> checked, in base units and paise. Refused in words: none, too many, twice, 0 or less, a price of 0. */
async function checkLines(tx: Db, a: Actor, raw: unknown, newProductIds: string[] = []) {
  const clientId = a.clientId;
  if (!Array.isArray(raw) || !raw.length) throw problem('Add at least one item: what came, how many, and the agreed price each.');
  if (raw.length > 200) throw problem('At most 200 items in one delivery.');
  // New items (22 Dec 2026) are all checked before the first is made, so a wrong line names itself and makes nothing.
  const fresh = new Map<number, ReturnType<typeof checkNewItem>>();
  let k = 0;
  (raw as LineIn[]).forEach((l, i) => { if (l?.newItem && !l?.variantId) fresh.set(i, checkNewItem(l.newItem, a.mayAddProducts, ++k)); });
  const seen = new Set<string>();
  const out: { variantId: string; base: number; pricePaise: number; v: Awaited<ReturnType<typeof itemOf>> }[] = [];
  for (const [i, l] of (raw as LineIn[]).entries()) {
    let variantId = String(l?.variantId ?? '');
    const make = fresh.get(i);
    if (make) {
      // Quantity and price checked first, so a delivery refused for a typo makes no product.
      const base = toBaseQty(l?.quantity, 'PIECE');
      if (base == null || base <= 0) throw problem(`How many pieces of ${make.title} came? Enter a whole number more than 0.`);
      const p = toPaise(l?.agreedPrice);
      if (p == null || p <= 0) throw problem(`Enter the agreed price for ${make.title}: what the shop pays the supplier for each one it sells (more than ₹0).`);
      const made = await makeNewItem(tx, a.clientId, make);
      newProductIds.push(made.productId);
      variantId = made.variantId;
    }
    const v = await itemOf(tx, clientId, variantId);
    if (seen.has(v.id)) throw problem(`${nameOf(v)} is listed twice. Put its pieces on one line.`);
    seen.add(v.id);
    if (v.product.isService) throw problem(`${nameOf(v)} is a service (no stock), so it cannot come on credit.`);
    if (v.product.trashedAt) throw problem(`${nameOf(v)} is in the bin. Restore it first.`);
    const base = toBaseQty(l?.quantity, v.product.soldBy);
    if (base == null || base <= 0) throw problem(`How many ${unitWord(v.product.soldBy)} of ${nameOf(v)} came? Enter more than 0.`);
    const pricePaise = toPaise(l?.agreedPrice);
    if (pricePaise == null || pricePaise <= 0) throw problem(`Enter the agreed price for ${nameOf(v)}: what the shop pays the supplier for each one it sells (more than ₹0).`);
    out.push({ variantId: v.id, base, pricePaise, v });
  }
  return out;
}

/**
 * §3: a supplier's credit pieces are their own item. Refused when the item holds the shop's own pieces, or another
 * supplier's credit, so "whose piece was sold" always has one answer.
 */
async function checkSeparate(tx: Db, clientId: string, supplierId: string, v: Awaited<ReturnType<typeof itemOf>>, supplierName: string) {
  await tx.$queryRaw`SELECT id FROM inventory_product_variants WHERE id = ${v.id} FOR UPDATE`;
  const lines = await tx.consignmentLine.findMany({ where: { clientId, variantId: v.id, consignment: { status: { in: PIECES_LEFT_STATES } } }, include: { consignment: { select: { supplierId: true, number: true } } } });
  const other = lines.find(l => l.consignment.supplierId !== supplierId && leftOf(l) > 0);
  if (other) {
    const s = await tx.supplier.findFirst({ where: { id: other.consignment.supplierId }, select: { name: true } });
    throw problem(`${nameOf(v)} already holds pieces on credit from ${s?.name ?? 'another supplier'} (${other.consignment.number}). Use a separate item for each supplier.`, 409);
  }
  const stock = await tx.inventoryStock.aggregate({ where: { variantId: v.id }, _sum: { quantity: true } });
  const own = (stock._sum.quantity ?? 0) - lines.reduce((n, l) => n + Math.max(0, leftOf(l)), 0);
  if (own > 0) {
    throw problem(`${nameOf(v)} already has ${shown(own, v.product.soldBy)} of your own ${unitWord(v.product.soldBy, own)}. Put ${supplierName}'s pieces under a separate item (press New item in Receive on credit), so it is always clear whose piece was sold.`, 409);
  }
}

/** Stock in or out for the delivery's own steps (receiving, giving back, a recorded loss): marked CONSIGNMENT. */
async function move(tx: Db, a: Actor, c: { id: string; number: string }, variantId: string, locationId: string, delta: number, reason: 'SUPPLIER_DELIVERY' | 'RETURN_TO_VENDOR' | 'DAMAGE' | 'MANUAL_ADJUSTMENT', unitCost: number | undefined, notes: string) {
  return inventoryMutationService.applyMovement({
    clientId: a.clientId, variantId, locationId, movementType: delta > 0 ? 'IN' : 'OUT', reason, quantityDelta: delta,
    unitCost, notes, referenceType: 'CONSIGNMENT', referenceId: c.id, createdBy: a.userId ?? undefined, tx
  });
}

/** Take `qty` of an item out, from the store asked for, else the stores that have the most free first. */
async function takeOut(tx: Db, a: Actor, c: { id: string; number: string }, v: { id: string; sku: string; product: { title: string; soldBy: string | null } }, qty: number, storeId: string | null | undefined, reason: 'RETURN_TO_VENDOR' | 'DAMAGE' | 'MANUAL_ADJUSTMENT', notes: string) {
  const stocks = await tx.inventoryStock.findMany({ where: { variantId: v.id, ...(storeId ? { locationId: storeId } : {}) }, orderBy: { quantity: 'desc' } });
  const free = stocks.reduce((n, s) => n + Math.max(0, s.quantity - s.reservedQty), 0);
  if (free < qty) {
    const held = stocks.reduce((n, s) => n + s.reservedQty, 0);
    const where = storeId ? ' in that store' : '';
    throw problem(`Only ${shown(free, v.product.soldBy)} of ${nameOf(v)} ${free === 1 ? 'is' : 'are'} free${where}${held ? ` (${shown(held, v.product.soldBy)} held for customers' orders: finish or cancel those first)` : ''}. Asked for ${shown(qty, v.product.soldBy)}.`, 409);
  }
  let need = qty;
  for (const s of stocks) {
    if (need <= 0) break;
    const part = Math.min(need, Math.max(0, s.quantity - s.reservedQty));
    if (part <= 0) continue;
    await move(tx, a, c, v.id, s.locationId, -part, reason, undefined, notes);
    need -= part;
  }
}

/* ── receive ──────────────────────────────────────────────────────────────────────────────────── */

export type ReceiveInput = {
  supplierId?: unknown; storeId?: unknown; challanNo?: unknown; dueDate?: unknown; creditDays?: unknown; notes?: unknown;
  lines?: unknown; requestId?: unknown; holdOnDue?: unknown;
};

/** A supplier's pieces come in on credit: stock goes up (the supplier's), nothing is owed yet. */
export async function receive(tx: Db, a: Actor, input: ReceiveInput, now = new Date()) {
  const requestId = input.requestId ? String(input.requestId).slice(0, 100) : null;
  if (requestId) {
    const again = await tx.consignment.findFirst({ where: { clientId: a.clientId, requestId }, select: { id: true } });
    if (again) return { id: again.id, repeat: true, warnings: [] as string[] };
  }
  const supplier = await tx.supplier.findFirst({ where: { id: String(input.supplierId ?? ''), clientId: a.clientId } });
  if (!supplier) throw problem('Choose the supplier the pieces came from.', 404);
  if (!supplier.isActive) throw problem(`${supplier.name} is switched off. Switch them on first.`, 409);
  if (supplier.buyingTerms !== 'ON_CREDIT') {
    throw problem(`${supplier.name} is set to ${TERMS_WORDS[supplier.buyingTerms] ?? supplier.buyingTerms}. Switch them to "${TERMS_WORDS.ON_CREDIT}" first, then receive pieces on credit.`, 409);
  }
  const store = await tx.stockLocation.findFirst({
    where: { clientId: a.clientId, active: true, ...(input.storeId ? { id: String(input.storeId) } : {}) }, orderBy: { createdAt: 'asc' }
  });
  if (!store) throw problem(input.storeId ? 'That store is not in this shop, or it has been removed.' : 'Add a store first.', 404);
  const dueAt = dueFrom(input, supplier.creditDays, now);
  if (dueAt <= now) throw problem('The due date has passed. Choose a date from today on.');
  const newProductIds: string[] = [];
  const lines = await checkLines(tx, a, input.lines, newProductIds);
  for (const l of lines) await checkSeparate(tx, a.clientId, supplier.id, l.v, supplier.name);

  const number = await generateSequentialCode(a.clientId, 'CR', 'CONSIGNMENT', tx as any);
  const c = await tx.consignment.create({
    data: {
      clientId: a.clientId, number, supplierId: supplier.id, locationId: store.id, receivedAt: now, dueAt,
      challanNo: input.challanNo ? String(input.challanNo).trim().slice(0, 60) || null : null,
      notes: input.notes ? String(input.notes).trim().slice(0, 500) || null : null,
      holdOnDue: input.holdOnDue === false ? false : true, requestId, createdBy: a.userId ?? null
    }
  });
  for (const l of lines) {
    const line = await tx.consignmentLine.create({ data: { clientId: a.clientId, consignmentId: c.id, variantId: l.variantId, qtyIn: l.base, agreedPricePaise: l.pricePaise } });
    // Costed at the agreed price, so a sale's profit is sale price - agreed price (Day Book), as for any purchase.
    await move(tx, a, c, l.variantId, store.id, l.base, 'SUPPLIER_DELIVERY', l.pricePaise / 100 / factor(l.v.product.soldBy), `On credit from ${supplier.name} (${number})`);
    await tx.consignmentEvent.create({ data: { clientId: a.clientId, consignmentId: c.id, lineId: line.id, variantId: l.variantId, kind: 'RECEIVED', quantity: l.base, locationId: store.id, createdBy: a.userId ?? null, actorName: a.name ?? null } });
  }
  return { id: c.id, repeat: false, warnings: warningsFor(now, dueAt), newProductIds };
}

export function warningsFor(receivedAt: Date, dueAt: Date) {
  const deemed = addMonths(receivedAt, GST_MONTHS);
  return dueAt > deemed
    ? [`The due date is more than ${GST_MONTHS} months away. For GST, pieces neither sold nor given back by ${dateWords(deemed)} count as bought. Give them back or pay for them by then.`]
    : [];
}

/** More pieces into a delivery that is still open (the same price for an item already on it). */
export async function addLines(tx: Db, a: Actor, id: string, raw: unknown) {
  const c = await lockDelivery(tx, a.clientId, id);
  if (c.status === 'DUE') throw problem(`${c.number} is past its due date. Extend it first, or receive the new pieces as a new delivery.`, 409);
  if (c.status !== 'OPEN') throw problem(`${c.number} is closed. Receive the new pieces as a new delivery.`, 409);
  const supplier = (await tx.supplier.findFirst({ where: { id: c.supplierId } }))!;
  const newProductIds: string[] = [];
  const lines = await checkLines(tx, a, raw, newProductIds);
  for (const l of lines) {
    const had = c.lines.find(x => x.variantId === l.variantId);
    if (had && had.agreedPricePaise !== l.pricePaise) {
      throw problem(`${nameOf(l.v)} is already on ${c.number} at ₹${(had.agreedPricePaise / 100).toLocaleString('en-IN')}. A different price needs a new delivery.`, 409);
    }
    if (!had) await checkSeparate(tx, a.clientId, supplier.id, l.v, supplier.name);
  }
  for (const l of lines) {
    const had = c.lines.find(x => x.variantId === l.variantId);
    const line = had
      ? await tx.consignmentLine.update({ where: { id: had.id }, data: { qtyIn: { increment: l.base } } })
      : await tx.consignmentLine.create({ data: { clientId: a.clientId, consignmentId: c.id, variantId: l.variantId, qtyIn: l.base, agreedPricePaise: l.pricePaise } });
    await move(tx, a, c, l.variantId, c.locationId, l.base, 'SUPPLIER_DELIVERY', l.pricePaise / 100 / factor(l.v.product.soldBy), `More on credit from ${supplier.name} (${c.number})`);
    await tx.consignmentEvent.create({ data: { clientId: a.clientId, consignmentId: c.id, lineId: line.id, variantId: l.variantId, kind: 'RECEIVED', quantity: l.base, locationId: c.locationId, createdBy: a.userId ?? null, actorName: a.name ?? null } });
  }
  await refreshStatus(tx, c.id);
  return { id: c.id, newProductIds };
}
const factor = (soldBy: unknown) => 1 / shown(1, soldBy);

/** The supplier agrees more time: a new due date, and why. The history keeps both dates. */
export async function extend(tx: Db, a: Actor, id: string, input: { dueDate?: unknown; days?: unknown; reason?: unknown }, now = new Date()) {
  const c = await lockDelivery(tx, a.clientId, id);
  if (!PIECES_LEFT_STATES.includes(c.status)) throw problem(`${c.number} has no pieces left with you, so there is nothing to extend.`, 409);
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw problem('Say why the supplier gave more time (for example "agreed on the phone with Ravi").');
  const dueAt = dueFrom({ dueDate: input.dueDate, creditDays: input.days }, 30, now);
  if (dueAt <= now) throw problem('The new due date has passed. Choose a date from today on.');
  if (dueAt.getTime() === c.dueAt.getTime()) throw problem(`${c.number} is already due on ${dateWords(c.dueAt)}.`);
  await tx.consignment.update({ where: { id: c.id }, data: { dueAt } });
  await tx.consignmentEvent.create({
    data: { clientId: a.clientId, consignmentId: c.id, kind: 'EXTENDED', note: `Due date moved from ${dateWords(c.dueAt)} to ${dateWords(dueAt)}: ${reason.slice(0, 300)}`, createdBy: a.userId ?? null, actorName: a.name ?? null }
  });
  await refreshStatus(tx, c.id, now);
  return { id: c.id, warnings: warningsFor(c.receivedAt, dueAt) };
}

/** Received by mistake: allowed only while nothing has happened to it. Its pieces leave stock again. */
export async function cancel(tx: Db, a: Actor, id: string, input: { reason?: unknown }) {
  const c = await lockDelivery(tx, a.clientId, id);
  if (!PIECES_LEFT_STATES.includes(c.status)) throw problem(`${c.number} is ${c.status === 'CANCELLED' ? 'already cancelled' : 'closed'}.`, 409);
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw problem('Say why it is cancelled (for example "entered twice").');
  const happened = await tx.consignmentEvent.count({ where: { consignmentId: c.id, kind: { notIn: ['RECEIVED', 'EXTENDED'] } } });
  const paid = await tx.consignmentPayment.count({ where: { consignmentId: c.id } });
  if (happened || paid) throw problem(`${c.number} already has sales, returns, losses or payments. Settle it instead: give the pieces back or buy them out.`, 409);
  await releaseHolds(tx, c.id);
  for (const l of c.lines) {
    const v = await itemOf(tx, a.clientId, l.variantId);
    await takeOut(tx, a, c, v, l.qtyIn, null, 'RETURN_TO_VENDOR', `Cancelled credit delivery ${c.number}: ${reason.slice(0, 200)}`);
    await tx.consignmentLine.update({ where: { id: l.id }, data: { qtyBack: l.qtyIn } });
  }
  await tx.consignment.update({ where: { id: c.id }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
  await tx.consignmentEvent.create({ data: { clientId: a.clientId, consignmentId: c.id, kind: 'CANCELLED', note: reason.slice(0, 300), createdBy: a.userId ?? null, actorName: a.name ?? null } });
  return { id: c.id };
}

/** Lost or damaged while with the shop: out of stock now, and the shop pays the agreed price for it. */
export async function recordLoss(tx: Db, a: Actor, id: string, input: { variantId?: unknown; quantity?: unknown; kind?: unknown; note?: unknown; storeId?: unknown }) {
  const c = await lockDelivery(tx, a.clientId, id);
  if (!PIECES_LEFT_STATES.includes(c.status)) throw problem(`${c.number} has no pieces left with you.`, 409);
  const kind = String(input.kind ?? 'LOST').toUpperCase();
  if (kind !== 'LOST' && kind !== 'DAMAGED') throw problem('Say whether it was LOST or DAMAGED.');
  const line = c.lines.find(l => l.variantId === String(input.variantId ?? ''));
  if (!line) throw problem(`That item is not on ${c.number}.`, 404);
  const v = await itemOf(tx, a.clientId, line.variantId);
  const base = toBaseQty(input.quantity, v.product.soldBy);
  if (base == null || base <= 0) throw problem('Enter how many, more than 0.');
  if (base > leftOf(line)) throw problem(`Only ${shown(leftOf(line), v.product.soldBy)} of ${nameOf(v)} ${leftOf(line) === 1 ? 'is' : 'are'} left on ${c.number}.`, 409);
  await releaseHolds(tx, c.id);
  const note = String(input.note ?? '').trim().slice(0, 300) || null;
  await takeOut(tx, a, c, v, base, input.storeId ? String(input.storeId) : null, kind === 'DAMAGED' ? 'DAMAGE' : 'MANUAL_ADJUSTMENT', `${kind === 'DAMAGED' ? 'Damaged' : 'Lost'}: on credit from ${c.number}${note ? `: ${note}` : ''}`);
  await tx.consignmentLine.update({ where: { id: line.id }, data: { qtyLost: { increment: base } } });
  await tx.consignmentEvent.create({
    data: { clientId: a.clientId, consignmentId: c.id, lineId: line.id, variantId: line.variantId, kind, quantity: base, amountPaise: owedFor(base, line.agreedPricePaise, v.product.soldBy), note, createdBy: a.userId ?? null, actorName: a.name ?? null }
  });
  await refreshStatus(tx, c.id);
  return { id: c.id };
}

/* ── money ────────────────────────────────────────────────────────────────────────────────────── */

export type PaymentInput = { amount?: unknown; method?: unknown; reference?: unknown; paidOn?: unknown; supplierInvoiceNo?: unknown; gst?: unknown; note?: unknown };

async function addPayment(tx: Db, a: Actor, c: { id: string; number: string }, p: PaymentInput) {
  const amount = toPaise(p.amount);
  if (amount == null || amount <= 0) throw problem('Enter the amount paid, more than ₹0.');
  const { owed, paid } = await moneyOf(tx, c.id);
  const balance = owed - paid;
  if (amount > balance) {
    throw problem(balance > 0
      ? `Only ₹${(balance / 100).toLocaleString('en-IN')} is owed on ${c.number} now (for what sold, was lost or bought out). Paying more than owed is not allowed.`
      : `Nothing is owed on ${c.number} now. Money is owed only for pieces sold, lost or bought out.`, 409);
  }
  const gst = p.gst == null || String(p.gst).trim() === '' ? null : toPaise(p.gst);
  if (p.gst != null && String(p.gst).trim() !== '' && gst == null) throw problem('The GST amount is in rupees, like 450.50.');
  const paidAt = p.paidOn ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(p.paidOn)) ? `${p.paidOn}T12:00:00+05:30` : String(p.paidOn)) : new Date();
  if (Number.isNaN(paidAt.getTime())) throw problem('The payment date is a date like 2027-02-28.');
  if (paidAt.getTime() > Date.now() + 86_400_000) throw problem('The payment date is in the future.');
  return tx.consignmentPayment.create({
    data: {
      clientId: a.clientId, consignmentId: c.id, amountPaise: amount, paidAt,
      method: p.method ? String(p.method).trim().slice(0, 40) : null, reference: p.reference ? String(p.reference).trim().slice(0, 80) : null,
      supplierInvoiceNo: p.supplierInvoiceNo ? String(p.supplierInvoiceNo).trim().slice(0, 60) : null, gstPaise: gst,
      note: p.note ? String(p.note).trim().slice(0, 300) : null, createdBy: a.userId ?? null
    }
  });
}

/** A part or full payment to the supplier, never more than is owed so far. */
export async function pay(tx: Db, a: Actor, id: string, p: PaymentInput) {
  const c = await lockDelivery(tx, a.clientId, id);
  if (c.status === 'CANCELLED') throw problem(`${c.number} was cancelled: nothing is owed on it.`, 409);
  await addPayment(tx, a, c, p);
  await refreshStatus(tx, c.id);
  return { id: c.id };
}

export type SettleInput = {
  giveBack?: unknown; buyOut?: unknown; refusedBySupplier?: unknown; payment?: PaymentInput | null;
};
type SettleLine = { variantId?: unknown; quantity?: unknown; storeId?: unknown; reason?: unknown };

/**
 * The end (or a step towards it): for each piece left, give it back or buy it out; pieces the supplier refuses to take
 * back are the shop's (owed). Optionally a payment. Everything in one transaction: all of it happens, or none.
 */
export async function settle(tx: Db, a: Actor, id: string, input: SettleInput) {
  const c = await lockDelivery(tx, a.clientId, id);
  const list = (x: unknown, what: string): SettleLine[] => {
    if (x == null) return [];
    if (!Array.isArray(x)) throw problem(`${what} is a list of { variantId, quantity }.`);
    return x as SettleLine[];
  };
  const giveBack = list(input.giveBack, 'giveBack'), buyOut = list(input.buyOut, 'buyOut'), refused = list(input.refusedBySupplier, 'refusedBySupplier');
  const piecesAsked = giveBack.length + buyOut.length + refused.length;
  if (!piecesAsked && !input.payment) throw problem('Say what happens to the pieces left (give back or buy out), or record a payment.');
  if (c.status === 'CANCELLED') throw problem(`${c.number} was cancelled.`, 409);
  if (piecesAsked && !PIECES_LEFT_STATES.includes(c.status)) throw problem(`${c.number} has no pieces left with you${c.status === 'TO_PAY' ? ': only the payment is still to do' : ''}.`, 409);

  // How much of each item is asked for in total, checked against what is left before anything moves.
  const asked = new Map<string, number>();
  const plan: { kind: 'GIVEN_BACK' | 'BOUGHT_OUT' | 'REFUSED_BY_SUPPLIER'; line: typeof c.lines[number]; base: number; storeId: string | null; reason: string | null; v: Awaited<ReturnType<typeof itemOf>> }[] = [];
  for (const [kind, rows] of [['GIVEN_BACK', giveBack], ['BOUGHT_OUT', buyOut], ['REFUSED_BY_SUPPLIER', refused]] as const) {
    for (const r of rows) {
      const line = c.lines.find(l => l.variantId === String(r?.variantId ?? ''));
      if (!line) throw problem(`That item is not on ${c.number}.`, 404);
      const v = await itemOf(tx, a.clientId, line.variantId);
      const base = toBaseQty(r?.quantity, v.product.soldBy);
      if (base == null || base <= 0) throw problem(`Enter how many of ${nameOf(v)}, more than 0.`);
      const reason = kind === 'REFUSED_BY_SUPPLIER' ? String(r?.reason ?? '').trim().slice(0, 300) : null;
      if (kind === 'REFUSED_BY_SUPPLIER' && !reason) throw problem(`Say why the supplier would not take back ${nameOf(v)} (for example "stain on the pallu").`);
      asked.set(line.id, (asked.get(line.id) ?? 0) + base);
      plan.push({ kind, line, base, storeId: r?.storeId ? String(r.storeId) : null, reason, v });
    }
  }
  for (const [lineId, n] of asked) {
    const line = c.lines.find(l => l.id === lineId)!;
    if (n > leftOf(line)) {
      const v = plan.find(p => p.line.id === lineId)!.v;
      throw problem(`Only ${shown(leftOf(line), v.product.soldBy)} of ${nameOf(v)} ${leftOf(line) === 1 ? 'is' : 'are'} left on ${c.number}; ${shown(n, v.product.soldBy)} asked for.`, 409);
    }
  }

  await releaseHolds(tx, c.id);
  for (const p of plan) {
    if (p.kind === 'GIVEN_BACK') {
      await takeOut(tx, a, c, p.v, p.base, p.storeId, 'RETURN_TO_VENDOR', `Given back to the supplier (${c.number})`);
      await tx.consignmentLine.update({ where: { id: p.line.id }, data: { qtyBack: { increment: p.base } } });
    } else {
      // Bought out, or refused at return: they stay, the shop's own now, at the agreed price.
      await tx.consignmentLine.update({ where: { id: p.line.id }, data: { qtyBought: { increment: p.base } } });
    }
    await tx.consignmentEvent.create({
      data: {
        clientId: a.clientId, consignmentId: c.id, lineId: p.line.id, variantId: p.line.variantId, kind: p.kind, quantity: p.base,
        amountPaise: p.kind === 'GIVEN_BACK' ? 0 : owedFor(p.base, p.line.agreedPricePaise, p.v.product.soldBy),
        locationId: p.storeId, note: p.reason, createdBy: a.userId ?? null, actorName: a.name ?? null
      }
    });
  }
  if (input.payment) await addPayment(tx, a, c, input.payment);
  const status = await refreshStatus(tx, c.id);
  return { id: c.id, status };
}

/** For a supplier, a product or an item about to be removed: refused while credit is open (§5 case 20). */
export async function refuseIfOnCredit(tx: Db, clientId: string, where: { supplierId?: string; variantIds?: string[] }) {
  if (where.supplierId) {
    const live = await tx.consignment.findFirst({ where: { clientId, supplierId: where.supplierId, status: { in: LIVE_STATES } }, select: { number: true, status: true } });
    if (live) throw problem(`This supplier still has credit delivery ${live.number} ${live.status === 'TO_PAY' ? 'to pay' : 'open'}. Settle it first.`, 409);
    return;
  }
  if (!where.variantIds?.length) return;
  const lines = await tx.consignmentLine.findMany({
    where: { clientId, variantId: { in: where.variantIds }, consignment: { status: { in: PIECES_LEFT_STATES } } },
    include: { consignment: { select: { number: true } } }
  });
  const open = lines.find(l => leftOf(l) > 0);
  if (open) throw problem(`This item has pieces on credit from a supplier (${open.consignment.number}). Give them back or buy them out first.`, 409);
}

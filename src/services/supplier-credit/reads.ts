import { prisma } from '../../lib/prisma';
import { factorOf } from '../../lib/units';
import {
  Actor, DUE_SOON_DAYS, termsFrom, GST_MONTHS, LIVE_STATES, PIECES_LEFT_STATES, STATUS_WORDS, TERMS_WORDS, addMonths, dateWords,
  daysLeft, leftOf, masked, owedFor, problem, rupees, shown
} from './rules';
import { lockDelivery, refreshStatus } from './status';

/**
 * Reading credit deliveries, the supplier summary, who bought what, the statement, and the supplier's terms.
 * Money comes out in rupees (2 decimals), quantities in the unit people see (pieces, metres).
 */

/** Past due with pieces left -> DUE (and held). Run for a shop before it is read, and by the scheduler for all. */
export async function sweepDue(clientId?: string, now = new Date()) {
  const due = await prisma.consignment.findMany({
    where: { status: 'OPEN', dueAt: { lte: now }, ...(clientId ? { clientId } : {}) }, select: { id: true }, take: 500
  });
  for (const c of due) {
    await prisma.$transaction(async tx => {
      const row = await tx.consignment.findUnique({ where: { id: c.id }, select: { clientId: true } });
      if (!row) return;
      await lockDelivery(tx, row.clientId, c.id);
      await refreshStatus(tx, c.id, now);
    }, { timeout: 60_000, maxWait: 20_000 });
  }
  return due.length;
}

const include = {
  lines: true, payments: { orderBy: { paidAt: 'asc' as const } }
};
/** The database to read: the caller's transaction (a write's answer, before it commits), or the shared client. */
type R = any;
type Full = NonNullable<Awaited<ReturnType<typeof fetchOne>>>;
const fetchOne = (clientId: string, id: string, db: R = prisma) => (db as typeof prisma).consignment.findFirst({ where: { id, clientId }, include });

async function itemsFor(variantIds: string[], db: R = prisma) {
  const vs = await (db as typeof prisma).productVariant.findMany({
    where: { id: { in: variantIds } },
    include: { product: { select: { id: true, title: true, soldBy: true, basePrice: true } }, stocks: { include: { location: { select: { id: true, name: true } } } } }
  });
  return new Map(vs.map(v => [v.id, v]));
}

/** One delivery as screens and the boutique app see it. */
export async function deliveryView(c: Full, opts: { history?: boolean } = {}, now = new Date(), db: R = prisma) {
  const d = db as typeof prisma;
  // One after another: a transaction answers one query at a time.
  const items = await itemsFor(c.lines.map(l => l.variantId), db);
  const supplier = await d.supplier.findFirst({ where: { id: c.supplierId }, select: { id: true, name: true, phone: true, gstin: true } });
  const store = await d.stockLocation.findFirst({ where: { id: c.locationId }, select: { id: true, name: true } });
  const money = await d.consignmentEvent.aggregate({ where: { consignmentId: c.id }, _sum: { amountPaise: true } });
  const history = opts.history ? await d.consignmentEvent.findMany({ where: { consignmentId: c.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }) : null;
  const owed = money._sum.amountPaise ?? 0;
  const paid = c.payments.reduce((n, p) => n + p.amountPaise, 0);
  const totals = { in: 0, sold: 0, givenBack: 0, boughtOut: 0, lostOrDamaged: 0, left: 0 };
  const byStore = new Map<string, { storeId: string; name: string; items: { itemCode: string | null; sku: string; name: string; quantity: number }[] }>();
  let valueLeftPaise = 0;
  const lines = c.lines.map(l => {
    const v: any = items.get(l.variantId);
    const soldBy = v?.product.soldBy ?? 'PIECE';
    const left = Math.max(0, leftOf(l));
    // Pieces are counted, not money: every line's own unit (2.5 m and 3 pieces are not added together in "left").
    totals.in += l.qtyIn; totals.sold += l.qtySold; totals.givenBack += l.qtyBack; totals.boughtOut += l.qtyBought; totals.lostOrDamaged += l.qtyLost; totals.left += left;
    valueLeftPaise += owedFor(left, l.agreedPricePaise, soldBy);
    // Where the pieces left are, store by store, so they can be fetched before giving them back (§5 case 24).
    let still = left;
    for (const s of (v?.stocks ?? []).slice().sort((a: any, b: any) => b.quantity - a.quantity)) {
      if (still <= 0) break;
      const here = Math.min(still, Math.max(0, s.quantity));
      if (!here) continue;
      still -= here;
      const row = byStore.get(s.locationId) ?? { storeId: s.locationId as string, name: (s.location?.name ?? '') as string, items: [] as { itemCode: string | null; sku: string; name: string; quantity: number }[] };
      row.items.push({ itemCode: v.boutiqueRef ?? null, sku: v.sku, name: v.product.title, quantity: shown(here, soldBy) });
      byStore.set(s.locationId, row);
    }
    const sellingPaise = v ? Math.round(Number(v.sellingPrice ?? v.product.basePrice ?? 0) * 100 * factorOf(soldBy)) : null;
    return {
      variantId: l.variantId, itemCode: v?.boutiqueRef ?? null, sku: v?.sku ?? null, name: v?.product.title ?? null, colour: v?.colorName ?? null, size: v?.size ?? null,
      unit: soldBy, in: shown(l.qtyIn, soldBy), sold: shown(l.qtySold, soldBy), givenBack: shown(l.qtyBack, soldBy), boughtOut: shown(l.qtyBought, soldBy),
      lostOrDamaged: shown(l.qtyLost, soldBy), left: shown(left, soldBy),
      agreedPrice: rupees(l.agreedPricePaise), sellingPrice: rupees(sellingPaise),
      // Selling below the agreed price is allowed, and said (§5 case 9).
      lossEach: sellingPaise != null && sellingPaise < l.agreedPricePaise ? rupees(l.agreedPricePaise - sellingPaise) : null,
      owedSoFar: rupees(owedFor(l.qtySold + l.qtyLost + l.qtyBought, l.agreedPricePaise, soldBy))
    };
  });
  const dl = daysLeft(c.dueAt, now);
  const deemed = addMonths(c.receivedAt, GST_MONTHS);
  const piecesLeft = totals.left > 0 && PIECES_LEFT_STATES.includes(c.status);
  return {
    id: c.id, number: c.number, status: c.status, statusWords: STATUS_WORDS[c.status] ?? c.status,
    supplier, store, challanNo: c.challanNo, notes: c.notes, receivedAt: c.receivedAt, dueAt: c.dueAt,
    // Overdue from the moment the due time passes (not from the next whole day).
    daysLeft: piecesLeft ? dl : null, dueSoon: piecesLeft && c.dueAt > now && dl <= DUE_SOON_DAYS, overdue: piecesLeft && c.dueAt <= now, holdOnDue: c.holdOnDue,
    gst: {
      countsAsBoughtOn: deemed,
      // §5 case 29: six months on, pieces neither sold nor given back count as supplied for GST.
      warning: piecesLeft && now >= deemed ? `More than ${GST_MONTHS} months since these came: for GST the pieces still here count as bought. Give them back or pay for them.` : null
    },
    lines,
    piecesLeftNote: totals.left > 0 ? null : 'Nothing left with you.',
    money: { owed: rupees(owed), paid: rupees(paid), balance: rupees(owed - paid), valueLeftAtAgreedPrice: rupees(valueLeftPaise) },
    leftByStore: [...byStore.values()],
    payments: c.payments.map(p => ({ id: p.id, amount: rupees(p.amountPaise), paidAt: p.paidAt, method: p.method, reference: p.reference, supplierInvoiceNo: p.supplierInvoiceNo, gst: rupees(p.gstPaise), note: p.note })),
    ...(history ? { history: history.map(e => eventView(e, items.get(e.variantId ?? '') as any)) } : {})
  };
}

const KIND_WORDS: Record<string, string> = {
  RECEIVED: 'Received', SOLD: 'Sold', USED: 'Used for a stitching order', SALE_REVERSED: 'Returned by the customer', USE_REVERSED: 'Came back unused',
  GIVEN_BACK: 'Given back', BOUGHT_OUT: 'Bought out', REFUSED_BY_SUPPLIER: 'Supplier refused it back', LOST: 'Lost', DAMAGED: 'Damaged',
  FOUND: 'Found again', SURPLUS: 'More turned up than recorded', RETURNED_AFTER_SETTLE: 'Returned after settling (the shop\'s own now)',
  EXTENDED: 'Due date moved', CANCELLED: 'Cancelled'
};
function eventView(e: any, v?: { boutiqueRef: string | null; sku: string; product: { title: string; soldBy: string | null } }) {
  const soldBy = v?.product.soldBy ?? 'PIECE';
  return {
    id: e.id, at: e.createdAt, kind: e.kind, words: KIND_WORDS[e.kind] ?? e.kind,
    itemCode: v?.boutiqueRef ?? null, sku: v?.sku ?? null, name: v?.product.title ?? null,
    quantity: e.quantity ? shown(e.quantity, soldBy) : null, owedChange: rupees(e.amountPaise),
    orderNumber: e.orderNumber, channel: e.channel, customer: e.customerId || e.customerName ? { id: e.customerId, name: e.customerName } : null,
    note: e.note, by: e.actorName ?? null
  };
}

export async function getDelivery(a: Actor, id: string, db: R = prisma) {
  if (db === prisma) await sweepDue(a.clientId);
  const c = await fetchOne(a.clientId, id, db);
  if (!c) throw problem('That credit delivery is not in this shop.', 404);
  return deliveryView(c, { history: true }, new Date(), db);
}

/** Deliveries, newest first, filtered: status (or "live"), supplier, due before a date. */
export async function listDeliveries(a: Actor, q: { status?: unknown; supplierId?: unknown; dueBefore?: unknown; page?: unknown; limit?: unknown }) {
  await sweepDue(a.clientId);
  const status = String(q.status ?? '').toUpperCase();
  if (status && status !== 'LIVE' && !STATUS_WORDS[status]) throw problem('status is OPEN, DUE, TO_PAY, SETTLED, CANCELLED or LIVE.');
  const dueBefore = q.dueBefore ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(q.dueBefore)) ? `${q.dueBefore}T23:59:59.999+05:30` : String(q.dueBefore)) : null;
  if (dueBefore && Number.isNaN(dueBefore.getTime())) throw problem('dueBefore is a date like 2027-02-28.');
  const limit = Math.min(100, Math.max(1, Number(q.limit) || 20)), page = Math.max(1, Number(q.page) || 1);
  const where = {
    clientId: a.clientId,
    ...(status === 'LIVE' ? { status: { in: LIVE_STATES } } : status ? { status } : {}),
    ...(q.supplierId ? { supplierId: String(q.supplierId) } : {}),
    ...(dueBefore ? { dueAt: { lte: dueBefore } } : {})
  };
  const [rows, total] = await Promise.all([
    prisma.consignment.findMany({ where, include, orderBy: [{ dueAt: 'asc' }, { createdAt: 'desc' }], skip: (page - 1) * limit, take: limit }),
    prisma.consignment.count({ where })
  ]);
  return { deliveries: await Promise.all(rows.map(r => deliveryView(r))), page, limit, total, totalPages: Math.ceil(total / limit) };
}

/** Who bought each piece of a delivery: order, date, channel, customer (phone masked), price paid, owed for it. */
export async function salesOf(a: Actor, id: string) {
  const c = await prisma.consignment.findFirst({ where: { id, clientId: a.clientId }, include: { lines: true } });
  if (!c) throw problem('That credit delivery is not in this shop.', 404);
  return { number: c.number, sales: await soldRows({ consignmentId: c.id, clientId: a.clientId }) };
}

async function soldRows(where: { consignmentId?: string; clientId: string; customerId?: string }) {
  const evs = await prisma.consignmentEvent.findMany({ where: { ...where, kind: { in: ['SOLD', 'USED'] } }, include: { consignment: { select: { number: true, supplierId: true } } }, orderBy: { createdAt: 'desc' } });
  const [items, customers, suppliers] = await Promise.all([
    itemsFor([...new Set(evs.map(e => e.variantId!).filter(Boolean))]),
    prisma.customer.findMany({ where: { id: { in: [...new Set(evs.map(e => e.customerId!).filter(Boolean))] } }, select: { id: true, phone: true, externalCustomerId: true, customerCode: true } }),
    prisma.supplier.findMany({ where: { id: { in: [...new Set(evs.map(e => e.consignment.supplierId))] } }, select: { id: true, name: true } })
  ]);
  const cust = new Map(customers.map(c => [c.id, c])), sup = new Map(suppliers.map(s => [s.id, s.name]));
  return evs.map(e => {
    const v: any = items.get(e.variantId ?? '');
    const soldBy = v?.product.soldBy ?? 'PIECE';
    const c = e.customerId ? cust.get(e.customerId) : null;
    const line = e.quantity - e.reversedQty;
    return {
      at: e.createdAt, kind: e.kind, deliveryNumber: e.consignment.number, supplier: { id: e.consignment.supplierId, name: sup.get(e.consignment.supplierId) ?? null },
      itemCode: v?.boutiqueRef ?? null, sku: v?.sku ?? null, name: v?.product.title ?? null,
      quantity: shown(e.quantity, soldBy), returned: shown(e.reversedQty, soldBy), stillSold: shown(line, soldBy),
      orderNumber: e.orderNumber, channel: e.channel, salePrice: rupees(e.salePricePaise), owed: rupees(e.amountPaise),
      customer: e.customerId || e.customerName ? { id: e.customerId, code: c?.customerCode ?? null, name: e.customerName, phone: masked(c?.phone) } : null
    };
  });
}

/** A customer's credit pieces: "From Ravi Silks (on credit)" on their purchases (§6). */
export async function customerPurchases(a: Actor, customerId: string) {
  const c = await prisma.customer.findFirst({ where: { id: customerId, clientId: a.clientId }, select: { id: true } });
  if (!c) throw problem('That customer is not in this shop.', 404);
  const rows = await soldRows({ clientId: a.clientId, customerId });
  return { purchases: rows.map(r => ({ ...r, label: `From ${r.supplier.name ?? 'a supplier'} (on credit)` })) };
}

/** The statement for the supplier (and the return note): what came, sold (to whom), back, lost, owed, paid. */
export async function statementOf(a: Actor, id: string) {
  const d = await getDelivery(a, id);
  const settings = await prisma.clientSettings.findUnique({ where: { clientId: a.clientId }, select: { businessName: true } });
  const history: any[] = (d as any).history ?? [];
  return {
    shop: settings?.businessName ?? null, number: d.number, supplier: d.supplier, challanNo: d.challanNo,
    receivedOn: dateWords(d.receivedAt), dueOn: dateWords(d.dueAt), status: d.statusWords,
    lines: d.lines.map(l => ({ name: l.name, sku: l.sku, unit: l.unit, in: l.in, sold: l.sold, givenBack: l.givenBack, boughtOut: l.boughtOut, lostOrDamaged: l.lostOrDamaged, left: l.left, agreedPrice: l.agreedPrice, owed: l.owedSoFar })),
    money: d.money, payments: d.payments,
    // The return note: what went back, when.
    returnNote: history.filter(h => h.kind === 'GIVEN_BACK').map(h => ({ at: h.at, name: h.name, sku: h.sku, quantity: h.quantity })),
    refused: history.filter(h => h.kind === 'REFUSED_BY_SUPPLIER').map(h => ({ name: h.name, quantity: h.quantity, reason: h.note }))
  };
}

/** A supplier's credit at a glance: pieces with us, sold, given back, owed, paid, next due, sell-through. */
export async function supplierCredit(a: Actor, supplierId: string) {
  await sweepDue(a.clientId);
  const s = await prisma.supplier.findFirst({ where: { id: supplierId, clientId: a.clientId } });
  if (!s) throw problem('That supplier is not in this shop.', 404);
  const cs = await prisma.consignment.findMany({ where: { clientId: a.clientId, supplierId, status: { not: 'CANCELLED' } }, include: { lines: true, payments: true } });
  const ids = cs.map(c => c.id);
  const owedAgg = ids.length ? await prisma.consignmentEvent.aggregate({ where: { consignmentId: { in: ids } }, _sum: { amountPaise: true } }) : { _sum: { amountPaise: 0 } };
  const owed = owedAgg._sum.amountPaise ?? 0, paid = cs.reduce((n, c) => n + c.payments.reduce((m, p) => m + p.amountPaise, 0), 0);
  const items = await itemsFor([...new Set(cs.flatMap(c => c.lines.map(l => l.variantId)))]);
  let piecesIn = 0, sold = 0, back = 0, left = 0, valueLeft = 0, valueIn = 0, valueSold = 0;
  // Pieces and metres apart (30 Nov 2026): "14 with you" made of 10 sarees and 4 m of cloth told the owner nothing.
  const split = { withUs: { pieces: 0, metres: 0 }, sold: { pieces: 0, metres: 0 } };
  for (const c of cs) for (const l of c.lines) {
    const soldBy = (items.get(l.variantId) as any)?.product.soldBy ?? 'PIECE';
    piecesIn += shown(l.qtyIn, soldBy); sold += shown(l.qtySold, soldBy); back += shown(l.qtyBack, soldBy);
    const lf = PIECES_LEFT_STATES.includes(c.status) ? Math.max(0, leftOf(l)) : 0;
    left += shown(lf, soldBy); valueLeft += owedFor(lf, l.agreedPricePaise, soldBy);
    valueIn += owedFor(l.qtyIn, l.agreedPricePaise, soldBy); valueSold += owedFor(l.qtySold, l.agreedPricePaise, soldBy);
    const k = soldBy === 'PIECE' ? 'pieces' : 'metres';
    split.withUs[k] += shown(lf, soldBy); split.sold[k] += shown(l.qtySold, soldBy);
  }
  const next = cs.filter(c => PIECES_LEFT_STATES.includes(c.status)).sort((x, y) => x.dueAt.getTime() - y.dueAt.getTime())[0];
  return {
    supplier: { id: s.id, name: s.name }, buyingTerms: s.buyingTerms, buyingTermsWords: TERMS_WORDS[s.buyingTerms] ?? s.buyingTerms, creditDays: s.creditDays,
    deliveries: { open: cs.filter(c => c.status === 'OPEN').length, due: cs.filter(c => c.status === 'DUE').length, toPay: cs.filter(c => c.status === 'TO_PAY').length, settled: cs.filter(c => c.status === 'SETTLED').length },
    withUs: round2(left), sold: round2(sold), givenBack: round2(back), received: round2(piecesIn),
    withUsSplit: { pieces: round2(split.withUs.pieces), metres: round2(split.withUs.metres) },
    soldSplit: { pieces: round2(split.sold.pieces), metres: round2(split.sold.metres) },
    // By value at the agreed price, so pieces and metres can be one percentage (the same as by count when one kind).
    sellThroughPercent: valueIn ? Math.round((valueSold / valueIn) * 100) : (piecesIn ? Math.round((sold / piecesIn) * 100) : null),
    money: { owed: rupees(owed), paid: rupees(paid), balance: rupees(owed - paid), valueWithUsAtAgreedPrice: rupees(valueLeft) },
    nextDue: next ? { id: next.id, number: next.number, dueAt: next.dueAt, daysLeft: daysLeft(next.dueAt) } : null
  };
}
const round2 = (n: number) => Math.round(n * 100) / 100;

/** The whole shop: pieces on credit from suppliers (never counted as the shop's own money), owed, due soon (§5 case 31). */
export async function shopSummary(a: Actor) {
  await sweepDue(a.clientId);
  const cs = await prisma.consignment.findMany({ where: { clientId: a.clientId, status: { in: LIVE_STATES } }, include: { lines: true, payments: true } });
  const ids = cs.map(c => c.id);
  const owedAgg = ids.length ? await prisma.consignmentEvent.aggregate({ where: { consignmentId: { in: ids } }, _sum: { amountPaise: true } }) : { _sum: { amountPaise: 0 } };
  const items = await itemsFor([...new Set(cs.flatMap(c => c.lines.map(l => l.variantId)))]);
  let pieces = 0, value = 0;
  for (const c of cs) for (const l of c.lines) {
    if (!PIECES_LEFT_STATES.includes(c.status)) continue;
    const soldBy = (items.get(l.variantId) as any)?.product.soldBy ?? 'PIECE';
    const lf = Math.max(0, leftOf(l));
    pieces += shown(lf, soldBy); value += owedFor(lf, l.agreedPricePaise, soldBy);
  }
  const paid = cs.reduce((n, c) => n + c.payments.reduce((m, p) => m + p.amountPaise, 0), 0);
  const open = cs.filter(c => PIECES_LEFT_STATES.includes(c.status));
  return {
    onCredit: { pieces: round2(pieces), valueAtAgreedPrice: rupees(value), note: 'The suppliers\' pieces: not counted in your stock value.' },
    owedToSuppliers: rupees((owedAgg._sum.amountPaise ?? 0) - paid),
    dueSoon: open.filter(c => c.dueAt > new Date() && daysLeft(c.dueAt) <= DUE_SOON_DAYS).length,
    due: cs.filter(c => c.status === 'DUE').length
  };
}

/** Prepaid, or On credit (sale or return), and the usual credit period. */
export async function setTerms(a: Actor, supplierId: string, input: { buyingTerms?: unknown; creditDays?: unknown }) {
  const s = await prisma.supplier.findFirst({ where: { id: supplierId, clientId: a.clientId } });
  if (!s) throw problem('That supplier is not in this shop.', 404);
  const data = termsFrom(input);
  if (!Object.keys(data).length) throw problem('Send buyingTerms (PREPAID or ON_CREDIT) and/or creditDays.');
  const updated = await prisma.supplier.update({ where: { id: s.id }, data });
  const open = await prisma.consignment.count({ where: { clientId: a.clientId, supplierId, status: { in: LIVE_STATES } } });
  return {
    supplierId: s.id, buyingTerms: updated.buyingTerms, buyingTermsWords: TERMS_WORDS[updated.buyingTerms], creditDays: updated.creditDays,
    note: updated.buyingTerms === 'PREPAID' && open ? `${open} credit ${open === 1 ? 'delivery is' : 'deliveries are'} still open with ${s.name}: they carry on until settled. New pieces from them are bought with purchase orders.` : null
  };
}

/** For the boutique app: what happened to credit deliveries, oldest first, after a cursor (2 minutes behind, like /changes). */
const SETTLE_SECONDS = 120;
export async function changesAfter(a: Actor, q: { after?: unknown; limit?: unknown }) {
  const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
  let afterAt: Date | null = null, afterId = '';
  if (q.after) {
    const [at, idPart] = String(q.after).split('_');
    afterAt = new Date(at); afterId = idPart ?? '';
    if (Number.isNaN(afterAt.getTime())) throw problem('after is the "next" value from the last answer.');
  }
  const rows = await prisma.consignmentEvent.findMany({
    where: {
      clientId: a.clientId, createdAt: { lte: new Date(Date.now() - SETTLE_SECONDS * 1000), ...(afterAt ? { gte: afterAt } : {}) },
      ...(afterAt ? { NOT: { createdAt: afterAt, id: { lte: afterId } } } : {})
    },
    include: { consignment: { select: { number: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: limit + 1
  });
  const page = rows.slice(0, limit);
  const items = await itemsFor([...new Set(page.map(e => e.variantId!).filter(Boolean))]);
  const last = page[page.length - 1];
  return {
    changes: page.map(e => ({ deliveryId: e.consignmentId, deliveryNumber: e.consignment.number, ...eventView(e, items.get(e.variantId ?? '') as any) })),
    next: last ? `${last.createdAt.toISOString()}_${last.id}` : (q.after ? String(q.after) : null), hasMore: rows.length > limit, settleSeconds: SETTLE_SECONDS
  };
}

import { factorOf } from '../../lib/units';
import { Db, PIECES_LEFT_STATES, leftOf, owedFor, problem, shown, unitWord } from './rules';
import { refreshStatus } from './status';

/**
 * Every stock movement of every shop passes through inventoryMutationService.applyMovement -- the till, the online
 * shop, Shopify, a counter return, the boutique app, a count, a write-off. That is the one place a supplier's credit
 * pieces are followed, so no channel can sell one without it being recorded (PLAN-supplier-credit.md §7).
 *
 * Called inside the movement's own transaction, after its ledger row is written, with the variant already locked.
 * A movement of an item that has never been on credit costs one indexed lookup and returns.
 */
export type Movement = {
  clientId: string; variantId: string; locationId: string; reason: string; quantityDelta: number;
  referenceType?: string | null; referenceId?: string | null; transactionId: string; createdBy?: string | null;
  boutique?: { kind: string; orderRef?: string | null; actorName?: string | null } | null;
  product: { title: string; soldBy: string | null };
  sku?: string | null;
};

/** Stock coming in as the shop's OWN: refused into an item that holds a supplier's credit pieces (§3). */
const OWN_STOCK_IN = new Set(['PURCHASE', 'PURCHASE_RECEIPT', 'SUPPLIER_DELIVERY', 'INITIAL_STOCK']);
/** The boutique app's "used for a stitching order" and its return. */
const USE_KINDS = new Set(['ISSUE', 'CONSUME', 'CONSUMPTION']);
const UNUSE_KINDS = new Set(['RETURN_UNUSED', 'RETURN']);

type LineRow = Awaited<ReturnType<typeof linesOf>>[number];
async function linesOf(tx: Db, clientId: string, variantId: string) {
  return tx.consignmentLine.findMany({
    where: { clientId, variantId },
    include: { consignment: { select: { id: true, number: true, status: true, dueAt: true, createdAt: true, supplierId: true } } }
  });
}

export async function onStockMovement(tx: Db, m: Movement) {
  // Our own movements (receiving, giving back, a recorded loss) are written by the service itself.
  if (m.referenceType === 'CONSIGNMENT' || m.quantityDelta === 0 || m.reason === 'TRANSFER' || m.reason === 'SHELF_MOVE') return;
  const lines = await linesOf(tx, m.clientId, m.variantId);
  if (!lines.length) return;
  // Pieces still with the shop, the delivery due soonest first: a sale uses those up first, so fewer go back late.
  const open = lines
    .filter(l => PIECES_LEFT_STATES.includes(l.consignment.status) && leftOf(l) > 0)
    .sort((a, b) => a.consignment.dueAt.getTime() - b.consignment.dueAt.getTime() || a.consignment.createdAt.getTime() - b.consignment.createdAt.getTime());

  if (m.quantityDelta > 0) return comingIn(tx, m, lines, open);
  return goingOut(tx, m, open);
}

/* ── out: sold, used, damaged, lost, given back ───────────────────────────────────────────────── */

async function goingOut(tx: Db, m: Movement, open: LineRow[]) {
  if (!open.length) return;   // none of the supplier's pieces are left: the shop's own (bought out) or oversold
  const kind = m.reason === 'SALE' ? 'SOLD'
    : m.reason === 'DAMAGE' ? 'DAMAGED'
    : m.reason === 'RETURN_TO_VENDOR' ? 'GIVEN_BACK'
    : m.boutique && USE_KINDS.has(m.boutique.kind) ? 'USED'
    : 'LOST';
  const sale = kind === 'SOLD' ? await saleOf(tx, m) : null;
  let need = -m.quantityDelta;
  const touched = new Set<string>();
  for (const line of open) {
    if (need <= 0) break;
    const part = Math.min(need, leftOf(line));
    need -= part;
    const amount = kind === 'GIVEN_BACK' ? 0 : owedFor(part, line.agreedPricePaise, m.product.soldBy);
    await tx.consignmentEvent.create({
      data: {
        clientId: m.clientId, consignmentId: line.consignmentId, lineId: line.id, variantId: m.variantId, kind, quantity: part, amountPaise: amount,
        transactionId: m.transactionId, locationId: m.locationId, createdBy: m.createdBy ?? null,
        actorName: m.boutique?.actorName?.slice(0, 80) ?? null,
        ...(sale ?? {}),
        ...(kind === 'USED' ? { orderNumber: m.boutique?.orderRef ?? null, channel: 'BOUTIQUE', note: 'Used for a stitching order' } : {}),
        ...(kind === 'LOST' ? { note: noteFor(m.reason) } : {})
      }
    });
    const field = kind === 'SOLD' || kind === 'USED' ? 'qtySold' : kind === 'GIVEN_BACK' ? 'qtyBack' : 'qtyLost';
    await tx.consignmentLine.update({ where: { id: line.id }, data: { [field]: { increment: part } } });
    touched.add(line.consignmentId);
  }
  for (const id of touched) await refreshStatus(tx, id);
}

const noteFor = (reason: string) => (
  reason === 'AUDIT_CORRECTION' || reason === 'AUDIT' ? 'Found missing in a stock count'
    : reason === 'SAMPLE' ? 'Taken out as a sample'
    : 'Taken out of stock by hand'
);

/** Who bought it, at what price, through which channel: copied at the moment of the sale. */
async function saleOf(tx: Db, m: Movement) {
  if (m.boutique) return { orderNumber: m.boutique.orderRef ?? null, channel: 'BOUTIQUE' };
  if (m.referenceType !== 'DISPATCH' || !m.referenceId) return { channel: m.referenceType ?? null };
  const item = await tx.dispatchItem.findFirst({
    where: { dispatchId: m.referenceId, salesOrderItem: { variantId: m.variantId } },
    include: { salesOrderItem: { include: { salesOrder: { include: { customer: { select: { id: true, name: true } } } } } } }
  });
  if (!item) return { dispatchId: m.referenceId };
  const soi: any = item.salesOrderItem;
  const order = soi.salesOrder;
  // The price this line actually sold at, per unit people see (per piece, per metre), after its discounts.
  const perBase = soi.quantity > 0 ? (Number(soi.totalPrice) * 100) / soi.quantity : null;
  const factor = factorOf(m.product.soldBy);
  return {
    dispatchId: m.referenceId, salesOrderId: order.id, orderNumber: order.orderNumber, channel: order.sourceSystem ?? 'INVENTORY',
    customerId: order.customer?.id ?? null, customerName: order.customer?.name?.slice(0, 120) ?? null,
    salePricePaise: perBase == null ? null : Math.round(perBase * factor)
  };
}

/* ── in: a customer brings it back, it turns up, or someone tries to add own stock ─────────────── */

async function comingIn(tx: Db, m: Movement, lines: LineRow[], open: LineRow[]) {
  if (m.reason === 'CUSTOMER_RETURN') return reverse(tx, m, ['SOLD'], 'SALE_REVERSED');
  if (m.boutique && UNUSE_KINDS.has(m.boutique.kind)) return reverse(tx, m, ['USED'], 'USE_REVERSED');
  if (OWN_STOCK_IN.has(m.reason)) {
    if (!open.length) return;   // every credit of it is settled: from now on it is the shop's own item
    const sup = await tx.supplier.findFirst({ where: { id: open[0].consignment.supplierId }, select: { name: true } });
    throw problem(`${m.product.title} holds pieces on credit from ${sup?.name ?? 'a supplier'} (${open[0].consignment.number}). Add your own pieces as a separate item, or buy these out first.`, 409);
  }
  // A count or a correction that finds pieces: first the ones recorded as lost come back (nothing owed for them).
  const left = await reverse(tx, m, ['LOST', 'DAMAGED'], 'FOUND');
  if (left > 0 && open.length) {
    // More than were ever lost: never added to the supplier silently. Recorded, so the owner can see it.
    await tx.consignmentEvent.create({
      data: {
        clientId: m.clientId, consignmentId: open[0].consignmentId, lineId: open[0].id, variantId: m.variantId, kind: 'SURPLUS', quantity: left,
        transactionId: m.transactionId, locationId: m.locationId, createdBy: m.createdBy ?? null,
        note: `${shown(left, m.product.soldBy)} ${unitWord(m.product.soldBy, left)} more than recorded turned up. They were not added to the supplier's credit.`
      }
    });
  }
}

/**
 * Undo `kinds` (most fitting first), for up to the quantity that came in. A sale returned before its delivery was
 * settled is owed no more and the piece is the supplier's again; after settlement it is the shop's own piece (already
 * paid for), recorded as such. Returns what was left over.
 */
async function reverse(tx: Db, m: Movement, kinds: string[], as: string) {
  let need = m.quantityDelta;
  // The sale this return is for, when the return says which dispatch it came from.
  let fromDispatches: string[] = [];
  if (m.referenceType === 'SALES_RETURN' && m.referenceId) {
    const items = await tx.salesReturnItem.findMany({
      where: { salesReturnId: m.referenceId, dispatchItem: { salesOrderItem: { variantId: m.variantId } } },
      select: { dispatchItem: { select: { dispatchId: true } } }
    });
    fromDispatches = items.map(i => i.dispatchItem.dispatchId);
  }
  const candidates = await tx.consignmentEvent.findMany({
    where: { clientId: m.clientId, variantId: m.variantId, kind: { in: kinds } },
    include: { consignment: { select: { status: true } } },
    orderBy: { createdAt: 'desc' }
  });
  const ordered = [
    ...candidates.filter(e => e.dispatchId && fromDispatches.includes(e.dispatchId)),
    ...candidates.filter(e => !(e.dispatchId && fromDispatches.includes(e.dispatchId)))
  ].filter(e => e.quantity - e.reversedQty > 0);
  const touched = new Set<string>();
  for (const e of ordered) {
    if (need <= 0) break;
    const part = Math.min(need, e.quantity - e.reversedQty);
    need -= part;
    await tx.consignmentEvent.update({ where: { id: e.id }, data: { reversedQty: { increment: part } } });
    const stillOpen = PIECES_LEFT_STATES.includes(e.consignment.status);
    const line = e.lineId ? await tx.consignmentLine.findUnique({ where: { id: e.lineId } }) : null;
    const amount = stillOpen && line ? -owedFor(part, line.agreedPricePaise, m.product.soldBy) : 0;
    await tx.consignmentEvent.create({
      data: {
        clientId: m.clientId, consignmentId: e.consignmentId, lineId: e.lineId, variantId: m.variantId,
        kind: stillOpen ? as : 'RETURNED_AFTER_SETTLE', quantity: part, amountPaise: amount,
        salesOrderId: e.salesOrderId, orderNumber: e.orderNumber, customerId: e.customerId, customerName: e.customerName, channel: e.channel,
        dispatchId: e.dispatchId, salesReturnId: m.referenceType === 'SALES_RETURN' ? m.referenceId ?? null : null,
        transactionId: m.transactionId, locationId: m.locationId, createdBy: m.createdBy ?? null,
        note: stillOpen ? null : 'Came back after this credit was settled: it is the shop\'s own piece now (already paid for).'
      }
    });
    if (stillOpen && line) {
      const field = kinds.includes('SOLD') || kinds.includes('USED') ? 'qtySold' : 'qtyLost';
      await tx.consignmentLine.update({ where: { id: line.id }, data: { [field]: { decrement: part } } });
      touched.add(e.consignmentId);
    }
  }
  for (const id of touched) await refreshStatus(tx, id);
  return need;
}

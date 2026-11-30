import { Db, leftOf } from './rules';

/**
 * One lock order everywhere: the delivery's items first (as every stock movement does), then the delivery itself.
 * A till sale locks its item and then touches the delivery; settling the same delivery at the same moment would wait
 * the other way round and deadlock. Items in id order, so two settles never cross either.
 */
export async function lockDelivery(tx: Db, clientId: string, id: string) {
  const lines = await tx.consignmentLine.findMany({ where: { consignmentId: id, clientId }, select: { variantId: true }, orderBy: { variantId: 'asc' } });
  for (const l of lines) await tx.$queryRaw`SELECT id FROM inventory_product_variants WHERE id = ${l.variantId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM consignments WHERE id = ${id} AND client_id = ${clientId} FOR UPDATE`;
}

/**
 * A delivery's status from what is left and what is owed, and its pieces kept off sale once it is past due.
 * Called after anything changes a delivery, inside the same transaction.
 */
export async function refreshStatus(tx: Db, consignmentId: string, now = new Date()) {
  const c = await tx.consignment.findUnique({ where: { id: consignmentId }, include: { lines: true } });
  if (!c || c.status === 'CANCELLED') return c?.status ?? null;
  const left = c.lines.reduce((n, l) => n + Math.max(0, leftOf(l)), 0);
  const { owed, paid } = await moneyOf(tx, consignmentId);
  const status = left > 0 ? (c.dueAt <= now ? 'DUE' : 'OPEN') : (owed - paid > 0 ? 'TO_PAY' : 'SETTLED');
  if (status !== c.status) {
    await tx.consignment.update({
      where: { id: c.id },
      data: { status, settledAt: status === 'SETTLED' ? (c.settledAt ?? now) : null }
    });
  }
  await syncHolds(tx, c.id, status === 'DUE' && c.holdOnDue);
  return status;
}

/** What the shop owes on a delivery (sold, used, lost, bought out) and what it has paid, in paise. */
export async function moneyOf(tx: Db, consignmentId: string) {
  const [ev, pay] = await Promise.all([
    tx.consignmentEvent.aggregate({ where: { consignmentId }, _sum: { amountPaise: true } }),
    tx.consignmentPayment.aggregate({ where: { consignmentId }, _sum: { amountPaise: true } })
  ]);
  return { owed: ev._sum.amountPaise ?? 0, paid: pay._sum.amountPaise ?? 0 };
}

/**
 * Past the due date the supplier's pieces are kept off sale everywhere (the till, the online shop, Shopify, the
 * boutique app all read free stock = quantity - held). Held per store, at most what is free there (pieces already held
 * for a customer's order stay with that order). Every call lets go of the old holds first and takes them again from
 * what is left now, so the hold always equals the pieces left and never drifts.
 */
export async function syncHolds(tx: Db, consignmentId: string, hold: boolean) {
  const lines = await tx.consignmentLine.findMany({ where: { consignmentId } });
  for (const line of lines) {
    const old = await tx.consignmentHold.findMany({ where: { lineId: line.id } });
    const wantAny = hold && leftOf(line) > 0;
    if (!old.length && !wantAny) continue;
    // The variant first, like every stock writer, so a sale cannot slip between the release and the new hold.
    await tx.$queryRaw`SELECT id FROM inventory_product_variants WHERE id = ${line.variantId} FOR UPDATE`;
    for (const h of old) {
      await tx.$executeRaw`UPDATE inventory_stocks SET reserved_qty = GREATEST(0, reserved_qty - ${h.quantity}), updated_at = now()
        WHERE variant_id = ${line.variantId} AND location_id = ${h.locationId}`;
    }
    if (old.length) await tx.consignmentHold.deleteMany({ where: { lineId: line.id } });
    if (!wantAny) continue;
    let need = leftOf(line);
    const stocks = await tx.inventoryStock.findMany({ where: { variantId: line.variantId }, orderBy: { quantity: 'desc' } });
    for (const s of stocks) {
      if (need <= 0) break;
      const take = Math.min(need, Math.max(0, s.quantity - s.reservedQty));
      if (take <= 0) continue;
      await tx.inventoryStock.update({ where: { id: s.id }, data: { reservedQty: { increment: take } } });
      await tx.consignmentHold.create({ data: { clientId: line.clientId, lineId: line.id, locationId: s.locationId, quantity: take } });
      need -= take;
    }
  }
}

/** Let go of every hold of a delivery (before its pieces are given back, moved or bought out). */
export const releaseHolds = (tx: Db, consignmentId: string) => syncHolds(tx, consignmentId, false);

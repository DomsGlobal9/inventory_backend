import { Prisma } from '@prisma/client';
import { runTransaction } from '../../lib/txRetry';
import { inventoryMutationService } from '../inventory-mutation.service';
import { undoSentOut } from '../loyalty';

/**
 * Unpack (11 Dec 2026): a parcel cancelled before any courier took it. Packing had taken the pieces out of stock and
 * marked the order as sent; until now cancelling left both like that, so the order could never be packed again.
 *
 * Everything packing did is undone in one transaction: the pieces are back in the store and held for this order again,
 * the order waits to be packed, its sale is off the books, its points are taken back. The dispatch stays, as CANCELLED.
 * Only ever once: the dispatch's own status is the claim. A parcel with a piece already on a return is left alone.
 */
const COLLECTED = ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'FAILED_ATTEMPT', 'RTO_INITIATED', 'RTO_DELIVERED', 'LOST'];

/** Did a courier ever have it? Then the pieces are not in the shop, and only a return brings them back. */
export const wasCollected = (history: { status?: string }[]) => history.some(h => COLLECTED.includes(String(h?.status)));

export async function unpack(clientId: string, dispatchId: string, note: string): Promise<boolean> {
  return runTransaction(async (tx) => {
    const d = await tx.dispatch.findFirst({
      where: { id: dispatchId, clientId, status: 'SHIPPED' },
      include: { items: { include: { salesOrderItem: { select: { id: true, variantId: true } } } }, salesOrder: { select: { id: true, status: true, locationId: true } } }
    });
    if (!d || !['DISPATCHED', 'PARTIALLY_DISPATCHED'].includes(d.salesOrder.status) || d.items.some(i => i.returnedQty > 0)) return false;
    if (await tx.salesReturnItem.count({ where: { dispatchItemId: { in: d.items.map(i => i.id) }, salesReturn: { status: { not: 'REJECTED' } } } })) return false;
    const claimed = await tx.dispatch.updateMany({ where: { id: d.id, status: 'SHIPPED' }, data: { status: 'CANCELLED' } });
    if (!claimed.count) return false;

    for (const item of d.items) {
      // Back into the store first, so the hold below never asks for more than is there.
      await inventoryMutationService.applyMovement({
        clientId, locationId: d.salesOrder.locationId!, variantId: item.salesOrderItem.variantId,
        movementType: 'IN', reason: 'CUSTOMER_RETURN', quantityDelta: item.quantity, allowNegative: true,
        notes: `${d.dispatchNumber} unpacked: ${note}`.slice(0, 300), referenceType: 'UNPACK', referenceId: d.id, tx
      });
      const held = await tx.$queryRaw<{ id: string; variantId: string; locationId: string; dispatchedQty: number }[]>`
        SELECT id, variant_id AS "variantId", location_id AS "locationId", dispatched_qty AS "dispatchedQty"
        FROM inventory_reservations
        WHERE sales_order_item_id = ${item.salesOrderItem.id} AND client_id = ${clientId} AND status IN ('FULFILLED', 'PARTIALLY_FULFILLED')
        FOR UPDATE`;
      let left = item.quantity;
      for (const r of held) {
        const part = Math.min(left, r.dispatchedQty);
        if (part <= 0) continue;
        left -= part;
        await tx.inventoryReservation.update({ where: { id: r.id }, data: { dispatchedQty: { decrement: part }, status: r.dispatchedQty - part > 0 ? 'PARTIALLY_FULFILLED' : 'ACTIVE' } });
        // updateMany: a service has no stock row.
        await tx.inventoryStock.updateMany({ where: { variantId: r.variantId, locationId: r.locationId }, data: { reservedQty: { increment: part } } });
      }
      await tx.salesOrderItem.update({ where: { id: item.salesOrderItem.id }, data: { fulfilledQty: { decrement: item.quantity } } });
    }

    await tx.salesLedger.deleteMany({ where: { clientId, dispatchId: d.id } });
    if (d.salesOrder.status === 'DISPATCHED') await undoSentOut(tx, clientId, d.salesOrder.id, d.id);
    const stillOut = await tx.dispatch.count({ where: { salesOrderId: d.salesOrder.id, status: { not: 'CANCELLED' } } });
    await tx.salesOrder.update({ where: { id: d.salesOrder.id }, data: { status: stillOut ? 'PARTIALLY_DISPATCHED' : 'CONFIRMED' } });
    return true;
  }, {
    label: 'unpack a parcel that was not sent',
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    tooSlowMessage: 'Unpacking took too long, so nothing was changed. Try again.'
  });
}

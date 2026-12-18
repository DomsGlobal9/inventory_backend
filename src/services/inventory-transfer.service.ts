import { prisma } from '../lib/prisma';
import { runTransaction } from '../lib/txRetry';
import { inventoryMutationService } from './inventory-mutation.service';
import { TransactionType, InventoryReason, Prisma } from '@prisma/client';

export class InventoryTransferService {

  /**
   * Transfers stock immediately from origin to destination location.
   * Runs as a single transaction so a transfer can never leave stock deducted
   * from the origin without landing at the destination (or vice versa).
   */
  async transferStock(
    clientId: string,
    originLocationId: string,
    destinationLocationId: string,
    items: { variantId: string; quantity: number; spots?: { spotId: string; quantity: number }[] }[],
    notes?: string,
    createdBy?: string
  ) {
    if (originLocationId === destinationLocationId) {
      throw new Error('Choose two different places: stock cannot move to where it already is.');
    }
    // Names, not ids, in the history a person reads (18 Dec 2026: it said "Transfer IN from a6d6e794-..."), and both
    // places checked to be this shop's.
    const places = await prisma.stockLocation.findMany({ where: { clientId, id: { in: [originLocationId, destinationLocationId] } }, select: { id: true, name: true } });
    const nameOf = (id: string) => places.find(p => p.id === id)?.name;
    if (!nameOf(originLocationId) || !nameOf(destinationLocationId)) {
      throw Object.assign(new Error('That store or godown was not found. Refresh and choose again.'), { statusCode: 404 });
    }
    const from = nameOf(originLocationId)!, to = nameOf(destinationLocationId)!;

    return runTransaction(async (tx) => {
      for (const item of items) {
        if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
          throw new Error('Move at least one piece of each item.');
        }

        // Deduct from origin
        await inventoryMutationService.applyMovement({
          clientId,
          locationId: originLocationId,
          variantId: item.variantId,
          movementType: 'OUT',
          reason: 'TRANSFER' as InventoryReason,
          quantityDelta: -item.quantity,
          notes: notes ? `Moved to ${to}: ${notes}` : `Moved to ${to}`,
          referenceType: 'TRANSFER',
          createdBy,
          spots: item.spots,
          tx
        });

        // Add to destination -- Not shelved there, waiting to be put away.
        await inventoryMutationService.applyMovement({
          clientId,
          locationId: destinationLocationId,
          variantId: item.variantId,
          movementType: 'IN',
          reason: 'TRANSFER' as InventoryReason,
          quantityDelta: item.quantity,
          notes: notes ? `Moved from ${from}: ${notes}` : `Moved from ${from}`,
          referenceType: 'TRANSFER',
          createdBy,
          tx
        });
      }

      return { success: true, transferredItems: items.length };
    }, {
      label: 'move stock between stores',
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      tooSlowMessage: 'Moving this stock took too long, so nothing was moved. Try again.'
    });
  }
}

export const inventoryTransferService = new InventoryTransferService();

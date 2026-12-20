import { randomUUID } from 'crypto';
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

    // One id on every line of this move, so the Transfers list shows it as one move (20 Dec 2026).
    const moveId = randomUUID();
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
          referenceId: moveId,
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
          referenceId: moveId,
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

export class TransferListService {
  /**
   * Past moves between stores (20 Dec 2026, owner's sphl test: /inventory/transfers only opened the Move stock window,
   * and moves could be found only line by line in the ledger). Built from the ledger's own TRANSFER lines: the OUT line
   * of each item. Lines of one move share a referenceId; older moves (before it) are grouped by second, person and store.
   */
  async list(clientId: string, take = 300) {
    const rows = await prisma.inventoryTransaction.findMany({
      where: { clientId, referenceType: 'TRANSFER', quantity: { lt: 0 } },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        referenceId: true, createdAt: true, createdBy: true, quantity: true, notes: true, locationId: true,
        location: { select: { name: true } },
        variant: { select: { id: true, sku: true, colorName: true, size: true, product: { select: { id: true, title: true } } } }
      }
    });
    const userIds = [...new Set(rows.map(r => r.createdBy).filter((x): x is string => !!x && x !== 'SYSTEM'))];
    const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
    const who = new Map(users.map(u => [u.id, u.name]));
    const moves = new Map<string, any>();
    for (const r of rows) {
      const key = r.referenceId ?? `${r.createdAt.toISOString().slice(0, 19)}|${r.createdBy}|${r.locationId}`;
      const [, to = null, note = null] = /^Moved to ([^:]+)(?::\s*(.*))?$/s.exec(r.notes ?? '') ?? [];
      let m = moves.get(key);
      if (!m) {
        m = { id: key, at: r.createdAt, from: r.location?.name ?? null, to, note, by: r.createdBy === 'SYSTEM' ? null : who.get(r.createdBy ?? '') ?? null, pieces: 0, items: [] };
        moves.set(key, m);
      }
      m.pieces += -r.quantity;
      m.items.push({ variantId: r.variant?.id, productId: r.variant?.product?.id, title: r.variant?.product?.title, sku: r.variant?.sku, colour: r.variant?.colorName, size: r.variant?.size, pieces: -r.quantity });
    }
    return [...moves.values()];
  }
}

export const transferListService = new TransferListService();

export const inventoryTransferService = new InventoryTransferService();

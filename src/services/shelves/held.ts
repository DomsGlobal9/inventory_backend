import type { Prisma } from '@prisma/client';
import { addTo, noSplit, splitWords, type UnitSplit } from '../../lib/units';

/**
 * What these shelves hold, each unit on its own (25 Dec 2026): cloth is stored in centimetres, so one plain sum told a
 * shop that a shelf with a 5 m roll "holds 500 pieces". `any` is whether they hold anything at all.
 */
export async function heldOn(tx: Prisma.TransactionClient, spotIds: string[]): Promise<{ any: boolean; one: boolean; split: UnitSplit; words: string }> {
  const rows = await tx.spotStock.findMany({
    where: { spotId: { in: spotIds }, quantity: { gt: 0 } },
    select: { quantity: true, variant: { select: { product: { select: { soldBy: true } } } } }
  });
  const split = noSplit();
  for (const r of rows) addTo(split, r.variant.product.soldBy, r.quantity);
  return { any: rows.length > 0, one: rows.length === 1 && (rows[0].quantity === 1 || !split.pieces), split, words: splitWords(split) };
}

/** A shelf's capacity is typed in pieces, so only pieces are held against it. A warning only, never a refusal (R6). */
export async function capacityNote(tx: Prisma.TransactionClient, spotId: string, capacity: number, address: string): Promise<string | null> {
  const { split } = await heldOn(tx, [spotId]);
  return split.pieces > capacity
    ? `${address} now holds ${splitWords({ ...noSplit(), pieces: split.pieces })}, more than the ${capacity} it is meant for.`
    : null;
}

import { prisma } from '../lib/prisma';
import { isMeasured } from '../lib/units';
import { InventoryAlertService } from './inventory-alert.service';

/**
 * The low stock number (10 Dec 2026): one for the shop (Settings, Low stock warning), and a product's own where the shop
 * gave it one. Kept as each size and colour's reorder level, which every screen already reads; the rule that uses it is
 * lib/lowStock.
 */
const MOST = 9999;
const bad = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

/** The shop's number: 5 until it is changed, 0 = never warn. */
export async function lowStockAtOf(clientId: string): Promise<number> {
  return (await prisma.clientSettings.findUnique({ where: { clientId }, select: { lowStockAt: true } }))?.lowStockAt ?? 5;
}

/** What a new size or colour starts with: the number sent, else the shop's. Cloth is counted in centimetres: 10 m. */
export function levelForNew(sent: number | null | undefined, shop: number, measured: boolean): number {
  if (measured) return sent == null || sent === 5 ? (shop === 0 ? 0 : 1000) : sent;
  return sent ?? shop;
}

/** A whole number of pieces from what was typed. */
export function numberOf(v: unknown, most = MOST): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > most) throw bad(`Type a whole number from 0 to ${most.toLocaleString('en-IN')}.`);
  return v;
}

/** The warnings of these items, looked at again by the new number. Never fails the change: the next stock movement re-checks. */
async function look(clientId: string, ids: string[]) {
  for (let i = 0; i < ids.length; i += 500) {
    await InventoryAlertService.recheckVariants(prisma, clientId, ids.slice(i, i + 500)).catch(e => console.error('[low-stock] warnings could not be re-checked', e?.message ?? e));
  }
}

/**
 * Changes the shop's number. Every product still on the old number moves with it; one with its own number keeps it, and
 * so does cloth sold by length (its number is a length, not pieces).
 */
export async function setShopLowStock(clientId: string, to: unknown) {
  const at = numberOf(to), was = await lowStockAtOf(clientId);
  if (at === was) return { at, changed: 0 };
  const ids = await prisma.$transaction(async tx => {
    await tx.clientSettings.upsert({ where: { clientId }, create: { clientId, lowStockAt: at }, update: { lowStockAt: at } });
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE inventory_product_variants v SET reorder_level = ${at}, updated_at = now() FROM inventory_products p
      WHERE p.id = v.product_id AND v.client_id = ${clientId} AND v.reorder_level = ${was} AND COALESCE(p.sold_by, 'PIECE') NOT IN ('METRE', 'KILOGRAM')
      RETURNING v.id`;
    return rows.map(r => r.id);
  }, { timeout: 60_000 });
  await look(clientId, ids);
  return { at, changed: ids.length };
}

/** One product's own number, for all its sizes and colours; null puts it back on the shop's. */
export async function setProductLowStock(clientId: string, productId: string, to: unknown) {
  const product = await prisma.product.findFirst({ where: { id: productId, clientId }, select: { id: true, soldBy: true, variants: { select: { id: true } } } });
  if (!product) throw bad('That product could not be found.', 404);
  const measured = isMeasured(product.soldBy as any);
  const at = to === null ? levelForNew(null, await lowStockAtOf(clientId), measured) : numberOf(to, measured ? 10_000_000 : MOST);
  const ids = product.variants.map(v => v.id);
  await prisma.productVariant.updateMany({ where: { clientId, productId }, data: { reorderLevel: at } });
  await look(clientId, ids);
  return { at, changed: ids.length };
}

import { Prisma } from '@prisma/client';

/**
 * When a variant counts as low. One definition, in one place.
 *
 * There were two. Most of the product compared stock against the reorder level exactly --
 * the dashboard's count, the product page, the alerts that reach the bell, and reorder
 * suggestions. Two surfaces instead substituted 10 whenever the reorder level was 0: the
 * Inventory Overview badge and filter, and the supplier's item list.
 *
 * So the same variant could read "Low Stock" on one screen and healthy on another. Nothing
 * was visibly wrong only because product creation sets a reorder level of 5 on every
 * variant, so almost nothing is ever 0 -- measured across the platform, one variant out of
 * 270 on the busiest tenant and none at all on the live shop. The bulk importer changes
 * that: a file can now set a reorder level, including 0.
 *
 * The exact rule wins, because the codebase already says what 0 means. reorder.service
 * documents it: "reorderLevel 0 means 'not tracked for reordering'". A shop that sets 0 is
 * saying "do not chase me about this one", and quietly reading that as 10 overrules them --
 * the same mistake the old Math.max(reorderLevel, 10) made, which badged four variants with
 * a reorder level of 5 as low while the product page said two of them were.
 *
 * Anything that needs this must call it rather than re-deriving it, which is the only thing
 * that stops the two definitions growing back.
 */
/**
 * Was there ever more of it than its number? (10 Dec 2026, the owner: "some shops have one piece of each; we should not
 * warn".) Everything below asks this first: a piece that started at 1 did not run low, and when it is sold it is simply
 * sold. Bought again in quantity, it counts from then on. `most` is ProductVariant.mostStock.
 */
export const onceHadPlenty = (reorderLevel: number | null | undefined, most: number | null | undefined) => (most ?? 0) > Math.max(reorderLevel ?? 0, 1);

export function isLowStock(quantityOnHand: number, reorderLevel: number | null | undefined, most: number | null | undefined): boolean {
  const level = reorderLevel ?? 0;
  // Not tracked. Out of stock is a different state, raised separately.
  if (level <= 0) return false;
  /*
   * Something left, and not much. Zero is OUT OF STOCK, not low.
   *
   * This used to answer yes for zero, because nothing on hand is at or below any level. Every
   * surface then disagreed about what "low" counted: the dashboard tile, the product page and
   * the Low Stock filter all included sold-out items, while the stock alert engine and the
   * Inventory Overview badge raised them as OUT_OF_STOCK. On demo-client the Low Stock filter
   * showed a hundred rows badged Out of Stock. The two states want different actions -- low is
   * "reorder soon", out is "you are losing sales now" -- and one number blurring them serves
   * neither.
   */
  return quantityOnHand > 0 && quantityOnHand <= level && onceHadPlenty(level, Math.max(most ?? 0, quantityOnHand));
}

/**
 * The same rule, for a SQL query.
 *
 * Four raw queries count low stock (the dashboard tile, the inventory summary, the owner's
 * dashboard, the critical-items figure), and each had written the comparison out for itself --
 * two excluded untracked variants and two did not, none excluded zero. `qty` is the expression
 * for on-hand units in that query; `v` must be the variant table's alias.
 */
export const onceHadPlentySql = Prisma.sql`v.most_stock > GREATEST(v.reorder_level, 1)`;
export const lowStockSql = (qty: Prisma.Sql) =>
  Prisma.sql`(${qty} > 0 AND v.reorder_level > 0 AND ${qty} <= v.reorder_level AND ${onceHadPlentySql})`;


/** Nothing on hand. Counted beside low stock, never inside it. A list of what to buy again adds onceHadPlentySql. */
export const outOfStockSql = (qty: Prisma.Sql) => Prisma.sql`(${qty} <= 0)`;

/**
 * The number a low-stock badge should compare against, or null when the variant is not
 * tracked. Useful where a screen wants to show "3 / 5" rather than just a colour.
 */
export function lowStockThreshold(reorderLevel: number | null | undefined, most: number | null | undefined): number | null {
  const level = reorderLevel ?? 0;
  return level > 0 && onceHadPlenty(level, most) ? level : null;
}

import { Prisma } from '@prisma/client';
import { prisma } from './prisma';

/**
 * One definition of "what is this client's stock worth".
 *
 * There used to be two, and they disagreed. The client's own dashboard computed the figure
 * live from stock x cost; the platform console summed the stored `inventory_value` column on
 * each variant. Measured across 40 tenants, 5 of them showed the merchant one number and
 * Scaleezy a different one -- in BOTH directions:
 *
 *   sphl            client 19,80,000   console 0
 *   test-client-id  client 0           console 3,06,000
 *
 * Neither screen was reading bad data. They were reading different columns. The stored column
 * is written by inventory-mutation.service.ts as qty x averageCost, so it is zero for any shop
 * that set opening stock without a costed purchase; the dashboard's chain covered exactly that
 * case but ignored averageCost, so it was zero for any shop that only ever received stock
 * through purchase orders.
 *
 * The chain below is the union of the two, in order of how much the number can be trusted:
 * a weighted average cost is what the goods actually cost, a last purchase price is what the
 * most recent ones cost, a cost price is what we expect to pay, and a base price is a
 * standing-in guess. NULLIF at every step because these columns hold 0 rather than NULL when
 * unset -- a plain COALESCE stops at the first zero and returns it, which is how a shop with a
 * perfectly good cost price still valued at nothing.
 */
/**
 * THIRD TIME. Two definitions became three.
 *
 * The chain below and the one in report.service.ts drifted apart: this one stopped at
 * compare_at_price, that one continued to selling_price and base_price. So the console and the
 * merchant's own dashboard valued the same stock differently, which is precisely the bug this
 * file was created to end. Measured again across every tenant holding stock, FIVE of twenty-nine
 * still disagreed -- demo-client by ten lakh, sphl by twenty-one.
 *
 * report.service.ts now imports this constant rather than keeping its own copy, so there is one
 * chain and no way for them to drift again.
 *
 * The order is how well the figure is known, costs before prices:
 *
 *   average_cost        the weighted average actually paid, when a stock-in carried a cost
 *   last_purchase_cost  what the most recent purchase order paid
 *   cost_price          what the shopkeeper typed on the product
 *   selling_price       the variant's own price -- a PRICE, so it overstates by the margin
 *   compare_at_price    the "was" price, better than nothing
 *   base_price          the product's price, which the Add Product wizard always asks for and
 *                       so is the one figure effectively never missing
 *
 * The last three are prices rather than costs, which overstates the figure. That is deliberate
 * and disclosed: a shop holding real stock seeing zero reads as a broken app, and the dashboard
 * tile says how many units were valued that way. An unexplained number is the thing to avoid,
 * in either direction.
 *
 * NULLIF at every step because these columns hold 0 rather than NULL when unset -- a plain
 * COALESCE stops at the first zero and returns it, which is how a shop with a perfectly good
 * cost price still valued at nothing.
 */
export const UNIT_COST = Prisma.sql`COALESCE(
  NULLIF(v.average_cost, 0),
  NULLIF(v.last_purchase_cost, 0),
  NULLIF(v.cost_price, 0),
  NULLIF(v.selling_price, 0),
  NULLIF(v.compare_at_price, 0),
  NULLIF(p.base_price, 0),
  0
)`;

/**
 * A supplier's pieces on credit (sale or return, PLAN-supplier-credit.md) are not the shop's money until sold or bought
 * out: they come off the quantity valued -- only for items that hold some (an oversold item's negative count is valued
 * exactly as before). Per item; at one store the credit pieces are taken off that store's count
 * first, which never overstates the shop's own value.
 */
const creditLeft = (clientFilter: Prisma.Sql) => Prisma.sql`
  SELECT l.client_id, l.variant_id, SUM(GREATEST(l.qty_in - l.qty_sold - l.qty_back - l.qty_bought - l.qty_lost, 0)) AS credit
  FROM consignment_lines l JOIN consignments c ON c.id = l.consignment_id
  WHERE c.status IN ('OPEN', 'DUE') ${clientFilter}
  GROUP BY l.client_id, l.variant_id`;

/** Stock on hand valued for one client, optionally at one location. Trashed products excluded. */
export async function inventoryValueFor(clientId: string, locationId?: string): Promise<number> {
  const atLocation = locationId ? Prisma.sql`AND location_id = ${locationId}` : Prisma.empty;

  const rows = await prisma.$queryRaw<{ totalValue: string | null }[]>`
    SELECT SUM((CASE WHEN cr.credit IS NULL THEN COALESCE(s.qty, 0) ELSE GREATEST(COALESCE(s.qty, 0) - cr.credit, 0) END) * ${UNIT_COST}) AS "totalValue"
    FROM inventory_product_variants v
    JOIN inventory_products p ON v.product_id = p.id
    LEFT JOIN (
      SELECT variant_id, SUM(quantity) AS qty
      FROM inventory_stocks
      WHERE client_id = ${clientId} ${atLocation}
      GROUP BY variant_id
    ) s ON s.variant_id = v.id
    LEFT JOIN (${creditLeft(Prisma.sql`AND c.client_id = ${clientId}`)}) cr ON cr.variant_id = v.id
    WHERE v.client_id = ${clientId} AND p.status != 'TRASHED'
  `;
  return Number(rows?.[0]?.totalValue ?? 0);
}

/**
 * The same figure for every tenant at once.
 *
 * One query, not one per client. The console's front page is the reason: it deliberately
 * aggregates all tenants in a fixed number of queries, and calling inventoryValueFor in a loop
 * would put the per-tenant fan-out straight back that listClients was rewritten to remove.
 */
export async function inventoryValueByClient(): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<{ client_id: string; totalValue: string | null }[]>`
    SELECT v.client_id, SUM((CASE WHEN cr.credit IS NULL THEN COALESCE(s.qty, 0) ELSE GREATEST(COALESCE(s.qty, 0) - cr.credit, 0) END) * ${UNIT_COST}) AS "totalValue"
    FROM inventory_product_variants v
    JOIN inventory_products p ON v.product_id = p.id
    LEFT JOIN (
      SELECT client_id, variant_id, SUM(quantity) AS qty
      FROM inventory_stocks
      GROUP BY client_id, variant_id
    ) s ON s.variant_id = v.id AND s.client_id = v.client_id
    LEFT JOIN (${creditLeft(Prisma.empty)}) cr ON cr.variant_id = v.id AND cr.client_id = v.client_id
    WHERE p.status != 'TRASHED'
    GROUP BY v.client_id
  `;
  return new Map(rows.map(r => [r.client_id, Number(r.totalValue ?? 0)]));
}

/**
 * How much of that figure is a guess.
 *
 * The chain above falls through to PRICES when no cost was ever recorded, so a shop that
 * never fills in the optional cost box is valued at what it sells for -- overstated by its
 * entire margin. That is the right trade (a shop holding real stock seeing zero reads as a
 * broken app) but only while it is disclosed.
 *
 * The merchant's dashboard has always said so. The platform console showed the same inflated
 * number with no explanation, which is worse for Scaleezy than for the merchant: the merchant
 * knows they never entered costs, and Scaleezy is looking at forty shops and cannot tell which
 * figures are real.
 *
 * So the caveat lives beside the value, and is computed the same way for both.
 */
/** Exported so report.service uses THIS definition rather than keeping a fourth copy. */
export const PRICED_NOT_COSTED = Prisma.sql`
  COALESCE(NULLIF(v.average_cost, 0), NULLIF(v.last_purchase_cost, 0), NULLIF(v.cost_price, 0)) IS NULL
  AND COALESCE(NULLIF(v.selling_price, 0), NULLIF(v.compare_at_price, 0), NULLIF(p.base_price, 0), 0) > 0`;

/**
 * Where a unit cost came from, so a screen can say so rather than printing a bare number.
 *
 * The first three are costs -- what the goods actually cost. The next three are PRICES, which
 * overstate by the margin and must be shown as estimates wherever they are used.
 */
export type CostBasis =
  | 'AVERAGE' | 'LAST_PURCHASE' | 'COST_PRICE'
  | 'SELLING' | 'COMPARE_AT' | 'BASE'
  | 'NONE';

/** True for the bases that are a price standing in for a cost. */
export const isEstimatedBasis = (basis: CostBasis) =>
  basis === 'SELLING' || basis === 'COMPARE_AT' || basis === 'BASE';

/**
 * FOURTH RENDERING, AND DELIBERATELY IN THIS FILE.
 *
 * UNIT_COST above is SQL, for the queries that sum across a whole tenant. This is the same rule
 * applied to one row already in memory, for the screens that list variants through Prisma and
 * cannot reach a raw fragment. Writing it in the service that needed it is exactly how this rule
 * came to have three copies that disagreed -- so it lives here, next to the SQL, in the same
 * order, and verify-one-inventory-value checks the two against each other on real data.
 *
 * ANY CHANGE TO THE ORDER MUST BE MADE IN BOTH.
 */
export function unitCostOf(
  v: {
    averageCost?: unknown; lastPurchaseCost?: unknown; costPrice?: unknown;
    sellingPrice?: unknown; compareAtPrice?: unknown;
  },
  basePrice?: unknown
): { unitCost: number; basis: CostBasis } {
  // NULLIF's counterpart: these columns hold 0 rather than null when unset, and a plain
  // fallback chain that accepts 0 stops at the first one and returns nothing.
  const num = (x: unknown) => {
    const n = Number(x);
    return Number.isFinite(n) && n !== 0 ? n : null;
  };

  const chain: Array<[CostBasis, number | null]> = [
    ['AVERAGE', num(v.averageCost)],
    ['LAST_PURCHASE', num(v.lastPurchaseCost)],
    ['COST_PRICE', num(v.costPrice)],
    ['SELLING', num(v.sellingPrice)],
    ['COMPARE_AT', num(v.compareAtPrice)],
    ['BASE', num(basePrice)]
  ];

  for (const [basis, value] of chain) {
    if (value !== null) return { unitCost: value, basis };
  }
  return { unitCost: 0, basis: 'NONE' };
}

export type ValuationCaveat = {
  /** Units counted at a selling price because nothing better was known. */
  unitsValuedAtPrice: number;
  /** Units held with no usable figure at all -- they contribute nothing to the total. */
  unitsWithoutAnyFigure: number;
};

/** Which part of a client's inventory value rests on a price rather than a cost. */
export async function valuationCaveatFor(clientId: string, locationId?: string): Promise<ValuationCaveat> {
  const atLocation = locationId ? Prisma.sql`AND location_id = ${locationId}` : Prisma.empty;

  const rows = await prisma.$queryRaw<{ priced: number | null; unknown: number | null }[]>`
    SELECT
      COALESCE(SUM(CASE WHEN ${PRICED_NOT_COSTED} THEN COALESCE(s.qty, 0) ELSE 0 END), 0)::int AS "priced",
      COALESCE(SUM(CASE WHEN ${UNIT_COST} = 0 THEN COALESCE(s.qty, 0) ELSE 0 END), 0)::int AS "unknown"
    FROM inventory_product_variants v
    JOIN inventory_products p ON v.product_id = p.id
    LEFT JOIN (
      SELECT variant_id, SUM(quantity) AS qty
      FROM inventory_stocks
      WHERE client_id = ${clientId} ${atLocation}
      GROUP BY variant_id
    ) s ON s.variant_id = v.id
    WHERE v.client_id = ${clientId} AND p.status != 'TRASHED' AND COALESCE(s.qty, 0) > 0
  `;

  return {
    unitsValuedAtPrice: Number(rows?.[0]?.priced ?? 0),
    unitsWithoutAnyFigure: Number(rows?.[0]?.unknown ?? 0)
  };
}

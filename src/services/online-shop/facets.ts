import { prisma } from '../../lib/prisma';
import { ELIGIBLE_PRODUCT } from '../storefront-catalogue.service';
import { forgetFilterIndex } from './filters';

/**
 * What this shop actually sells, read from the shop's own catalogue.
 *
 * Every list a shopper can choose from -- the categories in the nav, the fabrics on the filter
 * rail, what kind of thing it is, the brands, the range the prices run over -- is computed here
 * from the client's live products. Nothing is hard-coded and nothing is a guess: a shop that has
 * never sold a lehenga has no Lehengas in its nav, and the day it adds one, it does.
 *
 * This replaces a real bug. The filter rail used to be built from whichever products happened to
 * be on the page being looked at, so a shop with sixty pieces showed the fabrics of the first
 * twenty-four, and choosing page two changed the filters underneath the shopper's hand.
 */

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: Facets }>();

export type Facets = {
  categories: { value: string; label: string; count: number }[];
  dressTypes: { value: string; count: number }[];
  fabrics: { value: string; count: number }[];
  /** Woven, block printed, embroidered -- how the pieces were made. */
  crafts: { value: string; count: number }[];
  brands: { value: string; count: number }[];
  /** From "More about it" and the colour rows (1 Dec 2026, the side filters). Colour carries its swatch. */
  weaves: { value: string; count: number }[];
  patterns: { value: string; count: number }[];
  occasions: { value: string; count: number }[];
  colours: { value: string; count: number; hex: string | null }[];
  price: { min: number; max: number } | null;
  total: number;
};

/**
 * Categories are an enum in the database (WOMEN, MEN, KIDS...), which is not how a shopper reads
 * a nav bar. The word is made from the value rather than kept in a table, because the enum is the
 * only place the set is decided and a second list would drift from it.
 */
const label = (value: string) =>
  value.split('_').map(w => w.charAt(0) + w.slice(1).toLowerCase()).join(' ');

/**
 * Sorted by how much of it the shop has, then alphabetically.
 *
 * A saree shop whose catalogue is nine-tenths sarees should have Sarees first in its nav; sorting
 * these alphabetically would put its one Blouse ahead of them.
 */
// A product saved with a blank kind or fabric ("" rather than none) is not a choice to offer: it became a pill with
// no words on sphl's shop, shown as already chosen because "no kind chosen" is also "" (17 Nov 2026).
const rank = (rows: { value: string; count: number }[]) =>
  rows.filter(r => r.value.trim() !== '').sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));

export async function facetsFor(
  clientId: string,
  scope: { locationIds: string[]; hideOutOfStock: boolean }
): Promise<Facets> {
  const key = `${clientId}|${[...scope.locationIds].sort().join(',')}|${scope.hideOutOfStock}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

  /*
   * Only what a shopper could actually reach, using the CATALOGUE'S OWN rule rather than a second
   * copy of it, so the nav can never offer a category whose page turns out to be empty.
   *
   * Written out by hand, this said `publishedAt: { not: null }` -- and every facet came back empty,
   * because in this database `publishedAt` is null on products that are very much on sale. The
   * comment above ELIGIBLE_PRODUCT warns about precisely that; importing it is the only way the
   * two cannot drift.
   */
  const where: any = { ...ELIGIBLE_PRODUCT, clientId };

  /*
   * A shop that hides what it has sold out of should not have those things in its nav either.
   *
   * This parameter was passed in and never used, so a shop with "hide sold out" on could show
   * "Lehengas (3)" in its filter rail and then an empty page -- the exact dead end the facets were
   * built to prevent. "Sellable" here means stock the shop actually sells online: some at one of
   * its chosen stores, and not blocked there.
   */
  if (scope.hideOutOfStock && scope.locationIds.length) {
    where.variants = {
      some: {
        stocks: { some: { locationId: { in: scope.locationIds }, quantity: { gt: 0 } } },
        NOT: { locationProfiles: { some: { locationId: { in: scope.locationIds }, isAvailable: false } } }
      }
    };
  }

  const [byCategory, byDressType, byFabric, byCraft, byBrand, span, total, byWeave, byPattern, details] = await Promise.all([
    prisma.product.groupBy({ by: ['category'], where, _count: { _all: true } }),
    prisma.product.groupBy({ by: ['dressType'], where: { ...where, dressType: { not: null } }, _count: { _all: true } }),
    prisma.product.groupBy({ by: ['fabric'], where: { ...where, fabric: { not: null } }, _count: { _all: true } }),
    prisma.product.groupBy({ by: ['craft'], where: { ...where, craft: { not: null } }, _count: { _all: true } }),
    prisma.product.groupBy({ by: ['brand'], where: { ...where, brand: { not: null } }, _count: { _all: true } }),
    /*
     * The range the shop's prices actually run over, so a price filter offers figures that exist.
     * Read from the variants' own selling prices, falling back to the product's base price the same
     * way the catalogue resolves a price -- a slider that started at zero because one variant had
     * no price of its own would be a slider nobody could use.
     */
    prisma.productVariant.aggregate({
      where: { clientId, sellingPrice: { not: null, gt: 0 }, product: where },
      _min: { sellingPrice: true },
      _max: { sellingPrice: true }
    }),
    prisma.product.count({ where }),
    prisma.product.groupBy({ by: ['weave'], where: { ...where, weave: { not: null } }, _count: { _all: true } }),
    prisma.product.groupBy({ by: ['pattern'], where: { ...where, pattern: { not: null } }, _count: { _all: true } }),
    // Occasions are a list per product and colours live on its colour rows: counted per PRODUCT here.
    prisma.product.findMany({ where, select: { occasions: true, soldBy: true, basePrice: true, variants: { select: { colorName: true, hexCode: true, sellingPrice: true } } } })
  ]);
  const occasionCount = new Map<string, number>();
  const colourCount = new Map<string, { value: string; count: number; hex: string | null }>();
  for (const p of details) {
    for (const o of new Set((p.occasions ?? []).map(x => x.trim()).filter(Boolean))) occasionCount.set(o, (occasionCount.get(o) ?? 0) + 1);
    const seen = new Set<string>();
    for (const v of p.variants) {
      const name = (v.colorName ?? '').trim();
      const k = name.toLowerCase();
      if (!name || seen.has(k)) continue;
      seen.add(k);
      const was = colourCount.get(k);
      const hex = /^#?[0-9a-f]{6}$/i.test(v.hexCode ?? '') ? `#${String(v.hexCode).replace('#', '')}` : null;
      colourCount.set(k, { value: was?.value ?? name, count: (was?.count ?? 0) + 1, hex: was?.hex ?? hex });
    }
  }

  /*
   * ...and the products' own prices, which the comment above always promised and the code never
   * did. Most pieces carry no variant price of their own, so on Swathy Reddy Designer Studio (36
   * sarees priced from ₹23 up to ₹29,500) the range came out as "₹29,500 to ₹29,500" -- the one variant
   * that had a price. It matters twice over: the price filter itself works on basePrice, so a range
   * read only from variants offered figures the filter then disagreed with.
   */
  const base = await prisma.product.aggregate({
    where: { ...where, basePrice: { gt: 0 } },
    _min: { basePrice: true },
    _max: { basePrice: true }
  });
  /*
   * The price a shopper READS, per metre for cloth (1 Dec 2026): cloth is stored per cm, so a Rs 450/m piece made
   * the range start at Rs 4.50 -> "Rs 0" on the slider. Same rule as the filter itself (filters.ts).
   */
  const shown: number[] = [];
  for (const p of details) {
    const f = p.soldBy === 'METRE' ? 100 : p.soldBy === 'KILOGRAM' ? 1000 : 1;
    const base = Number(p.basePrice);
    for (const v of p.variants.length ? p.variants : [{ sellingPrice: null }]) {
      const x = (v.sellingPrice != null ? Number(v.sellingPrice) : base) * f;
      if (x > 0) shown.push(x);
    }
  }
  void span; void base;
  const lows = shown.length ? [Math.min(...shown)] : [];
  const highs = shown.length ? [Math.max(...shown)] : [];

  const value: Facets = {
    categories: rank(byCategory.map(r => ({ value: String(r.category), count: r._count._all })))
      .map(r => ({ ...r, label: label(r.value) })),
    dressTypes: rank(byDressType.map(r => ({ value: String(r.dressType), count: r._count._all }))),
    fabrics: rank(byFabric.map(r => ({ value: String(r.fabric), count: r._count._all }))),
    crafts: rank(byCraft.map(r => ({ value: String(r.craft), count: r._count._all }))),
    brands: rank(byBrand.map(r => ({ value: String(r.brand), count: r._count._all }))),
    weaves: rank(byWeave.map(r => ({ value: String(r.weave), count: r._count._all }))),
    patterns: rank(byPattern.map(r => ({ value: String(r.pattern), count: r._count._all }))),
    occasions: rank([...occasionCount].map(([value, count]) => ({ value, count }))),
    colours: rank([...colourCount.values()].map(c => ({ value: c.value, count: c.count }))).map(r => ({ ...r, hex: colourCount.get(r.value.toLowerCase())?.hex ?? null })),
    price: !lows.length || !highs.length
      ? null
      : {
        // Rounded outwards to round figures, because "₹980 to ₹11,200" on a slider reads like a
        // mistake where "₹900 to ₹11,500" reads like a range.
        min: Math.floor(Math.min(...lows) / 100) * 100,
        max: Math.ceil(Math.max(...highs) / 100) * 100
      },
    total
  };

  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Called when a shop's catalogue changes under it, so the nav is not a minute stale. */
export function forgetFacets(clientId: string) {
  for (const key of cache.keys()) if (key.startsWith(`${clientId}|`)) cache.delete(key);
  forgetFilterIndex(clientId);
}

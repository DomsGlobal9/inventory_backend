import { getShopSettings } from '../lib/clientSettings';
import { literal } from '../utils/likeText';
import { whereFor, type Chosen } from './online-shop/filters';
import { prisma } from '../lib/prisma';
import { Prisma } from '@prisma/client';

/**
 * What a storefront is allowed to see, and what it means.
 *
 * Every rule about storefront visibility lives here, once. The alternative -- exposing internal
 * objects and letting each website re-implement "is this sellable" -- guarantees that each one
 * gets it slightly differently wrong, and that a change to the rule silently stops applying to
 * anyone who already integrated.
 *
 * Two things this file owns:
 *
 *   ELIGIBILITY   which products and variants a storefront may see at all
 *   SCOPE         which locations' stock and prices it sees them through
 *
 * Scope is not a refinement. VariantLocationProfile carries isAvailable AND priceOverride per
 * location, so in this product stock and price are both properties of a variant AT a location.
 * A merchant with a back-office warehouse and a retail shop has no single answer to "what does
 * the website show", so the connection states it and everything here reads it.
 */

export interface CatalogueScope {
  /**
   * Show every photograph a product has, including the flat-lay references a generated set was
   * made from. Off unless asked, so the sync feed a merchant's website reads never changes shape
   * under it.
   */
  allPhotos?: boolean;
  clientId: string;
  /** Empty means every location the tenant has. */
  locationIds: string[];
  hideOutOfStock?: boolean;
  /** The POS till: it sells what is switched off online too (sellOnline, PLAN-sell-online.md). */
  till?: boolean;
}

export interface StorefrontVariant {
  sku: string;
  variantCode: string;
  barcode: string | null;
  size: string | null;
  colour: string | null;
  /** The shade the shop recorded for this colour, as #rrggbb, or null if it did not record one. */
  colourHex: string | null;
  price: number;
  compareAtPrice: number | null;
  currency: string;
  /** null counts for a service (fall & pico, stitching): no stock is kept for it. */
  stock: {
    quantity: number | null;
    reserved: number | null;
    available: number | null;
    sellable: boolean;
  };
}

export interface StorefrontProduct {
  productCode: string;
  title: string;
  /** How it is sold (PLAN-fabrics.md): PIECE everywhere but our online shop, which also gets METRE/PACKET. */
  soldBy: string;
  /** METRE: the smallest sale in centimetres; null = the shop's default. */
  minCut: number | null;
  /** Cloth width in centimetres, when the shop gave one. */
  widthCm: number | null;
  /** Whether cut cloth is taken back (METRE only). */
  cutReturnable: boolean;
  description: string | null;
  category: string;
  productType: string;
  dressType: string | null;
  fabric: string | null;
  /**
   * Woven, block printed, embroidered, and so on.
   *
   * Asked for while a product is added, stored, and shown on the owner's own preview -- and then
   * not sent here, so the one person choosing between two sarees never saw it. For a saree it is
   * a stronger signal than the brand: how it was made is most of what the price is.
   */
  craft: string | null;
  brand: string | null;
  /**
   * More about the piece (16 Dec 2026), as label and value, only on one product (getProduct): saree type, border,
   * pattern, blouse, occasion, the kind's type, and a fabric's details (weaving, zari, pallu, lengths, Silk Mark...).
   */
  moreDetails?: { label: string; value: string }[];
  publishedAt: string | null;
  updatedAt: string;
  images: { url: string; isPrimary: boolean; position: number; variantCode: string | null; kind: string }[];
  variants: StorefrontVariant[];
}

// The two rules for which products are on sale (till, online) live in online-shop/eligible (no import loop).
import { TILL_PRODUCT, ELIGIBLE_PRODUCT } from './online-shop/eligible';
import { listsFor } from './fabric-details';
import { detailsView, kindTypeView, readyMadeOnly, type ListFor } from '../lib/fabric-details';
export { TILL_PRODUCT, ELIGIBLE_PRODUCT };

/**
 * The same rule, applied to a product already in hand rather than as a query.
 *
 * Kept immediately beside ELIGIBLE_PRODUCT because the two must agree: when they were written
 * separately they drifted within the hour, and the symptom was a product visible in the read
 * API while every event about it was silently discarded -- a storefront that could see it but
 * would never be told when it changed.
 */
function isEligible(product: { status: string; trashedAt: Date | null; soldBy?: string | null; sellInShop?: boolean; sellOnline?: boolean }): boolean {
  return product.status === 'ACTIVE' && product.trashedAt === null && product.sellInShop !== false && product.sellOnline !== false && !MEASURED_UNITS.includes(String(product.soldBy ?? 'PIECE'));
}

/*
 * The FEED rule: ELIGIBLE_PRODUCT minus products sold by length or weight (13 Nov 2026, PLAN-fabrics.md 4.5).
 * This feed is read by other websites and the POS till, whose contracts mean pieces: 1250 centimetres of cloth
 * would read as 1,250 pieces. They see such products once their side understands units. Our own online shop does
 * not read this feed (services/online-shop), so fabric still sells there. ELIGIBLE_PRODUCT itself is unchanged,
 * because the online shop's facets share it.
 */
const MEASURED_UNITS = ['METRE', 'KILOGRAM'];
export const FEED_PRODUCT: Prisma.ProductWhereInput = { ...ELIGIBLE_PRODUCT, soldBy: { notIn: MEASURED_UNITS } };
/** The rule for a reader: the till ignores sellOnline; lengths only where asked for. */
function ruleFor(scope: CatalogueScope, withLengths?: boolean): Prisma.ProductWhereInput {
  const base = scope.till ? TILL_PRODUCT : ELIGIBLE_PRODUCT;
  return withLengths ? base : { ...base, soldBy: { notIn: MEASURED_UNITS } };
}

/** Locations in scope, resolved once. An empty scope means all of the tenant's locations. */
async function resolveLocationIds(scope: CatalogueScope): Promise<string[]> {
  if (scope.locationIds.length > 0) return scope.locationIds;
  const all = await prisma.stockLocation.findMany({
    where: { clientId: scope.clientId, active: true },
    select: { id: true }
  });
  return all.map(l => l.id);
}

/**
 * Price for a variant through a scope.
 *
 * A location may override the price (`VariantLocationProfile.priceOverride`). With several
 * locations in scope and different overrides, the lowest is used: it is the price a shopper
 * could actually obtain, and quoting a higher one they cannot get is the worse error.
 */
function resolvePrice(
  variant: { sellingPrice: Prisma.Decimal | null; product: { basePrice: Prisma.Decimal } },
  profiles: { locationId: string; priceOverride: Prisma.Decimal | null }[],
  scopedLocationIds: Set<string>
): number {
  const overrides = profiles
    .filter(p => scopedLocationIds.has(p.locationId) && p.priceOverride !== null)
    .map(p => Number(p.priceOverride));

  if (overrides.length > 0) return Math.min(...overrides);
  if (variant.sellingPrice !== null) return Number(variant.sellingPrice);
  return Number(variant.product.basePrice);
}

/**
 * Stock through a scope, stated rather than left to be derived.
 *
 * `available` is quantity minus what is already promised to someone else. A storefront that
 * subtracts reservations itself will eventually forget to, and oversell.
 *
 * `sellable` additionally requires the variant to be marked available at a scoped location.
 * A variant with no profile row for a location is available there -- `isAvailable` defaults to
 * true, so absence means "nobody has said otherwise", not "hidden".
 */
function resolveStock(
  stocks: { locationId: string; quantity: number; reservedQty: number }[],
  profiles: { locationId: string; isAvailable: boolean }[],
  scopedLocationIds: Set<string>,
  service = false
) {
  const blockedAt = new Set(profiles.filter(p => !p.isAvailable).map(p => p.locationId));
  // A service keeps no count: null, not 0 (a till reads 0 as "none left"). Sellable wherever it is not switched off.
  if (service) return { quantity: null, reserved: null, available: null, sellable: [...scopedLocationIds].some(id => !blockedAt.has(id)) };
  let quantity = 0;
  let reserved = 0;
  for (const s of stocks) {
    if (!scopedLocationIds.has(s.locationId)) continue;
    quantity += s.quantity;
    reserved += s.reservedQty;
  }

  const blocked = new Set(
    profiles.filter(p => !p.isAvailable).map(p => p.locationId)
  );
  const availableSomewhere = [...scopedLocationIds].some(id => !blocked.has(id));

  const available = Math.max(quantity - reserved, 0);
  return { quantity, reserved, available, sellable: availableSomewhere && available > 0 };
}

/*
 * A colour is going into `style="background: ..."` on a page, so only a real hex leaves here.
 * Shops type these by hand: "#8B1A2B", "8b1a2b" and "#8b1a2b " are all meant, and anything that
 * is not a colour at all becomes null rather than something a browser has to guess at.
 */
function normaliseHex(raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw.trim().replace(/^#/, '') : '';
  if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$/i.test(v)) return null;
  const full = v.length === 3 ? v.split('').map(c => c + c).join('') : v;
  return `#${full.toLowerCase()}`;
}

const VARIANT_SELECT = {
  id: true,
  sku: true,
  variantCode: true,
  barcode: true,
  size: true,
  colorName: true,
  // The shade the shop recorded against this variant. A saree shop's "Maroon" is its own maroon,
  // and a swatch guessed from the word is a different colour from the one in the photograph.
  hexCode: true,
  sellingPrice: true,
  compareAtPrice: true,
  stocks: { select: { locationId: true, quantity: true, reservedQty: true } },
  locationProfiles: { select: { locationId: true, isAvailable: true, priceOverride: true } }
} as const;

function toStorefrontVariant(
  variant: any,
  basePrice: Prisma.Decimal,
  scopedLocationIds: Set<string>,
  currency: string,
  service = false
): StorefrontVariant {
  return {
    sku: variant.sku,
    variantCode: variant.variantCode,
    barcode: variant.barcode ?? null,
    size: variant.size ?? null,
    colour: variant.colorName ?? null,
    colourHex: normaliseHex(variant.hexCode),
    price: resolvePrice({ sellingPrice: variant.sellingPrice, product: { basePrice } },
      variant.locationProfiles, scopedLocationIds),
    compareAtPrice: variant.compareAtPrice === null ? null : Number(variant.compareAtPrice),
    currency,
    stock: resolveStock(variant.stocks, variant.locationProfiles, scopedLocationIds, service)
  };
}

/**
 * Everything a product page needs, in one place.
 *
 * The sync feed, the shopper's browse and the single-product read must all return the same shape:
 * when the select was written out at each call site they drifted, and a field added for one was
 * quietly missing from the others.
 */
const PRODUCT_SELECT = {
  id: true, productCode: true, title: true, description: true,
  category: true, productType: true, dressType: true, fabric: true, craft: true, brand: true,
  basePrice: true, isService: true, publishedAt: true, createdAt: true, updatedAt: true, catalogueChangedAt: true,
  soldBy: true, minCut: true, widthCm: true, cutReturnable: true,
  status: true, trashedAt: true, sellInShop: true, sellOnline: true,
  images: {
    // variantId: a photograph may belong to one colour rather than to the product as a whole,
    // which is how a shop shows the green saree when green is chosen.
    //
    // imageType comes back so the CALLER can decide. RAW_UPLOAD is the flat-lay Try-On generated a
    // product's views from; a merchant's own website has always received only the finished ones and
    // still does, while a shop that wants to show everything it uploaded can say so. Filtering here
    // meant neither could choose.
    select: { url: true, isPrimary: true, orderIndex: true, variantId: true, imageType: true, generated: true, view: true },
    /*
     * The photograph the shop CHOSE leads. Then their own photographs, then the generated
     * views, then oldest first.
     *
     * isPrimary first is not a nicety -- it is the whole meaning of the star a shop presses on
     * the Images tab. Without it, marking a different photograph as the main one changed the
     * badge in the admin and nothing at all in the shop, because the shop page shows this list
     * in this order and simply led with whatever came first. Reported by the shop owner, who
     * did exactly that and watched the old picture stay put.
     *
     * generated second, so that among the photographs nobody singled out, a real picture of the
     * real garment comes before a model shot. orderIndex counts WITHIN a colour, so once
     * photographs belonged to colours a plain orderIndex sort left every colour's first
     * photograph tied with every other colour's; createdAt breaks the last tie, because a feed
     * whose order changes between two reads is a gallery that reshuffles itself on a merchant's
     * own website.
     */
    orderBy: [
      { isPrimary: 'desc' as const },
      { generated: 'asc' as const },
      { orderIndex: 'asc' as const },
      { createdAt: 'asc' as const }
    ]
  },
  variants: { select: VARIANT_SELECT }
} satisfies Prisma.ProductSelect;

type ProductRow = Prisma.ProductGetPayload<{ select: typeof PRODUCT_SELECT }>;

/**
 * One row, as everything outside this service sees it.
 *
 * `allPhotos` defaults to false so that every existing caller -- above all a merchant's own website
 * reading the sync feed -- receives exactly what it always has: the finished photographs only.
 * The shop's own page passes true unless its owner has said otherwise.
 */
function toStorefrontProduct(
  p: ProductRow, scoped: Set<string>, currency: string, allPhotos = false
): StorefrontProduct {
  const byVariantId = new Map(p.variants.map(v => [v.id, v.variantCode]));
  /*
   * One entry per photograph PER COLOUR -- not one per file.
   *
   * A photograph of the red saree is registered against red/S, red/M and red/L, so the same url
   * comes back three times. Sent as three entries, a shop's product page would show the same
   * picture three times over and a merchant's own website would receive a gallery of duplicates.
   * Those three are one photograph and collapse to one.
   *
   * TWO COLOURS SHARING A FILE ARE NOT ONE PHOTOGRAPH, and folding them together was a bug that
   * reached a real shop. Every product that existed before photographs belonged to colours had
   * its pictures COPIED onto each variant by the 20260924190000 migration, so both colours of a
   * saree point at the same five files. Collapsing on the url alone kept five rows out of ten
   * and gave each one whichever colour happened to sort first -- so the shop page, which shows
   * the chosen colour's photographs, offered two pictures for one colour and three for the other
   * out of five that both of them have. Reported by a shop owner counting five in the admin and
   * two in their shop.
   *
   * Keyed by colour rather than by variant, because sizes of one colour ARE one photograph and a
   * variant key would put red/S, red/M and red/L back in three times over. A photograph with no
   * variant, or a variant with no colour, keys as the empty colour and still collapses.
   */
  const colourOf = new Map(p.variants.map(v => [v.id, (v.colorName ?? '').trim().toLowerCase()]));
  const visible = allPhotos
    ? p.images
    : p.images.filter(i => i.imageType === 'COVER' || i.imageType === 'GALLERY');
  const seen = new Set<string>();
  const unique = visible.filter(i => {
    const key = `${i.variantId ? (colourOf.get(i.variantId) ?? '') : ''}|${i.url}`;
    return !seen.has(key) && seen.add(key);
  });

  /*
   * The order a shopper meets the photographs in.
   *
   *   1. the one the shop starred       -- whatever it is, that is the shop saying "this one"
   *   2. the model shots, front first    -- front, sitting, side, back
   *   3. the shop's own photographs      -- the flat-lay, the border, the weave
   *
   * The model shots lead because that is what somebody deciding whether to buy a saree wants to
   * see: the garment on a person. The shop's own pictures are the detail they look at second --
   * worth having, and worth having AFTER. This is the opposite of the order the admin's own list
   * used at first, which put the shop's photographs first on the reasoning that a real photograph
   * beats a generated one. True of provenance, wrong for a shop window.
   *
   * Sorted here rather than in the query because "front, sitting, side, back" is not an order any
   * column sorts into -- alphabetically it is back, front, left, right, which is nothing at all.
   */
  const VIEW_ORDER: Record<string, number> = { front: 0, left: 1, right: 2, back: 3 };
  const rank = (i: typeof unique[number]) =>
    i.isPrimary ? -1
      : i.generated ? (VIEW_ORDER[i.view ?? ''] ?? 4)
      : 10;
  const shown = unique
    .map((img, i) => ({ img, i }))
    // Stable inside each group, so the order the shop arranged is kept within it.
    .sort((a, b) => rank(a.img) - rank(b.img) || a.i - b.i)
    .map(x => x.img);
  return {
    productCode: p.productCode,
    title: p.title,
    description: p.description ?? null,
    category: String(p.category),
    productType: String(p.productType),
    dressType: p.dressType ?? null,
    fabric: p.fabric ?? null,
    craft: p.craft ?? null,
    brand: p.brand ?? null,
    /*
     * How it is sold (PLAN-fabrics.md). Only our online shop ever receives a product sold by the metre (other
     * websites and the till get pieces only, FEED_PRODUCT), so for them this is always PIECE. For METRE: stock
     * and quantities are centimetres, prices are per centimetre (price × 100 = per metre), and a sale is a
     * multiple of minCut (null = the shop default, sent as fabricMinCut by the online shop).
     */
    soldBy: (p as any).soldBy ?? 'PIECE',
    minCut: (p as any).minCut ?? null,
    widthCm: (p as any).widthCm ?? null,
    cutReturnable: !!(p as any).cutReturnable,
    publishedAt: p.publishedAt ? p.publishedAt.toISOString() : null,
    updatedAt: p.updatedAt.toISOString(),
    /*
     * `variantCode` rather than the variant's id, because a receiver outside this building should
     * never need one of our ids to make sense of an answer -- the code is what it already has.
     */
    images: shown.map(i => ({
      url: i.url,
      isPrimary: i.isPrimary,
      position: i.orderIndex,
      variantCode: i.variantId ? (byVariantId.get(i.variantId) ?? null) : null,
      /** COVER, GALLERY, or the RAW_UPLOAD a generated set was made from. */
      kind: String(i.imageType)
    })),
    variants: p.variants.map(v => toStorefrontVariant(v, p.basePrice, scoped, currency, p.isService))
  };
}

export class StorefrontCatalogueService {
  /**
   * The shop's currency, stated on every price so a receiver never has to assume.
   *
   * Cached, because this sat on the path of a merchant's own website loading its products:
   * a full round trip to another continent, roughly a second, to fetch the string "INR" --
   * paid by a shopper waiting for the page.
   */
  async getCurrency(clientId: string): Promise<string> {
    return (await getShopSettings(clientId)).currency;
  }

  /**
   * A page of the catalogue.
   *
   * Cursor-based rather than offset-based, and ordered by `[updatedAt, id]`, which gives three
   * things at once: a stable page boundary while products are being edited underneath, an
   * initial sync that can resume after an interruption instead of restarting, and -- with a
   * cursor from last time -- an incremental "what changed since" read. Offset pagination gives
   * none of these; rows shift between pages as the catalogue changes and items are silently
   * skipped.
   */
  /**
   * `withLengths`: also the products sold by the metre or kilogram (ELIGIBLE_PRODUCT instead of FEED_PRODUCT). Only for
   * a reader that said it understands units -- a POS till sending `X-Pos-Units: 1` (16 Nov 2026, PLAN-fabrics.md 4.5).
   * Every other reader, and every till that did not say so, keeps the pieces-only feed it has always had.
   */
  /*
   * `includeLeavers` (the POS till only, 17 Nov 2026): on an INCREMENTAL page (a cursor or `since`), also return the
   * products that changed AND are no longer for sale -- unpublished, binned, made a material, or sold by length for a
   * till that does not do lengths -- each with `listed: false`, so the till stops offering them. Found live on sphl:
   * an unpublished piece never reached the till's incremental page (it was filtered out before "changed since"), so
   * the till kept selling it until a full refresh. Other websites keep the feed they have always had.
   */
  async listProducts(scope: CatalogueScope, opts: { cursor?: string; limit?: number; since?: Date; withLengths?: boolean; includeLeavers?: boolean } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    // Together, not one after the other. Neither needs the other's answer, and waiting for the
    // locations before even asking for the currency spent a whole round trip -- about a second
    // from here -- on nothing. That second is paid by a shopper waiting for the page.
    const [locationIds, currency] = await Promise.all([
      resolveLocationIds(scope),
      this.getCurrency(scope.clientId)
    ]);
    const scoped = new Set(locationIds);

    const decoded = opts.cursor ? decodeCursor(opts.cursor) : null;

    const where: Prisma.ProductWhereInput = {
      clientId: scope.clientId,
      ...(opts.includeLeavers && (opts.cursor || opts.since) ? {} : ruleFor(scope, opts.withLengths)),
      // catalogueChangedAt, not updatedAt (25 Nov 2026): a size's price, stock, a store price, a photo or a reservation
      // never moved the product's updatedAt, so a till's quick pull missed them (migration 20261125150000).
      ...(opts.since ? { catalogueChangedAt: { gte: opts.since } } : {}),
      ...(decoded
        ? {
            OR: [
              { catalogueChangedAt: { gt: decoded.updatedAt } },
              { catalogueChangedAt: decoded.updatedAt, id: { gt: decoded.id } }
            ]
          }
        : {})
    };

    const rows = await prisma.product.findMany({
      where,
      orderBy: [{ catalogueChangedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1, // one extra, purely to know whether another page exists
      select: PRODUCT_SELECT
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    /*
     * The sync feed keeps the shape it has always had, deliberately: a merchant's own website is
     * built against these photographs, and quietly adding flat-lay references to it would put a
     * garment on a table onto somebody's product page without them asking.
     */
    const products: StorefrontProduct[] = page.map(p => {
      const shaped = toStorefrontProduct(p, scoped, currency);
      if (!opts.includeLeavers) return shaped;
      // Still for sale to THIS reader? The same rule as the filter above (lengths only for a till that does them).
      const forSale = (p as any).status === 'ACTIVE' && (p as any).trashedAt === null && (p as any).sellInShop !== false
        && (scope.till || (p as any).sellOnline !== false)
        && (opts.withLengths || !MEASURED_UNITS.includes(String((p as any).soldBy ?? 'PIECE')));
      return { ...shaped, listed: forSale };
    });

    const last = page[page.length - 1];
    return {
      products,
      hasMore,
      // Present even on the last page: a storefront stores it and passes it back later as
      // `since` to ask what has changed, which is how reconciliation and recovery work.
      nextCursor: last ? encodeCursor(last.catalogueChangedAt, last.id) : (opts.cursor ?? null)
    };
  }

  /**
   * The catalogue as a SHOPPER browses it, for the shop's own online shop.
   *
   * Deliberately not `listProducts` with extra arguments. That one is a synchronisation feed: it
   * is ordered by `updatedAt` so a website can page through with a cursor and later ask "what
   * changed since". Ordered that way, a shopper's first page is whatever the shop last edited,
   * which means nothing to them. So this asks a different question of the same data -- and shares
   * everything that must not diverge: which products are eligible, the variant shape, the prices
   * and stock for the scope, and the mapping.
   *
   * Offset paging rather than a cursor, because a shopper jumps to page 3 and back, and the set
   * they are paging is filtered and sorted by their own choices, not by a changing clock.
   */
  async browseProducts(scope: CatalogueScope, opts: {
    q?: string; category?: string;
    /** Several choices per group, each group must hold (services/online-shop/filters.ts). */
    chosen?: Chosen;
    minPrice?: number; maxPrice?: number;
    sort?: 'NEW' | 'PRICE_LOW' | 'PRICE_HIGH' | 'NAME';
    page?: number; limit?: number;
  } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 24, 1), 48);
    const page = Math.max(Number(opts.page) || 1, 1);
    const [locationIds, currency] = await Promise.all([
      resolveLocationIds(scope),
      this.getCurrency(scope.clientId)
    ]);
    const scoped = new Set(locationIds);

    const q = (opts.q ?? '').trim().slice(0, 60);
    /*
     * A price range is what a shopper reads: per piece, or per METRE for cloth (17 Nov 2026). Cloth's stored price is
     * per cm, so Rs 450/m sat at 4.50 and showed under "up to Rs 10". Each unit is compared in its own base: the
     * range divided by the unit's factor (100 for a metre, 1000 for a kilogram).
     */
    const rangeIn = (factor: number) => ({
      ...(opts.minPrice != null ? { gte: opts.minPrice / factor } : {}),
      ...(opts.maxPrice != null ? { lte: opts.maxPrice / factor } : {})
    });
    const priceMatch = (factor: number): Prisma.ProductWhereInput => ({
      OR: [
        { variants: { some: { sellingPrice: rangeIn(factor) } } },
        { basePrice: rangeIn(factor), variants: { some: { sellingPrice: null } } }
      ]
    });
    const where: Prisma.ProductWhereInput = {
      clientId: scope.clientId,
      ...ELIGIBLE_PRODUCT, // the online shop's list: fabric sells there (PLAN-fabrics 4.5)
      ...(opts.category ? { category: opts.category as never } : {}),
      // Each is its own AND entry: spread into one object, a second OR replaced the first, and a price
      // filter was ignored whenever the shopper had also typed a search (Nov 2026).
      AND: [
        ...whereFor(opts.chosen ?? {}),
        // A first cut so the pages are full; the exact rule (`sellable`) is still applied per product by
        // the caller, so this must never drop something sellable: switched off at one store is still
        // sellable at another. (A service keeps no stock and is not sold online: forShopper.)
        ...(scope.hideOutOfStock
          ? [{ variants: { some: { stocks: { some: { locationId: { in: locationIds }, quantity: { gt: 0 } } } } } }]
          : []),
        // The price a shopper sees: the variant's own, or the product's where the variant has none.
        ...(opts.minPrice != null || opts.maxPrice != null
          ? [{
              OR: [
                { soldBy: { notIn: MEASURED_UNITS }, ...priceMatch(1) },
                { soldBy: 'METRE', ...priceMatch(100) },
                { soldBy: 'KILOGRAM', ...priceMatch(1000) }
              ]
            }]
          : []),
        // What a shopper actually types: a name, a fabric, a colour, or the code off a tag.
        ...(q
          ? [{
              OR: [
                { title: { contains: q, mode: 'insensitive' } },
                { fabric: { contains: q, mode: 'insensitive' } },
                { craft: { contains: q, mode: 'insensitive' } },
                { dressType: { contains: q, mode: 'insensitive' } },
                { brand: { contains: q, mode: 'insensitive' } },
                { productCode: { contains: q, mode: 'insensitive' } },
                { variants: { some: { colorName: { contains: q, mode: 'insensitive' } } } }
              ]
            }]
          : [])
      ] as Prisma.ProductWhereInput[]
    };

    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      opts.sort === 'PRICE_LOW' ? [{ basePrice: 'asc' }, { id: 'asc' }]
      : opts.sort === 'PRICE_HIGH' ? [{ basePrice: 'desc' }, { id: 'asc' }]
      : opts.sort === 'NAME' ? [{ title: 'asc' }, { id: 'asc' }]
      // Newest first is what a returning customer wants to see, and what "new arrivals" means.
      : [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'asc' }];

    /*
     * Price order is by the price a shopper reads (per metre for cloth), which the database cannot sort by: cloth's
     * per-cm 4.50 came first as "cheapest". For the two price sorts, the matching products' prices and units are
     * read (light: three columns), ordered here, and only the page asked for is loaded.
     */
    const priceSort = opts.sort === 'PRICE_LOW' || opts.sort === 'PRICE_HIGH';
    const sortedIds = priceSort
      ? (await prisma.product.findMany({ where, select: { id: true, basePrice: true, soldBy: true } }))
          .map(k => ({ id: k.id, shown: Number(k.basePrice) * (k.soldBy === 'METRE' ? 100 : k.soldBy === 'KILOGRAM' ? 1000 : 1) }))
          .sort((a, b) => (opts.sort === 'PRICE_LOW' ? a.shown - b.shown : b.shown - a.shown) || a.id.localeCompare(b.id))
          .map(k => k.id)
      : null;
    const [total, rows] = sortedIds
      ? await (async () => {
          const ids = sortedIds.slice((page - 1) * limit, page * limit);
          const found = await prisma.product.findMany({ where: { id: { in: ids } }, select: PRODUCT_SELECT });
          const at = new Map(ids.map((id, i) => [id, i]));
          return [sortedIds.length, found.sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0))] as const;
        })()
      : await Promise.all([
      prisma.product.count({ where }),
      prisma.product.findMany({
        where,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
        select: PRODUCT_SELECT
      })
    ]);

    return {
      products: rows.map(p => toStorefrontProduct(p, scoped, currency, scope.allPhotos === true)),
      page,
      limit,
      total,
      hasMore: page * limit < total
    };
  }

  /** One product by its public code, for a storefront filling a gap it noticed. */
  /** `withLengths`: our own online shop, which sells by the metre; other websites and the till get pieces only. */
  async getProduct(scope: CatalogueScope, productCode: string, opts: { withLengths?: boolean } = {}): Promise<StorefrontProduct | null> {
    // Together, not one after the other. Neither needs the other's answer, and waiting for the
    // locations before even asking for the currency spent a whole round trip -- about a second
    // from here -- on nothing. That second is paid by a shopper waiting for the page.
    const [locationIds, currency] = await Promise.all([
      resolveLocationIds(scope),
      this.getCurrency(scope.clientId)
    ]);
    const scoped = new Set(locationIds);

    const p = await prisma.product.findFirst({
      where: { clientId: scope.clientId, productCode, ...ruleFor(scope, opts.withLengths) },
      select: PRODUCT_SELECT
    });
    if (!p) return null;
    const shaped = toStorefrontProduct(p, scoped, currency, scope.allPhotos === true);
    // More about it, read apart so the lists and other websites' feeds stay exactly as they were.
    const more = await prisma.product.findUnique({ where: { id: (p as any).id }, select: { kind: true, kindType: true, fabricDetails: true, weave: true, pattern: true, border: true, blouse: true, occasions: true } });
    if (more) shaped.moreDetails = await moreDetailsOf(scope.clientId, more);
    return shaped;
  }

  /**
   * Many products by code in ONE read, each exactly as getProduct would give it (the same eligibility, prices, stock
   * and photographs). For a page that shows pieces of many reels at once: asking one by one was a read per piece.
   * No order is promised; a code that is not a product a shopper may see is simply absent.
   */
  async getProducts(scope: CatalogueScope, productCodes: string[], opts: { withLengths?: boolean } = {}): Promise<StorefrontProduct[]> {
    const codes = [...new Set(productCodes.filter(c => typeof c === 'string' && c.trim()))];
    if (!codes.length) return [];
    const [locationIds, currency] = await Promise.all([
      resolveLocationIds(scope),
      this.getCurrency(scope.clientId)
    ]);
    const scoped = new Set(locationIds);
    const rows = await prisma.product.findMany({
      where: { clientId: scope.clientId, productCode: { in: codes }, ...ruleFor(scope, opts.withLengths) },
      select: PRODUCT_SELECT
    });
    return rows.map(p => toStorefrontProduct(p, scoped, currency, scope.allPhotos === true));
  }

  /**
   * The stock half of a variant, through a scope. Used when raising a stock event, so an event
   * and the read API can never disagree about what "available" means.
   */
  async variantStockForScope(scope: CatalogueScope, variantId: string) {
    const locationIds = await resolveLocationIds(scope);
    const scoped = new Set(locationIds);

    const variant = await prisma.productVariant.findFirst({
      where: { id: variantId, clientId: scope.clientId },
      select: {
        sku: true,
        product: { select: { productCode: true, status: true, trashedAt: true, isService: true, soldBy: true, sellInShop: true, sellOnline: true } },
        stocks: { select: { locationId: true, quantity: true, reservedQty: true } },
        locationProfiles: { select: { locationId: true, isAvailable: true, priceOverride: true } }
      }
    });
    if (!variant) return null;

    return {
      sku: variant.sku,
      productCode: variant.product.productCode,
      /**
       * Whether the storefront should be told about this at all.
       *
       * Must stay the same rule as ELIGIBLE_PRODUCT above. Having written it twice, it
       * immediately drifted -- this copy still demanded publishedAt after the query stopped
       * doing so, which made the read API show a product while events about it were silently
       * dropped. Expressed against the same fields so the two are checkable side by side.
       */
      eligible: isEligible(variant.product),
      stock: resolveStock(variant.stocks, variant.locationProfiles, scoped, variant.product.isService)
    };
  }
}

/**
 * Cursors are opaque to the caller by design -- base64 of `updatedAt|id` -- so the pagination
 * key can change later without every integrator having built a dependency on its shape.
 */
function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(`${updatedAt.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { updatedAt: Date; id: string } | null {
  try {
    const [iso, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    const updatedAt = new Date(iso);
    if (!id || Number.isNaN(updatedAt.getTime())) return null;
    return { updatedAt, id };
  } catch {
    return null;
  }
}

export const storefrontCatalogueService = new StorefrontCatalogueService();

/** A product's "more about it" as words for a shopper (16 Dec 2026). The shop's own list words when it has fabric details. */
export type MoreSource = { kind: string | null; kindType: unknown; fabricDetails: unknown; weave: string | null; pattern: string | null; border: string | null; blouse: string | null; occasions: string[] };
export async function moreDetailsOf(clientId: string, p: MoreSource, given?: ListFor) {
  const needWords = !!p.kindType || !!p.fabricDetails;
  const words = given ?? (needWords ? await listsFor(clientId) : readyMadeOnly);
  const fd = detailsView(p.fabricDetails, words) as Record<string, any>;
  const kt = kindTypeView(p.kind, p.kindType, words);
  const one = (v: any) => (v && typeof v === 'object' && 'label' in v ? String(v.label) : v == null ? null : String(v));
  const rows: [string, string | null][] = [
    [p.kind ? `${p.kind.replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase())} type` : 'Type', kt?.label ?? null],
    ['Saree type', p.weave], ['Weaving', one(fd.weaving)], ['Border', p.border], ['Border width', one(fd.borderWidth)],
    ['Pallu', one(fd.pallu)], ['Pattern', p.pattern], ['Zari', one(fd.zari)], ['Zari colour', one(fd.zariColour)],
    ['Blouse', p.blouse], ['Saree length', fd.sareeLengthM != null ? `${fd.sareeLengthM} m` : null],
    ['Blouse piece', fd.blouseLengthM != null ? `${fd.blouseLengthM} m` : null],
    ['Occasion', (p.occasions ?? []).join(', ') || null],
    ['Silk Mark', fd.silkMarkNo ?? null], ['Handloom Mark', fd.handloomMarkNo ?? null], ['India Handloom Brand', fd.indiaHandloomBrandNo ?? null]
  ];
  return rows.filter((r): r is [string, string] => !!r[1]).map(([label, value]) => ({ label, value }));
}

/**
 * The catalogue as a till needs it.
 *
 * This is the storefront feed with four tax fields and integer paise, not a second catalogue. The
 * storefront feed already solved the hard parts -- scoping to a connection's locations, the
 * per-location price override, `available` as quantity minus what is promised to someone else,
 * and the cursor/`since` paging a sync client needs. Writing a second one would mean two answers
 * to "what does this variant cost here", and they would disagree the first time somebody changed
 * one of them.
 *
 * WHAT A TILL NEEDS THAT A WEBSITE DOES NOT:
 *
 *   hsn, taxRateBps      every bill line must carry them, and a website never prints a bill
 *   taxSlabbed           so the POS can warn when a stitched piece over Rs 2,500 is set to 5%
 *   priceIsExclusive     whether the shop typed the price with tax in it or not
 *   pricePaise           an integer. A till adds and splits money thousands of times a day and
 *                        cannot afford a float doing it
 *
 * THE RATE IS USED AS GIVEN. Whatever the shop typed on the product is what gets charged --
 * nothing here works a rate out from a price. That was settled on the owner's instruction, and it
 * removed a case with no answer: a stitched piece priced inclusive of tax between Rs 2,625 and
 * Rs 2,950 was above the Rs 2,500 threshold at 5% and below it at 18%.
 */

import { pieceRate, LOW_PIECE_RATE, HIGH_PIECE_RATE, PIECE_THRESHOLD_MINOR } from '../pricing/tax';
import { prisma } from '../../lib/prisma';
import { moreDetailsOf } from '../storefront-catalogue.service';
import { listsFor } from '../fabric-details';
import { detailsView, kindTypeView, readyMadeOnly } from '../../lib/fabric-details';
import { storefrontCatalogueService, type CatalogueScope } from '../storefront-catalogue.service';
import { toMinor } from '../pricing/money';
import { isMeasured, unitOf, factorOf } from '../../lib/units';

export interface PosVariantTax {
  hsn: string | null;
  taxRateBps: number | null;
  taxSlabbed: boolean;
  priceIsExclusive: boolean;
}

/**
 * The tax standing of every variant in a page, in one query.
 *
 * Per-variant lookups would be a query per line of a catalogue sync, which for a shop with four
 * hundred sarees is four hundred round trips to Singapore. The variant's own code wins over the
 * product's, because a saree sold with a stitched blouse is two different things on one invoice.
 */
async function taxByVariantCode(
  clientId: string,
  variantCodes: string[]
): Promise<Map<string, PosVariantTax>> {
  if (!variantCodes.length) return new Map();

  const rows = await prisma.productVariant.findMany({
    where: { clientId, variantCode: { in: variantCodes } },
    select: {
      variantCode: true,
      hsnCode: true,
      taxRateBps: true,
      product: {
        select: { hsnCode: true, taxRateBps: true, taxSlabbed: true, priceIsExclusive: true }
      }
    }
  });

  return new Map(rows.map(v => [v.variantCode, {
    hsn: v.hsnCode ?? v.product.hsnCode ?? null,
    taxRateBps: v.taxRateBps ?? v.product.taxRateBps ?? null,
    taxSlabbed: Boolean(v.product.taxSlabbed),
    priceIsExclusive: Boolean(v.product.priceIsExclusive)
  }]));
}

/** One page of the catalogue, with tax and integer paise on every variant. */
export async function listForPos(
  scope: CatalogueScope,
  paging: { cursor?: string; limit?: number; since?: Date },
  /** The till said it understands units (X-Pos-Units: 1): metre and kilogram products are in, with their unit. */
  opts: { units?: boolean } = {}
) {
  // includeLeavers: an incremental page also names what LEFT the catalogue (listed:false), so the till drops it.
  const page = await storefrontCatalogueService.listProducts({ ...scope, till: true }, { ...paging, withLengths: !!opts.units, includeLeavers: true });

  const codes = page.products.flatMap((p: any) => p.variants.map((v: any) => v.variantCode));
  const tax = await taxByVariantCode(scope.clientId, codes);
  const more = await moreByProduct(scope.clientId, page.products.map((p: any) => p.productCode));

  const products = page.products.map((p: any) => ({
    ...p,
    // Fabric details and more (16 Dec 2026): words to search and show (the POS owner: never printed on the bill), and the keys behind them.
    ...(more.get(p.productCode) ?? { moreDetails: [], kindType: null, fabricDetails: {} }),
    variants: p.variants.map((v: any) => {
      const t = tax.get(v.variantCode) ?? {
        hsn: null, taxRateBps: null, taxSlabbed: false, priceIsExclusive: false
      };
      return {
        ...v,
        /*
         * Integer paise beside the rupee figure rather than instead of it. The storefront's own
         * `price` stays exactly as it was, because the online shop reads this same feed and a
         * changed field there is a changed price on a live page.
         */
        pricePaise: toMinor(v.price),
        compareAtPricePaise: v.compareAtPrice == null ? null : toMinor(v.compareAtPrice),
        /*
         * Sold by length or weight (only for a till that sent X-Pos-Units: 1). pricePaise above is per BASE unit --
         * per centimetre for METRE (Rs 450/m = 450 paise per cm) -- so qty (in cm) x pricePaise is the line, the same
         * arithmetic as pieces. pricePerUnitPaise is the per-metre figure to SHOW ("Rs 450 / m").
         */
        ...(opts.units && isMeasured(p.soldBy) ? {
          // returnable: the owner's "Cut cloth can be returned" on the product, so the till can say no before trying.
          unit: { soldBy: p.soldBy, base: unitOf(p.soldBy).base, factor: factorOf(p.soldBy), minCut: p.minCut ?? null, returnable: !!p.cutReturnable },
          pricePerUnitPaise: toMinor(v.price) * factorOf(p.soldBy)
        } : {}),
        hsn: t.hsn,
        // A stitched garment (30 Nov 2026): the rate for one piece at this price -- 5% up to Rs 2,500 before GST, 18%
        // above. A discount that takes a piece under the line changes it: taxRule says how to work it out again.
        taxRateBps: t.taxSlabbed ? pieceRate(toMinor(v.price), t.priceIsExclusive) : t.taxRateBps,
        taxSlabbed: t.taxSlabbed,
        ...(t.taxSlabbed ? { taxRule: { perPiece: true, lowRateBps: LOW_PIECE_RATE, highRateBps: HIGH_PIECE_RATE, thresholdPaise: PIECE_THRESHOLD_MINOR, onValueBeforeGst: true } } : {}),
        priceIsExclusive: t.priceIsExclusive,
        /*
         * Can a till sell this right now? A product that left the catalogue since the last sync
         * appears on an incremental page with eligible:false, so the till stops offering it
         * rather than quietly keeping a copy nobody deleted.
         */
        eligible: Boolean(v.stock?.sellable) && (p as any).listed !== false
      };
    })
  }));

  return { ...page, products };
}

/**
 * Live availability for a handful of codes.
 *
 * Separate from the catalogue because they change at completely different rates: a name or an HSN
 * changes about never, and a quantity changes every time anybody sells anything. A till caches the
 * first hard and asks for the second when it matters -- which is the last few pieces, not every
 * keystroke.
 */
export async function stockForPos(scope: CatalogueScope, variantCodes: string[]) {
  const wanted = [...new Set(variantCodes.map(c => String(c).trim()).filter(Boolean))].slice(0, 200);
  if (!wanted.length) return [];

  const locationIds = scope.locationIds;

  const variants = await prisma.productVariant.findMany({
    where: { clientId: scope.clientId, variantCode: { in: wanted } },
    select: {
      variantCode: true,
      sku: true,
      product: { select: { isService: true } },
      stocks: {
        where: locationIds.length ? { locationId: { in: locationIds } } : undefined,
        select: { quantity: true, reservedQty: true, locationId: true }
      }
    }
  });

  return variants.map(v => {
    // A service keeps no count: null, as in the catalogue, never 0 ("none left").
    if (v.product.isService) return { variantCode: v.variantCode, sku: v.sku, quantity: null, reserved: null, available: null };
    const quantity = v.stocks.reduce((s, r) => s + r.quantity, 0);
    const reserved = v.stocks.reduce((s, r) => s + r.reservedQty, 0);
    return {
      variantCode: v.variantCode,
      sku: v.sku,
      quantity,
      reserved,
      // What a till may actually promise a customer standing in front of it.
      available: Math.max(0, quantity - reserved)
    };
  });
}

/**
 * "More about it" for a page of the till's catalogue in two reads (16 Dec 2026, asked by the POS session):
 *   moreDetails   [{ label, value }] in words -- saree type, border, pallu, zari, lengths, Silk Mark / Handloom numbers
 *   kindType      { key, label } | null -- the sort of its kind (a Border is Temple...)
 *   fabricDetails { material: { key, label }, work: [...], sareeLengthM, silkMarkNo, ... } -- the keys, for exact search
 */
async function moreByProduct(clientId: string, productCodes: string[]) {
  const out = new Map<string, { moreDetails: { label: string; value: string }[]; kindType: unknown; fabricDetails: unknown }>();
  if (!productCodes.length) return out;
  const rows = await prisma.product.findMany({ where: { clientId, productCode: { in: productCodes } },
    select: { productCode: true, kind: true, kindType: true, fabricDetails: true, weave: true, pattern: true, border: true, blouse: true, occasions: true } });
  const words = rows.some(r => r.kindType || r.fabricDetails) ? await listsFor(clientId) : readyMadeOnly;
  for (const r of rows) {
    out.set(r.productCode, {
      moreDetails: await moreDetailsOf(clientId, r as any, words),
      kindType: kindTypeView(r.kind, r.kindType, words),
      fabricDetails: detailsView(r.fabricDetails, words)
    });
  }
  return out;
}

import { z } from 'zod';
import { isWholePaise, PAISA_MESSAGE } from './money';
import { ProductCategory, ProductType, ProductStatus } from '@prisma/client';

/** Trimmed text, and nothing at all when it is only spaces: stored as null, not "". */
const blankIsNone = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim()) : v),
  z.string().nullable().optional()
);

// The fields alone; the create rule below and the update schema are both built from them.
const productFields = z.object({
  productCode: z.string().optional(),
  // Trimmed BEFORE the length is checked. `min(1)` counted the spaces, so a title of "   " was
  // accepted and saved, and the product then sat in every list as a blank row -- impossible to
  // find by searching and awkward even to click on.
  //
  // In the schema rather than the service so it applies everywhere this schema is used,
  // including the partial update derived from it further down.
  title: z.string().trim().min(1, "Give the product a name"),
  description: z.string().optional(),
  category: z.nativeEnum(ProductCategory),
  productType: z.nativeEnum(ProductType),
  // A blank word is "none", never "": a "" kind became a pill with no words on the shop (17 Nov 2026).
  dressType: blankIsNone,
  fabric: blankIsNone,
  craft: blankIsNone,
  brand: blankIsNone,
  // More about it (30 Nov 2026): occasions (several), weave, pattern, border, blouse -- from the shop's catalogue lists.
  occasions: z.array(z.string().trim().min(1).max(60)).max(12, 'Choose at most 12 occasions.').optional(),
  // On Google (30 Nov 2026): optional; empty = made from the details. Search words: what people type.
  seoTitle: z.union([z.string().trim().max(70, 'Keep the Google title to 70 letters: Google cuts the rest.'), z.null()]).optional().transform(v => (v ? v : v === '' ? null : v)),
  seoDescription: z.union([z.string().trim().max(160, 'Keep the Google description to 160 letters: Google cuts the rest.'), z.null()]).optional().transform(v => (v ? v : v === '' ? null : v)),
  searchWords: z.array(z.string().trim().min(2, 'A search word needs at least 2 letters.').max(40, 'Keep each search word under 40 letters.')).max(10, 'Up to 10 search words.').optional(),
  weave: blankIsNone,
  pattern: blankIsNone,
  border: blankIsNone,
  blouse: blankIsNone,
  // Fabric details (16 Dec 2026, lib/fabric-details.ts): checked in full by the product service against the shop's lists.
  kindType: z.union([z.string().max(60), z.null()]).optional(),
  fabricDetails: z.union([z.record(z.string(), z.unknown()), z.null()]).optional(),

  /*
   * GST. Optional everywhere, because a DRAFT is a save-point for something unfinished and a shop
   * that is not GST-registered never needs any of it. What stops an unfinished product reaching a
   * tax invoice is buildBill, not this schema -- refusing here would block saving a draft, which
   * is the same mistake basePrice once made.
   *
   * 4, 6 or 8 digits: the length is the shop's own choice of precision, and what gets PRINTED is
   * trimmed to 4 or 6 by turnover.
   */
  hsnCode: z.string().trim().regex(/^\d{4}$|^\d{6}$|^\d{8}$/, 'An HSN code is 4, 6 or 8 digits.').optional().or(z.literal('')),
  /** Basis points: 500 = 5%, 1800 = 18%, 0 = exempt. */
  // null clears it ("Not set" on the edit screen, 30 Nov 2026).
  taxRateBps: z.number().int().min(0, 'A tax rate cannot be negative.').max(10000, 'A tax rate cannot be more than 100%.').nullable().optional(),
  /** True for stitched apparel, where the rate depends on what one piece sells for. */
  taxSlabbed: z.boolean().optional(),
  isService: z.boolean().optional(),
  // priceIsExclusive is no longer accepted: prices are always tax-inclusive (the rate is used as
  // typed, PLAN-gst.md), and a before-GST price makes the POS refuse the item. Dropped silently.
  // Non-negative here, with the "must be positive" rule applied below only to products
  // that are actually going live. A DRAFT is a save-point for something unfinished -- the
  // price is often the last thing decided -- and every comparable catalogue (Shopify, Zoho)
  // lets you park one without it. Requiring it here meant Save as Draft could only ever
  // 400, since the review screen offers drafts before pricing is settled.
  /*
   * How it is sold (13 Nov 2026, PLAN-fabrics.md): PIECE (the default), METRE, PACKET. Checked in full by
   * services/fabrics (the shop's switch, no unit change once there is stock or sales); the shape only here.
   * Lengths are in base units: minCut and rollSize in centimetres for a metre product, widthCm in centimetres.
   */
  soldBy: z.string().optional(),
  kind: z.string().nullable().optional(),
  minCut: z.number().int().nullable().optional(),
  widthCm: z.number().int().nullable().optional(),
  rollSize: z.number().int().nullable().optional(),
  cutReturnable: z.boolean().optional(),
  // Off = a material: counted and used, never sold anywhere (PLAN-boutique-sync.md). priceOwner is never taken from here.
  sellInShop: z.boolean().optional(),
  // Sold online too (PLAN-sell-online.md). Off: at the till only.
  sellOnline: z.boolean().optional(),
  basePrice: z.number().nonnegative("Base price cannot be negative").max(99999999.99, 'That price is too large. The most a piece can cost is ₹9,99,99,999.').refine(isWholePaise, PAISA_MESSAGE),
  status: z.nativeEnum(ProductStatus).optional()
});

export const createProductSchema = productFields.superRefine((val, ctx) => {
  // Anything that is not explicitly a draft is going into the sellable catalogue, so it
  // still needs a real price. Publishing a draft later goes through the same check.
  if (val.status !== ProductStatus.DRAFT && !(val.basePrice > 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['basePrice'],
      message: "Base price must be positive to publish -- save it as a draft instead"
    });
  }
});

// A partial update has no complete picture of the product, so the publish-price rule above belongs to creation and to
// the status transition, not here. (No field here has a default: zod 4 would fill defaults into a partial.)
export const updateProductSchema = productFields.partial();

export const productQuerySchema = z.object({
  page: z.preprocess((val) => val === undefined ? 1 : parseInt(String(val), 10), z.number().min(1).default(1)),
  limit: z.preprocess((val) => val === undefined ? 20 : parseInt(String(val), 10), z.number().min(1).max(100).default(20)),
  search: z.string().optional(),
  status: z.nativeEnum(ProductStatus).optional(),
  category: z.nativeEnum(ProductCategory).optional(),
  sortBy: z.enum(['createdAt', 'updatedAt', 'title', 'basePrice']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc')
});

import { z } from 'zod';
import { isWholePaise, PAISA_MESSAGE } from './money';

// The fields, with NO defaults: zod 4 fills a default in even when the field is optional, so an update built with
// .partial() from a schema with defaults would send quantity 0 / reorder level 5 on every edit (3 Dec 2026).
const variantFields = z.object({
  sku: z.string().trim().min(1, "Give the variant an SKU"),
  size: z.string().optional(),
  colorName: z.string().optional(),
  hexCode: z.string().optional(),
  quantity: z.number().int().min(0),
  reorderLevel: z.number().int().min(0),
  priceOverride: z.number().positive().refine(isWholePaise, PAISA_MESSAGE).optional(),
  // The price a customer actually pays for this specific size/color, and what it cost
  // to acquire -- previously accepted nowhere (silently stripped by this schema), so a
  // variant could never have its own price even though the DB column existed.
  // Nullable (not just optional): clearing the field is a real, supported action --
  // it removes the variant-specific override and falls back to the product's basePrice
  // (see resolveVariantForLocation) -- not merely "no value sent".
  sellingPrice: z.number().positive().max(99999999.99, 'That price is too large. The most a piece can cost is ₹9,99,99,999.').refine(isWholePaise, PAISA_MESSAGE).nullable().optional(),
  costPrice: z.number().positive().max(99999999.99, 'That price is too large. The most a piece can cost is ₹9,99,99,999.').refine(isWholePaise, PAISA_MESSAGE).nullable().optional(),
  locationId: z.string().optional()
});

/** A new variant: no quantity means 0, no reorder level means 5. */
export const createVariantSchema = variantFields.extend({
  quantity: z.number().int().min(0).default(0),
  // Not sent: the shop's own number (Settings, Low stock warning).
  reorderLevel: z.number().int().min(0).optional()
});

/** An edit: only what is sent changes (no defaults here). */
export const updateVariantSchema = variantFields.partial();

export const bulkCreateVariantSchema = z.object({
  variants: z.array(createVariantSchema).min(1, "At least one variant is required"),
  locationId: z.string().optional(),
  applyToAllLocations: z.boolean().optional().default(false),
  // Who these are bought from. Optional -- plenty of stock is made in-house or has no
  // supplier worth recording -- but until now there was no way to say it at all: the link
  // was only ever created as a side effect of raising a purchase order, so every supplier's
  // item list stayed empty until after you had already ordered from them.
  supplierId: z.string().optional()
});

export const bulkUpdateVariantSchema = z.object({
  updates: z.array(z.object({
    sku: z.string().trim().min(1, "Give the variant an SKU"),
    quantity: z.number().int().min(0).optional(),
    priceOverride: z.number().positive().refine(isWholePaise, PAISA_MESSAGE).optional(),
    sellingPrice: z.number().positive().refine(isWholePaise, PAISA_MESSAGE).optional(),
    costPrice: z.number().positive().refine(isWholePaise, PAISA_MESSAGE).optional(),
    reorderLevel: z.number().int().min(0).optional(),
  }))
    .min(1, "At least one update is required")
    // A ceiling, because this endpoint is a loop over rows and each row is several database
    // round trips. Without one, a single request could queue unbounded work on a pool shared
    // with every other tenant -- so one merchant's oversized file becomes everyone's outage.
    // Two thousand covers any real catalogue file; larger ones should be split, and the
    // message says so rather than failing at some opaque timeout later.
    .max(2000, "Too many rows in one request. Split the file into batches of 2000 or fewer."),
  // Where a `quantity` applies. A quantity is a level at one place, and a business with a
  // warehouse and a shop has no single obvious answer, so the caller states it. Ownership is
  // checked against the tenant before it is used. Optional: a file that only sets prices or
  // reorder levels changes properties of the variant itself and needs no location.
  locationId: z.string().uuid().optional()
});

import { z } from 'zod';
import { isWholePaise, PAISA_MESSAGE } from './money';

export const purchaseOrderCreateSchema = z.object({
  supplierId: z.string().min(1, "Supplier ID is required"),
  // The store the order is for. Optional: without one it is the store selected at the top of the app.
  // Blank is the same as not given: a shop with no store yet sends an empty picker.
  locationId: z.preprocess(v => (v === '' ? null : v), z.string().min(1).optional().nullable()),
  expectedDeliveryDate: z.string().datetime().optional().nullable().or(z.date().optional()),
  notes: z.string().optional().nullable(),
  items: z.array(z.object({
    // An item already in the shop (variantId), or a new one made with the order (newItem, 22 Dec 2026; checked in words
    // by services/new-item.ts).
    variantId: z.string().min(1, "Variant ID is required").optional(),
    newItem: z.object({
      title: z.unknown().optional(), color: z.unknown().optional(), size: z.unknown().optional(), sellingPrice: z.unknown().optional(),
      category: z.unknown().optional(), dressType: z.unknown().optional()
    }).optional(),
    // Capped, because a number past what the column holds failed deep inside the database as a
    // server error -- and still burned a purchase order number on the way.
    orderedQty: z.number().int('Order whole pieces.').positive("Quantity must be positive")
      .max(1_000_000, 'That is more pieces than any delivery can hold. Check the quantity.'),
    unitPrice: z.number().min(0, "Unit price must be >= 0")
      .max(10_000_000, 'That price looks wrong. Enter what one piece costs.')
      // The unit price column has no scale, so ₹10.555 was stored as typed and printed raw.
      .refine(isWholePaise, PAISA_MESSAGE),
    productTitle: z.string().optional().nullable(),
    color: z.string().optional().nullable(),
    size: z.string().optional().nullable()
  }).refine(i => !!i.variantId || !!i.newItem, { message: 'Choose an item for each line, or add it as a new item.' }))
    .min(1, "At least one item is required")
    .refine(items => { const ids = items.filter(i => i.variantId).map(i => i.variantId); return new Set(ids).size === ids.length; }, {
      message: 'The same item is on the order twice. Change its quantity instead.'
    })
});

export const purchaseOrderDeliverToSchema = z.object({
  locationId: z.string({ error: (iss) => (iss.input === undefined ? 'Choose the store this order is for.' : undefined) }).min(1, 'Choose the store this order is for.')
});

export const purchaseOrderReceiveSchema = z.object({
  receipts: z.array(z.object({
    poItemId: z.string().min(1, "PO Item ID is required"),
    // Whole pieces. 2.5 used to pass here and then fail against the integer column as a
    // database error, which is a 500 for what is only a typing mistake.
    quantityReceived: z.number().int('Whole pieces only.').min(0, "Quantity must be >= 0"),
    locationId: z.string().optional().nullable()
  })).min(1, "At least one receipt is required"),
  locationId: z.string().optional().nullable(),
  // Who took the goods. Required: a receipt handed to a supplier has to name somebody, and the
  // account entering it is often not the person who signed for the boxes.
  receivedByName: z.string({ error: (iss) => (iss.input === undefined ? 'Enter the name of the person who received the goods.' : undefined) })
    .trim().min(2, 'Enter the name of the person who received the goods.').max(80, 'Keep the name under 80 characters.'),
  receivedByPhone: z.string().trim().max(20, 'That phone number is too long.')
    .regex(/^[0-9+()\-\s]*$/, 'Use digits, spaces, + and - only for the phone number.').optional().nullable(),
  supplierReference: z.string().trim().max(80, 'Keep the invoice or challan number under 80 characters.').optional().nullable(),
  notes: z.string().trim().max(500, 'Keep the note under 500 characters.').optional().nullable(),
  requestKey: z.string().trim().min(8).max(100).optional().nullable()
});

import { Prisma } from '@prisma/client';
import { generateSequentialCode } from '../../utils/codeGenerator';
import { lowStockAtOf } from '../low-stock.service';
import { Actor, Db, problem, toPaise } from './rules';

/**
 * New items straight from "Receive on credit" (22 Dec 2026, owner: "if we take completely new things from the
 * supplier, then how?"). Before this, every line had to be a product already in the shop, so a delivery of all-new
 * sarees meant leaving the delivery, adding each product by hand, then starting over.
 *
 * A line may now carry `newItem` instead of `variantId`: a name, the selling price, and optionally colour, size,
 * category and dress style. The product is made INSIDE the delivery's own transaction, so a refused delivery leaves no
 * empty product behind. It is a DRAFT (no photo yet, as "Add many" makes them): the till and the counter sell drafts;
 * the online shop waits for a photo. HSN is left empty on purpose, as for every product made without the form: the
 * shop confirms it (pricing/hsn.ts says why it is never guessed). By the piece only: cloth by the metre needs its cut
 * and width, so it is added on Add product first.
 */

export type NewItemIn = {
  title?: unknown; color?: unknown; size?: unknown; sellingPrice?: unknown; category?: unknown; dressType?: unknown;
};

const CATEGORIES = ['WOMEN', 'MEN', 'KIDS', 'UNISEX'];
const text = (v: unknown, max: number) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);

/** The same SKU rule as the import and the form: PRD-0001-DRED-FREESIZE. */
function skuOf(productCode: string, color: string, size: string) {
  const words = color.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  const part = !words.length ? '' : words.length === 1 ? words[0].slice(0, 3)
    : (words.slice(0, -1).map(w => w[0]).join('') + words[words.length - 1].slice(0, 3)).slice(0, 6);
  const sz = size.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return `${productCode}-${part || 'STD'}-${sz || 'STD'}`;
}

/** Checked before anything is written, so the first wrong line is named and nothing is made. */
export function checkNewItem(raw: NewItemIn, a: Actor, n: number) {
  if (!a.mayAddProducts) throw problem('You can receive items already in the shop, but adding new products needs the "Add products" permission. Ask the owner.', 403);
  const title = text(raw?.title, 120);
  const label = title || `New item ${n}`;
  if (title.length < 2) throw problem(`Give new item ${n} a name, for example "Kanchi silk saree".`);
  const color = text(raw?.color, 40);
  const size = text(raw?.size, 20) || 'Free Size';
  const pricePaise = toPaise(raw?.sellingPrice);
  if (pricePaise == null || pricePaise <= 0) throw problem(`Enter the selling price of ${label}: what a customer pays (more than ₹0).`);
  const category = text(raw?.category, 10).toUpperCase() || 'WOMEN';
  if (!CATEGORIES.includes(category)) throw problem(`Choose who ${label} is for: Women, Men, Kids or Everyone.`);
  const dressType = text(raw?.dressType, 60) || null;
  return { title, color, size, pricePaise, category, dressType };
}

/** Makes the product and its one item (colour + size), with no stock: the delivery brings the stock in. */
export async function makeNewItem(tx: Db, a: Actor, item: ReturnType<typeof checkNewItem>) {
  const code = await generateSequentialCode(a.clientId, 'PRD', 'PRODUCT', tx as any);
  const slug = `${item.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '') || 'item'}-${code.toLowerCase()}`;
  const price = new Prisma.Decimal(item.pricePaise / 100);
  const product = await tx.product.create({
    data: {
      clientId: a.clientId, productCode: code, slug, title: item.title, category: item.category as any,
      productType: 'READY_TO_WEAR', dressType: item.dressType, basePrice: price, status: 'DRAFT'
    },
    select: { id: true, productCode: true }
  });
  const variantCode = await generateSequentialCode(a.clientId, 'VAR', 'VARIANT', tx as any);
  const variant = await tx.productVariant.create({
    data: {
      clientId: a.clientId, productId: product.id, sku: skuOf(product.productCode, item.color, item.size), variantCode,
      size: item.size, colorName: item.color || null, sellingPrice: price, reorderLevel: await lowStockAtOf(a.clientId)
    },
    select: { id: true }
  });
  return { productId: product.id, variantId: variant.id };
}

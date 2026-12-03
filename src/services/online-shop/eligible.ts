import { Prisma } from '@prisma/client';

// Moved here from storefront-catalogue.service (3 Dec 2026, engineering audit M2) so online-shop/filters can use it
// without loading the catalogue service, which loads filters: an import loop. The service re-exports both.

/**
 * A product is visible to a storefront when the merchant has published it and it is not
 * archived or in the bin.
 *
 * ACTIVE is what "published" means here. The wizard maps its publish switch straight to the
 * status (`isPublished ? 'ACTIVE' : 'DRAFT'`), and nothing in the application has ever written
 * `publishedAt` -- all 13 ACTIVE products carry null. Requiring that column would have shown
 * every storefront an empty catalogue forever, with nothing to indicate why. It is now set
 * going forward, for storefronts that want to sort by newest, but it is not what decides
 * visibility.
 *
 * Stock is deliberately not part of this: something out of stock is still a real product, and
 * whether to show it is the storefront's decision, made from `sellable` rather than by us
 * hiding the product and leaving a dead link behind.
 */
export const TILL_PRODUCT: Prisma.ProductWhereInput = {
  status: 'ACTIVE',
  trashedAt: null,
  // A material (threads, beads, lining cut for stitching) is counted and used, never sold (PLAN-boutique-sync.md).
  sellInShop: true
};
/** Everything ONLINE (our shop, reel links, other websites, Shopify): also switched on for selling online. */
export const ELIGIBLE_PRODUCT: Prisma.ProductWhereInput = { ...TILL_PRODUCT, sellOnline: true };

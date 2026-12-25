import { guardProductPrice, noteProductStatus, beforeProductDelete } from './boutique/price-lock';
import { refuseIfOnCredit } from './supplier-credit';
import { productRepository } from '../repositories/product.repository';
import { afterCommit } from '../lib/afterCommit';
import { Prisma } from '@prisma/client';
import { generateSequentialCode } from '../utils/codeGenerator';
import { prisma } from '../lib/prisma';
import { ensureLists, listsFor } from './fabric-details';
import { mergeDetails, kindTypeOf, DetailError } from '../lib/fabric-details';
import { supabase } from '../lib/supabase';
import { storefrontEventService } from './storefront-event.service';
import { shopperTryOnProductService, type ScanUrlOptions } from './shopper-tryon';
import { StorefrontEventType } from '@prisma/client';
import { conflict } from '../utils/httpError';
import { validateProductTransition, isLive } from '../utils/product-state-machine';
import { unitFieldsFor } from './fabrics';
import { formatQty } from '../lib/units';

/**
 * Tell any connected storefront that a product appeared, changed or was withdrawn.
 *
 * Fire-and-forget: the product is already saved, and a notification must never be able to fail
 * the save that caused it. storefrontEventService does nothing when the tenant has no
 * connection, which is most of them.
 */
function notifyStorefronts(clientId: string, productId: string, type: keyof typeof StorefrontEventType) {
  // After the commit when called inside a transaction (lib/afterCommit); the next tick otherwise.
  afterCommit(() => {
    void storefrontEventService.productChanged(clientId, productId, StorefrontEventType[type])
      .catch(err => console.error(`[StorefrontEvents] ${type} failed`, err));
  });
}

/**
 * GST "5% or 18% by the piece" is for stitched garments and footwear only (30 Nov 2026). A saree or any fabric is 5% at
 * every price, so a product that is one cannot be set to it -- the bill would charge a ₹4,000 saree 18%.
 */
function refusePieceGstFor(p: { taxSlabbed?: unknown; soldBy?: unknown; dressType?: unknown; productType?: unknown }) {
  if (p.taxSlabbed !== true) return;
  const fabricLike = (p.soldBy && p.soldBy !== 'PIECE') || /^saree$/i.test(String(p.dressType ?? '').trim()) || /unstitched/i.test(String(p.productType ?? ''));
  if (fabricLike) {
    throw Object.assign(new Error('A saree or fabric is 5% GST at any price, so "5% or 18% by the piece" does not apply to it. Choose "Saree or fabric" for its GST.'), { statusCode: 400 });
  }
}


/*
 * Fabric details on a product saved in Inventory (16 Dec 2026). The same rules as the boutique's item save: words
 * matched against the shop's own lists ("Kanjivaram" is KANCHIPURAM), only the details sent change, null clears.
 * The six details that are also columns (fabric, weave, border, pattern, craft, occasions) follow the columns when the
 * form changes those, so the boutique app and the online shop read the same thing -- never the other way round here,
 * so a shop's own free text in a column is never rewritten.
 */
const COLUMN_DETAILS: [string, string][] = [['fabric', 'material'], ['weave', 'weave'], ['border', 'border'], ['pattern', 'body'], ['craft', 'work'], ['occasions', 'occasions'], ['blouse', 'blouse']];
async function fabricFieldsFor(clientId: string, before: any | null, data: any) {
  const out: Record<string, unknown> = {};
  const sentDetails = data.fabricDetails !== undefined, sentType = data.kindType !== undefined;
  const kind = data.kind !== undefined ? data.kind : before?.kind ?? null;
  const columns = COLUMN_DETAILS.filter(([c]) => data[c] !== undefined);
  if (!sentDetails && !sentType && !columns.length && !(before?.kindType && kind !== before?.kind)) return out;
  const on = (await prisma.clientSettings.findUnique({ where: { clientId }, select: { fabricsOn: true } }))?.fabricsOn === true;
  if (!on && !sentDetails && !sentType) return out;
  if (on) await ensureLists(clientId);
  const words = await listsFor(clientId);
  try {
    if (sentType) out.kindType = kindTypeOf(kind, data.kindType, words) ?? Prisma.DbNull;
    else if (before?.kindType && kind !== before.kind) out.kindType = Prisma.DbNull;
    if (sentDetails && data.fabricDetails === null) out.fabricDetails = Prisma.DbNull;
    else if (sentDetails) {
      const m = mergeDetails(before?.fabricDetails ?? null, data.fabricDetails, words);
      out.fabricDetails = Object.keys(m.details).length ? m.details : Prisma.DbNull;
      for (const [c, d] of COLUMN_DETAILS) if (d in data.fabricDetails && data[c] === undefined) out[c] = m.mirrors[c === 'fabric' ? 'fabric' : c] ?? (c === 'occasions' ? [] : null);
    }
  } catch (e) {
    if (e instanceof DetailError) throw { statusCode: 400, message: e.message };
    throw e;
  }
  // The columns the form changed, carried into the details (a word that does not fit a list stays only in the column).
  if (on && columns.length && !(sentDetails && data.fabricDetails === null)) {
    const base = out.fabricDetails && out.fabricDetails !== Prisma.DbNull ? out.fabricDetails : before?.fabricDetails ?? null;
    let merged: any = base && typeof base === 'object' ? { ...(base as any) } : {};
    for (const [c, d] of columns) {
      const v = data[c];
      const sent = c === 'occasions' ? (Array.isArray(v) ? v : []) : c === 'craft' && typeof v === 'string' ? v.split(',').map((x: string) => x.trim()).filter(Boolean) : v;
      try { merged = mergeDetails(merged, { [d]: Array.isArray(sent) && !sent.length ? null : sent ?? null }, words).details; } catch { /* a column word the lists cannot hold stays in the column only */ }
    }
    out.fabricDetails = Object.keys(merged).length ? merged : Prisma.DbNull;
  }
  return out;
}

export class ProductService {
  
  private generateSlug(title: string): string {
    return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
  }

  async createProduct(clientId: string, data: any) {
    refusePieceGstFor({ soldBy: 'PIECE', ...data });
    // Generate sequential product code
    const productCode = await generateSequentialCode(clientId, 'PRD', 'PRODUCT');

    // Slug is derived only from title, so two products with the same title (a retry
    // after a failed publish, a duplicated draft, etc.) would otherwise collide on the
    // (clientId, slug) unique constraint. productCode is already unique per client, so
    // suffixing with it guarantees the slug is too, without needing a collision-retry loop.
    const slug = `${this.generateSlug(data.title)}-${productCode.toLowerCase()}`;

    const productData: Prisma.ProductUncheckedCreateInput = {
      clientId,
      slug,
      productCode,
      title: data.title,
      description: data.description,
      category: data.category,
      productType: data.productType,
      dressType: data.dressType,
      fabric: data.fabric,
      craft: data.craft,
      brand: data.brand,
      // More about it (30 Nov 2026): one of each name, in the order chosen.
      occasions: Array.isArray(data.occasions) ? [...new Set<string>(data.occasions.map((o: string) => o.trim()).filter(Boolean))] : [],
      weave: data.weave ?? null,
      pattern: data.pattern ?? null,
      border: data.border ?? null,
      blouse: data.blouse ?? null,
      basePrice: data.basePrice,
      status: data.status,
      // An empty HSN box means "not set", not an empty string -- null is what buildBill looks for
      // when it decides a product is not ready to appear on a tax invoice.
      hsnCode: data.hsnCode ? data.hsnCode : null,
      taxRateBps: data.taxRateBps ?? null,
      taxSlabbed: data.taxSlabbed ?? false,
      isService: data.isService ?? false,
      priceIsExclusive: false, // always tax-inclusive; see validations/product.schema.ts
      // Published straight from the wizard rather than saved as a draft first, which is the
      // common path. See updateProduct for why this column needs setting at all.
      publishedAt: data.status === 'ACTIVE' ? new Date() : null,
      // How it is sold (PLAN-fabrics.md): checked and tidied in one place; PIECE when not given.
      ...(await unitFieldsFor(clientId, null, data)),
      // Off = a material: counted and used, never sold (PLAN-boutique-sync.md). Inventory never sets priceOwner.
      sellInShop: data.sellInShop !== false,
      sellOnline: data.sellOnline !== false
    };
    Object.assign(productData, await fabricFieldsFor(clientId, null, { ...data, kind: (productData as any).kind ?? null }));

    return productRepository.create(productData);
  }

  async getProducts(clientId: string, queryParams: any) {
    return productRepository.findManyWithFilters(clientId, queryParams);
  }

  async getProductById(id: string, clientId: string, scanOptions: ScanUrlOptions = {}) {
    const product = await productRepository.findById(id, clientId);
    if (!product) throw { statusCode: 404, message: "Product not found" };

    // The address a shopper reaches by scanning this product's QR code.
    //
    // Built on the server rather than assembled in the browser because the QR gets PRINTED on
    // a garment tag: a tag outlives every deploy, so where it points has to be one decision in
    // one place, changeable in configuration without reprinting anything already in a shop.
    //
    // Null when shopper try-on is not configured for this deployment, so the screen can leave
    // the QR off rather than print a code that leads nowhere.
    //
    // scanOptions carries where the shopper should be returned to. It is passed through rather
    // than assembled here because only the caller knows which page it is putting the link on,
    // and it is validated inside scanUrlFor rather than trusted.
    /*
     * And one per VARIANT, because a tag hangs on a particular saree.
     *
     * A customer holding the goldenrod one has already chosen the colour; making them pick it
     * again on the phone is asking a question they have answered by standing there. The variant
     * rides as a query parameter, so a tag printed today still works against a try-on app that
     * does not read it yet -- see ScanUrlOptions.variantCode.
     */
    const variants = Array.isArray((product as any).variants)
      ? (product as any).variants.map((v: any) => ({
          ...v,
          tryOnScanUrl: shopperTryOnProductService.scanUrlFor(clientId, product.productCode, {
            ...scanOptions, variantCode: v.variantCode
          })
        }))
      : (product as any).variants;

    return {
      ...product,
      ...(variants ? { variants } : {}),
      tryOnScanUrl: shopperTryOnProductService.scanUrlFor(clientId, product.productCode, scanOptions)
    };
  }

  async updateProduct(id: string, clientId: string, data: any) {
    // A change to an item the boutique app knows is noted for it (27 Nov 2026: both sides may change it).
    await guardProductPrice(clientId, id, data ?? {});
    if (data?.taxSlabbed === true || data?.dressType !== undefined || data?.soldBy !== undefined) {
      const now = await prisma.product.findFirst({ where: { id, clientId }, select: { taxSlabbed: true, soldBy: true, dressType: true, productType: true } });
      if (now) refusePieceGstFor({ ...now, ...Object.fromEntries(Object.entries(data ?? {}).filter(([, v]) => v !== undefined)) });
    }
    // Re-generate slug if title changes, suffixed with the product's own (already
    // unique) productCode for the same reason as createProduct above.
    let updateData = { ...data };

    // How it is sold (PLAN-fabrics.md): the raw fields replaced by the checked ones (the shop's switch, no change of
    // unit once there is stock or sales).
    for (const k of ['soldBy', 'kind', 'minCut', 'widthCm', 'rollSize', 'cutReturnable']) delete (updateData as any)[k];
    Object.assign(updateData, await unitFieldsFor(clientId, id, data));
    // Fabric details and kind type (16 Dec 2026): checked against the shop's lists; the raw fields replaced by the checked ones.
    delete (updateData as any).kindType; delete (updateData as any).fabricDetails;
    if (data.kindType !== undefined || data.fabricDetails !== undefined || data.kind !== undefined || COLUMN_DETAILS.some(([c]) => data[c] !== undefined)) {
      const was = await prisma.product.findFirst({ where: { id, clientId }, select: { kind: true, kindType: true, fabricDetails: true } });
      Object.assign(updateData, await fabricFieldsFor(clientId, was, { ...data, ...((updateData as any).kind !== undefined ? { kind: (updateData as any).kind } : {}) }));
    }
    // On Google (30 Nov 2026): one of each search word, any letter case.
    if (data.searchWords !== undefined) {
      const seen = new Set<string>();
      updateData.searchWords = (Array.isArray(data.searchWords) ? data.searchWords : []).map((w: string) => String(w).trim().replace(/\s+/g, ' ')).filter((w: string) => w && !seen.has(w.toLowerCase()) && seen.add(w.toLowerCase()));
    }
    // More about it (30 Nov 2026): one of each occasion, as on create; null means none.
    if (data.occasions !== undefined) {
      updateData.occasions = Array.isArray(data.occasions) ? [...new Set<string>(data.occasions.map((o: string) => String(o).trim()).filter(Boolean))] : [];
    }

    // Clearing the HSN box means "not set", which is null. An empty string would look like a code
    // to every query that asks whether one exists.
    if ('hsnCode' in updateData && !updateData.hsnCode) updateData.hsnCode = null as any;

    // A service keeps no stock, so a product still holding pieces cannot become one: its count would
    // vanish from the stock list while the pieces sat on the shelf.
    if (data.isService === true) {
      const held = await prisma.inventoryStock.aggregate({ where: { clientId, variant: { productId: id } }, _sum: { quantity: true } });
      if ((held._sum.quantity ?? 0) !== 0) {
        const { soldBy } = await prisma.product.findUniqueOrThrow({ where: { id }, select: { soldBy: true } });
        throw conflict(`This product still has ${formatQty(held._sum.quantity ?? 0, soldBy)} in stock. A service keeps no stock: sell, return or correct it to 0 first, then tick it as a service.`);
      }
    }

    if (data.title) {
      const existing = await this.getProductById(id, clientId);
      updateData.slug = `${this.generateSlug(data.title)}-${existing.productCode.toLowerCase()}`;
    }

    // Stamp the moment a product first goes live. The column has existed since the beginning
    // and nothing has ever written it -- every ACTIVE product in the database carries null --
    // so anything asking "what was published, and when" got no answer. Set only on the
    // transition, so re-saving a live product does not keep moving its publication date.
    // Whether this edit takes the product off the storefront, puts it on, or simply changes
    // it -- decided before the write, while the old status is still knowable.
    const before = await this.getProductById(id, clientId);
    if (data.status === 'ACTIVE' && !before.publishedAt) updateData.publishedAt = new Date();

    // Back online needs a photo, the same rule as "Sell online" in bulk (PLAN-sell-online.md): a blank card sells nothing.
    if (data.sellOnline === true && (before as any).sellOnline === false) {
      const photos = await prisma.productImage.count({ where: { OR: [{ productId: id }, { variant: { productId: id } }] } });
      if (!photos) throw conflict('This product has no photo. Add one first, then sell it online.');
    }

    /*
     * A new base price carries the variants that were FOLLOWING it.
     *
     * basePrice is only a fallback: what a customer pays comes from the variant's own
     * sellingPrice, or a per-location override on top of that. So changing the base alone changes
     * nothing at the till on any product whose variants carry prices -- which is most of them --
     * and a shopkeeper who edits the price, sees the old one still charged, and concludes the app
     * is broken would be right to.
     *
     * Only the ones that MATCHED the old base move. A variant someone deliberately priced
     * differently -- the XL at three hundred more -- was a decision, and a decision is not
     * something to overwrite because a neighbouring number changed. Those keep their own price,
     * and the screen says how many will move before anything is saved.
     *
     * Before the write, while the old base price is still knowable.
     */
    let followedTheBase = 0;
    const newBase = updateData.basePrice;
    const oldBase = Number(before.basePrice);
    if (newBase != null && Number(newBase) !== oldBase) {
      const moved = await prisma.productVariant.updateMany({
        where: { productId: id, clientId, sellingPrice: oldBase },
        data: { sellingPrice: Number(newBase) }
      });
      followedTheBase = moved.count;
    }

    const updated = await productRepository.updateSafe(id, clientId, updateData);

    // Online visibility also follows "Sell online" (PLAN-sell-online.md): off tells websites it left, on that it came.
    const wasVisible = before.status === 'ACTIVE' && !before.trashedAt && (before as any).sellOnline !== false;
    const isVisible = (data.status ?? before.status) === 'ACTIVE' && (typeof data.sellOnline === 'boolean' ? data.sellOnline : (before as any).sellOnline !== false);
    if (!wasVisible && isVisible) notifyStorefronts(clientId, id, 'PRODUCT_PUBLISHED');
    else if (wasVisible && !isVisible) notifyStorefronts(clientId, id, 'PRODUCT_UNPUBLISHED');
    else if (isVisible) notifyStorefronts(clientId, id, 'PRODUCT_UPDATED');

    // The count travels with the product so the screen can say "and 2 variants followed".
    return { ...updated, variantsRepriced: followedTheBase };
  }

  /**
   * How many variants a new base price would carry with it.
   *
   * Asked before saving, so the screen can say what is about to happen rather than reporting it
   * afterwards. Same rule as the write: only the ones still matching the old base.
   */
  async variantsFollowingBase(id: string, clientId: string, newBase: number) {
    const product = await this.getProductById(id, clientId);
    const oldBase = Number(product.basePrice);
    if (Number(newBase) === oldBase) return { follow: 0, keepTheirOwn: 0 };
    const [follow, total] = await Promise.all([
      prisma.productVariant.count({ where: { productId: id, clientId, sellingPrice: oldBase } }),
      prisma.productVariant.count({ where: { productId: id, clientId } })
    ]);
    return { follow, keepTheirOwn: total - follow };
  }

  /**
   * Publish or unpublish many products at once.
   *
   * A bulk import creates drafts by design -- a spreadsheet carries no photographs -- and a
   * shop that has just imported its catalogue may have a hundred of them. Opening each one and
   * pressing Publish is not a workflow, it is a punishment.
   *
   * Deliberately a loop over updateProduct rather than an updateMany. updateMany would be one
   * query and would skip everything that makes publishing mean something: the state-machine
   * check, the publishedAt stamp, and the PRODUCT_PUBLISHED event that tells the shop's website
   * the product exists. A fast bulk publish that leaves the website unaware of 123 products is
   * not a faster version of publishing, it is a different and broken thing.
   *
   * One product failing does not abandon the rest -- a merchant who selected a hundred and got
   * "something went wrong" with no idea which ones succeeded is worse off than before.
   */
  async bulkSetStatus(clientId: string, ids: string[], status: 'ACTIVE' | 'DRAFT') {
    const unique = [...new Set(ids)];

    const found = await prisma.product.findMany({
      where: { id: { in: unique }, clientId },
      select: { id: true, status: true, title: true }
    });
    const byId = new Map(found.map(p => [p.id, p]));

    const changed: string[] = [];
    const unchanged: string[] = [];
    const failed: { id: string; title?: string; reason: string }[] = [];

    // Not found, and not silently: an id that belongs to another tenant, or to a product
    // somebody else deleted while this list was on screen, has to be reported rather than
    // counted as a success.
    for (const id of unique) {
      if (!byId.has(id)) failed.push({ id, reason: 'No longer exists.' });
    }

    // Sequential on purpose. Each of these writes, re-reads and queues a storefront event per
    // connection; a hundred in parallel is how a pool of about 17 connections falls over.
    for (const product of found) {
      if (product.status === status) { unchanged.push(product.id); continue; }
      try {
        await this.updateProduct(product.id, clientId, { status });
        changed.push(product.id);
      } catch (err: any) {
        failed.push({ id: product.id, title: product.title, reason: err?.message || 'Could not be changed.' });
      }
    }

    return { changed: changed.length, unchanged: unchanged.length, failed, status };
  }

  /**
   * "Sell online" on or off for many products (PLAN-sell-online.md). Off: they leave the online shop, reel links,
   * other websites and Shopify, and still sell at the till. On needs what selling online needs: published, a photo,
   * not a material. Each goes through updateProduct, so websites and Shopify are told, exactly as for one.
   */
  async bulkSetSellOnline(clientId: string, ids: string[], on: boolean) {
    const unique = [...new Set(ids)];
    const found = await prisma.product.findMany({
      where: { id: { in: unique }, clientId },
      select: { id: true, title: true, status: true, trashedAt: true, sellInShop: true, sellOnline: true,
        _count: { select: { images: true } }, variants: { select: { _count: { select: { images: true } } } } }
    });
    const byId = new Map(found.map(p => [p.id, p]));
    const changed: string[] = [];
    let unchanged = 0;
    const skipped: { id: string; title?: string; reason: string }[] = [];
    for (const id of unique) if (!byId.has(id)) skipped.push({ id, reason: 'No longer exists.' });
    for (const p of found) {
      if (p.sellOnline === on) { unchanged++; continue; }
      if (on) {
        const photos = p._count.images + p.variants.reduce((t, v) => t + v._count.images, 0);
        const why = p.trashedAt ? 'It is in the bin.' : !p.sellInShop ? 'It is a material, not for sale.'
          : p.status !== 'ACTIVE' ? 'It is not published. Publish it first.' : !photos ? 'It has no photo. Add one first.' : null;
        if (why) { skipped.push({ id: p.id, title: p.title, reason: why }); continue; }
      }
      try {
        await this.updateProduct(p.id, clientId, { sellOnline: on });
        changed.push(p.id);
      } catch (err: any) {
        skipped.push({ id: p.id, title: p.title, reason: err?.message || 'Could not be changed.' });
      }
    }
    return { changed: changed.length, unchanged, skipped, on };
  }

  async archiveProduct(id: string, clientId: string) {
    // Remember what it was, the same way trashProduct does.
    //
    // This did not, and restoreProduct falls back to ACTIVE when previousStatus is empty --
    // so archiving a DRAFT and restoring it PUBLISHED it. Reproduced on a real tenant:
    // PRD-000002 went DRAFT -> archive -> restore -> ACTIVE, and PRODUCT_PUBLISHED went out
    // to the storefront for a product with no photographs that nobody had ever chosen to put
    // on sale. Trashing and restoring the same product was correct throughout, which is what
    // made it easy to miss.
    const existing = await this.getProductById(id, clientId);

    // Where a product may go from where it is now lives in one table, not as ifs here --
    // see utils/product-state-machine, which also records what went wrong without it.
    validateProductTransition(existing.status, 'ARCHIVED');

    const archived = await productRepository.updateSafe(id, clientId, {
      previousStatus: existing.status,
      status: 'ARCHIVED'
    });
    // Withdrawn from sale. A storefront that is never told simply carries on selling it, which
    // is the one product event that must be sent even though the product is no longer eligible.
    notifyStorefronts(clientId, id, 'PRODUCT_UNPUBLISHED');
    await noteProductStatus(clientId, id);
    return archived;
  }

  async trashProduct(id: string, clientId: string) {
    const existing = await this.getProductById(id, clientId);
    // A supplier's pieces on credit are not the shop's to throw away (30 Nov 2026).
    const ids = (await prisma.productVariant.findMany({ where: { productId: id, clientId }, select: { id: true } })).map(v => v.id);
    await refuseIfOnCredit(prisma as any, clientId, { variantIds: ids });

    validateProductTransition(existing.status, 'TRASHED');

    const trashed = await productRepository.updateSafe(id, clientId, {
      previousStatus: existing.status,
      status: 'TRASHED',
      trashedAt: new Date()
    });
    notifyStorefronts(clientId, id, 'PRODUCT_UNPUBLISHED');
    await noteProductStatus(clientId, id);
    return trashed;
  }

  async restoreProduct(id: string, clientId: string) {
    const existing = await this.getProductById(id, clientId);

    // Restore is the one transition whose DESTINATION is not fixed -- it goes back to whatever
    // the product was -- so the check here is on where it is coming FROM.
    if (isLive(existing.status)) {
      throw conflict('That product has not been archived or binned, so there is nothing to restore.');
    }
    // Deleted in the boutique app (17 Nov 2026): it is in the bin only so its bills and stock records still add up.
    if (await prisma.productVariant.count({ where: { productId: id, clientId, boutiqueDeletedAt: { not: null } } })) {
      throw conflict('This item was deleted in your boutique app, so it cannot be restored here. It is kept only for its past records.');
    }

    // When we genuinely do not know what it was, come back as a DRAFT rather than ACTIVE.
    //
    // Only products archived BEFORE archiveProduct started recording previousStatus land
    // here. For those the honest answer is "unknown", and the two ways of being wrong are not
    // equal: restoring to DRAFT when it should have been ACTIVE means somebody presses
    // Publish, while restoring to ACTIVE when it should have been DRAFT puts an unfinished
    // product in front of customers and tells the storefront to sell it. The recoverable
    // mistake is the one to make.
    // Clamped, not trusted. previousStatus is only ever meant to hold a LIVE status, but a
    // stored TRASHED or ARCHIVED (written by the transitions above before they were guarded)
    // would otherwise "restore" the product to somewhere it still cannot be used.
    const remembered = existing.previousStatus;
    const restoredStatus =
      (remembered && remembered !== 'ARCHIVED' && remembered !== 'TRASHED') ? remembered : 'DRAFT';

    const restored = await productRepository.updateSafe(id, clientId, {
      status: restoredStatus,
      previousStatus: null,
      trashedAt: null
    });
    // Only worth announcing if it came back to life. Restoring something to DRAFT or ARCHIVED
    // leaves it invisible to a storefront, which already believes it is gone.
    // A till-only product (PLAN-sell-online.md) comes back to the till only: nothing online is told.
    if (restoredStatus === 'ACTIVE' && (existing as any).sellOnline !== false) {
      notifyStorefronts(clientId, id, 'PRODUCT_PUBLISHED');
    }
    await noteProductStatus(clientId, id);
    return restored;
  }

  async hardDeleteProduct(id: string, clientId: string) {
    // Read image storage paths *before* the delete, since Prisma cascade will remove
    // the ProductImage rows along with the Product -- once that happens the paths are gone.
    const images = await prisma.productImage.findMany({
      where: { productId: id, product: { clientId } },
      select: { storagePath: true }
    });

    const tellBoutique = await beforeProductDelete(clientId, id);
    const deleted = await productRepository.hardDelete(id, clientId);
    await tellBoutique();

    const paths = images.map(i => i.storagePath).filter((p): p is string => !!p);
    if (paths.length > 0) {
      const { error } = await supabase.storage.from('inventory-images').remove(paths);
      if (error) {
        console.error(`Failed to clean up ${paths.length} storage file(s) for deleted product ${id}:`, error);
      }
    }

    return deleted;
  }

  /*
   * Many products at once (owner 9 Dec: "there is a gap, we can't delete bulk products"). Bin and Restore reuse the
   * single-product steps, so every rule they have (a supplier's pieces on credit, what may be restored) still holds;
   * one that cannot move is named with the reason and the rest go ahead.
   */
  async bulkTrash(clientId: string, ids: string[]) {
    return this.eachOf(clientId, ids, (id) => this.trashProduct(id, clientId));
  }

  async bulkRestore(clientId: string, ids: string[]) {
    return this.eachOf(clientId, ids, (id) => this.restoreProduct(id, clientId));
  }

  private async eachOf(clientId: string, ids: string[], step: (id: string) => Promise<unknown>) {
    const found = await prisma.product.findMany({ where: { id: { in: ids }, clientId }, select: { id: true, title: true } });
    let done = 0;
    const kept: { id: string; title: string; why: string }[] = [];
    for (const p of found) {
      try { await step(p.id); done++; }
      catch (e: any) { kept.push({ id: p.id, title: p.title, why: e?.message || 'It could not be changed.' }); }
    }
    for (const id of ids) if (!found.some(p => p.id === id)) kept.push({ id, title: '', why: 'Not found in this shop.' });
    return { done, kept };
  }

  /*
   * Delete forever, many at once, by the shop owner (agreed 9 Dec). Looser than the single delete on purpose: no 7 days
   * in the bin, and stock and its history go with the product -- the owner was left asking for a database delete for 39
   * products that each had one opening piece. What is never deleted: a product on a bill (sales records keep every
   * line; a return hangs off its bill line) or on a purchase order or goods receipt, cloth held for a stitching order
   * in the boutique app, and a supplier's pieces on credit. It must be in the bin first, so nothing live vanishes in
   * one tap. Photos go too, files included (paths read before the rows go).
   */
  async deleteForeverMany(clientId: string, ids: string[]) {
    const found = await prisma.product.findMany({
      where: { id: { in: ids }, clientId },
      select: { id: true, title: true, status: true, variants: { select: { id: true } } }
    });
    const kept: { id: string; title: string; why: string }[] = [];
    for (const id of ids) if (!found.some(p => p.id === id)) kept.push({ id, title: '', why: 'Not found in this shop.' });
    let deleted = 0, photos = 0;
    const paths: string[] = [];
    for (const p of found) {
      const vids = p.variants.map(v => v.id);
      const why = await (async () => {
        if (p.status !== 'TRASHED') return 'Move it to the Trash first.';
        if (vids.length && await prisma.salesOrderItem.count({ where: { variantId: { in: vids } } })) return 'It is on a bill, so it stays for your sales records.';
        if (vids.length && (await prisma.purchaseOrderItem.count({ where: { variantId: { in: vids } } }) || await prisma.purchaseReceiptItem.count({ where: { variantId: { in: vids } } })))
          return 'It is on a purchase order, so it stays for your supplier records.';
        if (vids.length && await prisma.boutiqueReservation.count({ where: { clientId, variantId: { in: vids }, status: 'ACTIVE' } }))
          return 'Cloth of it is kept for a stitching order in your boutique app.';
        try { await refuseIfOnCredit(prisma as any, clientId, { variantIds: vids }); } catch (e: any) { return e?.message || 'A supplier has pieces of it on credit.'; }
        return null;
      })();
      if (why) { kept.push({ id: p.id, title: p.title, why }); continue; }

      const images = await prisma.productImage.findMany({ where: { OR: [{ productId: p.id }, { variantId: { in: vids } }] }, select: { storagePath: true } });
      const tellBoutique = await beforeProductDelete(clientId, p.id);
      // Rows that would refuse the delete (they do not cascade) go first, in the same transaction as the product.
      await prisma.$transaction(async (tx) => {
        if (vids.length) {
          for (const t of ['inventory_events', 'inventory_stock_count_items', 'inventory_stocks', 'inventory_transfers', 'spot_stocks']) {
            await tx.$executeRawUnsafe(`DELETE FROM ${t} WHERE variant_id::text = ANY($1::text[])`, vids);
          }
        }
        await tx.product.delete({ where: { id: p.id } });
      }, { maxWait: 15000, timeout: 60000 });
      await tellBoutique();
      deleted++;
      photos += images.length;
      for (const i of images) if (i.storagePath) paths.push(i.storagePath);
    }
    for (let i = 0; i < paths.length; i += 100) {
      const { error } = await supabase.storage.from('inventory-images').remove(paths.slice(i, i + 100));
      if (error) console.error(`[products] ${paths.length} photo file(s) of deleted products not removed:`, error.message);
    }
    return { deleted, photos, kept };
  }
}

export const productService = new ProductService();

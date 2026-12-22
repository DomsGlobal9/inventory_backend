import { PurchaseOrderStatus, InventoryReason, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { runTransaction } from '../lib/txRetry';
import { generateSequentialCode } from '../utils/codeGenerator';
import { inventoryMutationService } from './inventory-mutation.service';
import { mailService } from './mail.service';
import { getShopSettings } from '../lib/clientSettings';
import { isMeasured, factorOf } from '../lib/units';
import { checkNewItem, makeNewItem, binUnusedFromOrder, NewItemIn } from './new-item';

/**
 * Every rejection below carries an explicit statusCode. Thrown bare they inherited
 * errorHandler's `err.statusCode || 500`, so "you tried to receive more than you ordered"
 * came back as a 500 -- wrong semantics for a request that can never succeed on retry, and
 * errorHandler persists 5xx, so each one was written to the Platform Console's Errors page.
 * That page is for crashes; routine rejections were burying the real faults (one such entry,
 * "Cannot receive goods for PO in status ...", was visible there in production).
 */
/** What a goods receipt needs to print itself: its lines and where the goods went. */
const RECEIPT_INCLUDE = {
  items: { orderBy: { sku: 'asc' as const } },
  location: { select: { id: true, name: true, code: true } }
} satisfies Prisma.PurchaseReceiptInclude;

/** The store an order is for, with what a supplier needs to deliver there. */
const DELIVER_TO_SELECT = { id: true, name: true, code: true, active: true, address: true, phone: true } satisfies Prisma.StockLocationSelect;

/**
 * A purchase order's lines in the order they were added. SKU breaks ties for orders raised
 * before each line got its own timestamp -- not their original order, but at least one that
 * does not change when a line is received.
 */
const ITEM_ORDER = [{ createdAt: 'asc' as const }, { sku: 'asc' as const }];

const refuse = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export class PurchaseOrderService {
  /**
   * @param selectedLocationId the store chosen at the top of the app, used when the request names none
   */
  async createPO(
    clientId: string,
    data: { supplierId: string; locationId?: string | null; expectedDeliveryDate?: Date; notes?: string; items: { variantId?: string; newItem?: NewItemIn; orderedQty: number; unitPrice: number; productTitle?: string; color?: string; size?: string }[] },
    selectedLocationId?: string,
    /** allowMeasured: the boutique API counts cloth in centimetres and may order by the metre. mayAddProducts: product:create. */
    opts: { allowMeasured?: boolean; mayAddProducts?: boolean } = {}
  ) {
    // New items (22 Dec 2026): checked before anything is written, then made with the order in one transaction, so a
    // refused order leaves no product and uses no number.
    let k = 0;
    const fresh = data.items.map(i => (i.newItem && !i.variantId ? checkNewItem(i.newItem, opts.mayAddProducts, ++k) : null));
    const created = await prisma.$transaction(tx => this.createPOIn(tx, clientId, data, fresh, selectedLocationId, opts), { timeout: 60_000, maxWait: 20_000 });

    // Ordering an item from a supplier IS the statement that they supply it, so the link is
    // recorded here rather than asking the user to maintain a catalogue by hand -- which
    // nobody would, leaving the supplier's item list permanently empty and the feature
    // useless. createMany with skipDuplicates so an existing link keeps its agreed price,
    // lead time and supplier SKU: those are negotiated terms and must not be overwritten by
    // whatever a single order happened to cost.
    //
    // Deliberately outside the transaction and non-fatal: a failure to record the
    // relationship must never lose the purchase order the user just raised.
    try {
      await prisma.supplierProduct.createMany({
        data: created.items.map(item => ({
          clientId,
          supplierId: data.supplierId,
          variantId: item.variantId,
          costPrice: item.unitPrice,
          notes: `Linked automatically from ${created.poNumber}.`
        })),
        skipDuplicates: true
      });
    } catch (error) {
      console.error(`[createPO] could not link items to supplier for ${created.poNumber}`, error);
    }
    if (fresh.some(Boolean)) {
      const { shareNewWithBoutique } = await import('./boutique/index');
      const pids = await prisma.product.findMany({ where: { clientId, importKey: { startsWith: `po:${created.poNumber}:` } }, select: { id: true } });
      for (const p of pids) await shareNewWithBoutique(clientId, p.id);
    }
    return created;
  }

  private async createPOIn(
    db: Prisma.TransactionClient, clientId: string,
    data: { supplierId: string; locationId?: string | null; expectedDeliveryDate?: Date; notes?: string; items: { variantId?: string; orderedQty: number; unitPrice: number; productTitle?: string; color?: string; size?: string }[] },
    fresh: (ReturnType<typeof checkNewItem> | null)[],
    selectedLocationId: string | undefined, opts: { allowMeasured?: boolean }
  ) {
    // Both looked up within this shop. Neither was: a supplier id from another shop failed only at
    // the foreign key, and a variant id from another shop was accepted and snapshotted onto the
    // order -- another shop's product and SKU on this shop's purchase order.
    const supplier = await db.supplier.findFirst({ where: { id: data.supplierId, clientId }, select: { id: true } });
    if (!supplier) throw refuse('That supplier could not be found.', 404);

    const deliverTo = await this.deliverToFor(db, clientId, data.locationId, selectedLocationId);

    // Numbered once the supplier and store are known to be good; in this transaction, so a refused order uses no number.
    const poNumber = await generateSequentialCode(clientId, 'PO', 'PURCHASE_ORDER', db as any);

    // New items become products now, tagged with this order (a cancelled order bins them if nothing happened to them).
    const items = [];
    for (const [i, item] of data.items.entries()) {
      const make = fresh[i];
      if (make) {
        const made = await makeNewItem(db, clientId, make, { importKey: `po:${poNumber}:${i + 1}` });
        items.push({ ...item, variantId: made.variantId });
      } else items.push({ ...item, variantId: String(item.variantId ?? '') });
    }
    data = { ...data, items };

    // Fetch variants to snapshot their identifiers
    const variantIds = data.items.map(i => i.variantId as string);
    const variants = await db.productVariant.findMany({
      where: { id: { in: variantIds }, clientId },
      include: { product: true }
    });
    const missingVariant = variantIds.find(vid => !variants.some(v => v.id === vid));
    if (missingVariant) throw refuse(`Variant ${missingVariant} not found`, 404);
    // Purchase orders count whole pieces. Fabric is kept in centimetres, so "10" here would be 10 cm: refused, with
    // the way that works (Stock in on the Inventory page takes metres).
    const measured = variants.find(v => isMeasured((v.product as any)?.soldBy));
    if (measured && !opts.allowMeasured) throw refuse(`${measured.product.title} is sold by the metre. Purchase orders count whole pieces, so add it with Stock in on the Inventory page instead.`, 400);

    const variantMap = new Map(variants.map(v => [v.id, v]));

    // The supplier's own code for each item, snapshotted onto the line the same way the SKU
    // and barcode are. PurchaseOrderItem.supplierSku has existed since the model was written
    // but nothing ever populated it -- there was no supplier catalogue to read it from --
    // so every PO ever raised carried a null there. It is what the vendor recognises on
    // their side, which is precisely what belongs on an order sent to them.
    const supplierLinks = await db.supplierProduct.findMany({
      where: { clientId, supplierId: data.supplierId, variantId: { in: variantIds } },
      select: { variantId: true, supplierSku: true }
    });
    const supplierSkuMap = new Map(supplierLinks.map(l => [l.variantId, l.supplierSku]));

    // Each line a millisecond apart, in the order it was added, so ITEM_ORDER keeps that order.
    // One shared timestamp left the database free to return lines in any order, and they
    // shuffled after every receipt -- the line just received dropped to the bottom.
    const addedAt = Date.now();

    return db.purchaseOrder.create({
      data: {
        clientId,
        poNumber,
        supplierId: data.supplierId,
        locationId: deliverTo?.id ?? null,
        status: PurchaseOrderStatus.DRAFT,
        expectedDeliveryDate: data.expectedDeliveryDate,
        notes: data.notes,
        // In whole paise, so the float sum of many lines cannot leave a 0.000000001 tail.
        totalAmount: data.items.reduce((sum, item) => sum + Math.round(item.orderedQty * item.unitPrice * 100), 0) / 100,
        items: {
          create: data.items.map((item, index) => {
            const variant = variantMap.get(item.variantId as string);
            if (!variant) throw Object.assign(new Error(`Variant ${item.variantId} not found`), { statusCode: 404 });

            return {
              createdAt: new Date(addedAt + index),
              variantId: variant.id,
              sku: variant.sku,
              variantCode: variant.variantCode,
              barcode: variant.barcode,
              supplierSku: supplierSkuMap.get(variant.id) || null,
              productTitle: item.productTitle || variant.product?.title || 'Unknown Product',
              color: item.color || variant.colorName,
              size: item.size || variant.size,
              orderedQty: item.orderedQty,
              unitPrice: item.unitPrice
            };
          })
        }
      },
      include: {
        items: { orderBy: ITEM_ORDER },
        supplier: true,
        location: { select: DELIVER_TO_SELECT }
      }
    });
  }

  /**
   * A draft's lines changed (20 Dec 2026, owner's sphl test: PO-000007 was made with the wrong quantity and could be
   * neither fixed nor removed). Only while it is a DRAFT -- once sent the supplier has it, and cancelling is the way.
   * Same checks as a new order: the shop's own pieces, whole pieces only; the total recounted in paise.
   */
  async setDraftLines(clientId: string, id: string, items: { variantId?: string; newItem?: NewItemIn; orderedQty: number; unitPrice: number }[], opts: { mayAddProducts?: boolean } = {}) {
    if (!Array.isArray(items) || items.length === 0) throw refuse('A purchase order needs at least one item.', 400);
    for (const i of items) {
      if (!(Number.isInteger(i.orderedQty) && i.orderedQty > 0)) throw refuse('Each line needs a whole number to order, 1 or more.', 400);
      if (!(Number(i.unitPrice) >= 0)) throw refuse('Each line needs what you pay for one.', 400);
    }
    let k = 0;
    const fresh = items.map(i => (i.newItem && !i.variantId ? checkNewItem(i.newItem, opts.mayAddProducts, ++k) : null));
    const ids0 = items.filter(i => !i.newItem || i.variantId).map(i => String(i.variantId ?? ''));
    if (new Set(ids0).size !== ids0.length) throw refuse('The same item is on the order twice. Change its quantity instead.', 400);
    let binned: { id: string; title: string }[] = [];
    const result = await prisma.$transaction(async (tx) => {
      const po = await tx.purchaseOrder.findFirst({ where: { id, clientId }, select: { id: true, status: true, supplierId: true, poNumber: true } });
      if (!po) throw refuse('That purchase order could not be found.', 404);
      if (po.status !== PurchaseOrderStatus.DRAFT) throw refuse(`${po.poNumber} has been sent, so its lines can no longer change. Cancel it and make a new one if it is wrong.`, 409);
      // New items made now, tagged with this order after the ones it already made.
      const already = await tx.product.count({ where: { clientId, importKey: { startsWith: `po:${po.poNumber}:` } } });
      let n = already;
      for (const [i, item] of items.entries()) {
        const make = fresh[i];
        if (make) items[i] = { ...item, variantId: (await makeNewItem(tx, clientId, make, { importKey: `po:${po.poNumber}:${++n}` })).variantId };
      }
      const ids = items.map(i => String(i.variantId));
      const variants = await tx.productVariant.findMany({ where: { clientId, id: { in: ids } }, include: { product: true } });
      const missing = ids.find(v => !variants.some(x => x.id === v));
      if (missing) throw refuse('One of those items could not be found.', 404);
      const measured = variants.find(v => isMeasured((v.product as any)?.soldBy));
      if (measured) throw refuse(`${measured.product.title} is sold by the metre. Purchase orders count whole pieces, so add it with Stock in on the Inventory page instead.`, 400);
      const byId = new Map(variants.map(v => [v.id, v]));
      const links = await tx.supplierProduct.findMany({ where: { clientId, supplierId: po.supplierId, variantId: { in: ids } }, select: { variantId: true, supplierSku: true } });
      const supplierSku = new Map(links.map(l => [l.variantId, l.supplierSku]));
      await tx.purchaseOrderItem.deleteMany({ where: { poId: po.id } });
      const at = Date.now();
      for (const [index, item] of items.entries()) {
        const v = byId.get(String(item.variantId))!;
        await tx.purchaseOrderItem.create({ data: {
          poId: po.id, createdAt: new Date(at + index), variantId: v.id, sku: v.sku, variantCode: v.variantCode, barcode: v.barcode,
          supplierSku: supplierSku.get(v.id) || null, productTitle: v.product?.title || 'Unknown Product', color: v.colorName, size: v.size,
          orderedQty: item.orderedQty, unitPrice: item.unitPrice
        } as any });
      }
      // A new product this order made, whose line was taken off, goes to the bin (nothing ever happened to it).
      binned = await binUnusedFromOrder(tx, clientId, po.poNumber, ids);
      return tx.purchaseOrder.update({
        where: { id: po.id },
        data: { totalAmount: items.reduce((sum, i) => sum + Math.round(i.orderedQty * Number(i.unitPrice) * 100), 0) / 100 },
        include: { items: { orderBy: ITEM_ORDER }, supplier: true, location: { select: DELIVER_TO_SELECT } }
      });
    }, { timeout: 60_000, maxWait: 20_000 });
    await this.afterNewItems(clientId, result.poNumber, binned);
    return { ...result, binnedNewProducts: binned.map(b => b.title) };
  }

  /** New products reach the boutique app; binned ones tell it their status. Never fails the order. */
  private async afterNewItems(clientId: string, poNumber: string, binned: { id: string }[]) {
    try {
      const { shareNewWithBoutique } = await import('./boutique/index');
      const { noteProductStatus } = await import('./boutique/price-lock');
      const made = await prisma.product.findMany({ where: { clientId, importKey: { startsWith: `po:${poNumber}:` }, trashedAt: null }, select: { id: true } });
      for (const p of made) await shareNewWithBoutique(clientId, p.id);
      for (const b of binned) await noteProductStatus(clientId, b.id);
    } catch (e) { console.error('[purchase-order] new items: boutique update failed', e); }
  }

  async getPOs(clientId: string) {
    return prisma.purchaseOrder.findMany({
      where: { clientId },
      orderBy: { createdAt: 'desc' },
      include: {
        supplier: { select: { name: true, supplierCode: true } },
        location: { select: DELIVER_TO_SELECT },
        _count: { select: { items: true } }
      }
    });
  }

  async getPOById(clientId: string, id: string) {
    return prisma.purchaseOrder.findFirst({
      where: { id, clientId },
      include: {
        supplier: true,
        location: { select: DELIVER_TO_SELECT },
        // Every delivery, so the order page can list them and print any one again.
        receipts: { include: RECEIPT_INCLUDE, orderBy: { receivedAt: 'asc' } },
        items: {
          orderBy: ITEM_ORDER,
          include: {
            variant: {
              select: {
                stocks: { select: { quantity: true } },
                product: {
                  // basePrice as well as title: a reopened Draft's margin warning compares the
                  // PO cost against what the item sells for, and most variants carry no
                  // sellingPrice of their own -- the product's price is the real one.
                  select: { title: true, basePrice: true }
                },
                // Needed so a reopened Draft PO can still show the margin warning --
                // previously omitted, which silently disabled it for anything but a
                // brand-new PO (see PurchaseOrderDetails.jsx's getMarginWarning).
                // Colour and size, said on each line (20 Dec 2026).
                colorName: true,
                size: true,
                sellingPrice: true,
                averageCost: true
              }
            }
          }
        }
      }
    });
  }

  /**
   * Change the store an order is for.
   *
   * Allowed until the order is fully received or cancelled: plans change after an order goes out
   * (a branch closes for a week, the warehouse takes it instead). Once the goods have all arrived
   * the order is history, and rewriting where it was meant to go would only make the record
   * disagree with itself. The answer says whether the supplier was already told another store, so
   * the screen can remind the person to tell them.
   */
  async setDeliverTo(clientId: string, id: string, locationId: string) {
    const po = await prisma.purchaseOrder.findFirst({
      where: { id, clientId },
      select: { id: true, status: true, locationId: true, location: { select: { name: true } } }
    });
    if (!po) throw refuse('Purchase Order not found', 404);
    if (po.status === PurchaseOrderStatus.RECEIVED || po.status === PurchaseOrderStatus.CANCELLED) {
      throw refuse(`This order is ${po.status === PurchaseOrderStatus.RECEIVED ? 'fully received' : 'cancelled'}, so the store it was for can no longer change.`);
    }

    const location = (await this.deliverToFor(prisma, clientId, locationId))!;
    const changed = po.locationId !== location.id;
    if (changed) {
      // The status is checked again in the write itself. The check above can pass a moment before
      // the last delivery completes the order, and a plain update would then move a finished order.
      const moved = await prisma.purchaseOrder.updateMany({
        where: { id: po.id, clientId, status: { notIn: [PurchaseOrderStatus.RECEIVED, PurchaseOrderStatus.CANCELLED] } },
        data: { locationId: location.id }
      });
      if (moved.count === 0) {
        throw refuse('This order was completed or cancelled a moment ago, so the store it was for can no longer change.', 409);
      }
    }

    return {
      po: await this.getPOById(clientId, id),
      previous: po.location?.name ?? null,
      changed,
      supplierAlreadyTold: changed && !!po.locationId && po.status !== PurchaseOrderStatus.DRAFT
    };
  }

  /**
   * The store an order is for.
   *
   * A store the request names must belong to this shop and be switched on -- an order for a store
   * that cannot take stock in could never be received there. Named none: the store chosen at the
   * top of the app, then MAIN-STORE, then the oldest active store. Null only for a shop with no
   * active store at all, which cannot receive anything yet either.
   */
  private async deliverToFor(db: Prisma.TransactionClient, clientId: string, wanted?: string | null, selected?: string | null) {
    if (wanted) {
      const location = await db.stockLocation.findFirst({ where: { id: wanted, clientId }, select: DELIVER_TO_SELECT });
      if (!location) throw refuse('That store does not belong to this shop.');
      if (!location.active) throw refuse(`${location.name} is switched off, so goods cannot be delivered there.`);
      return location;
    }
    if (selected) {
      const location = await db.stockLocation.findFirst({ where: { id: selected, clientId, active: true }, select: DELIVER_TO_SELECT });
      if (location) return location;
    }
    return await db.stockLocation.findFirst({ where: { clientId, code: 'MAIN-STORE', active: true }, select: DELIVER_TO_SELECT })
      ?? await db.stockLocation.findFirst({ where: { clientId, active: true }, orderBy: { createdAt: 'asc' }, select: DELIVER_TO_SELECT });
  }

  async updatePOStatus(clientId: string, id: string, status: PurchaseOrderStatus) {
    let binned: { id: string; title: string }[] = [];
    const updated = await prisma.$transaction(async (tx) => {
      // Scope the lookup by clientId too — otherwise a caller could pass another
      // tenant's PO id and corrupt that tenant's supplier counters below even
      // though the final update (correctly scoped) would go on to 404.
      const po = await tx.purchaseOrder.findFirst({ where: { id, clientId }, select: { supplierId: true, status: true } });
      if (!po) throw Object.assign(new Error('Purchase Order not found'), { statusCode: 404 });

      /*
       * Which changes this route may make. RECEIVED and PARTIALLY_RECEIVED come only from receiving
       * goods; setting them here said goods had arrived when none had, and closed the order to
       * further receiving. A received order is finished, and a cancelled one stays cancelled.
       * A part-received order may be cancelled -- that is closing it short; what arrived stays.
       */
      const ALLOWED: Record<string, string[]> = {
        DRAFT: ['SENT', 'CANCELLED'],
        SENT: ['SENT', 'CANCELLED'],
        PARTIALLY_RECEIVED: ['CANCELLED'],
        RECEIVED: [],
        CANCELLED: []
      };
      if (!Object.values(PurchaseOrderStatus).includes(status)) {
        throw Object.assign(new Error('That is not a purchase order status.'), { statusCode: 400 });
      }
      if (!(ALLOWED[po.status] ?? []).includes(status)) {
        throw Object.assign(new Error(`This order is ${po.status.toLowerCase().replace('_', ' ')}, so it cannot be marked ${status.toLowerCase().replace('_', ' ')}.`), { statusCode: 409 });
      }

      // Count the supplier once, when the order is actually placed -- not every time something
      // sets the status to SENT. Pressing "Mark as Sent" twice, or emailing a copy of an order
      // the supplier mislaid, used to add another order to their lifetime total each time.
      //
      // No screen reads these two columns today: supplier.service computes totalOrders,
      // totalSpend and lastOrderDate live from the orders themselves, which is why nobody ever
      // noticed. That makes this stored pair a quiet trap rather than a visible bug -- it looks
      // authoritative, it is wrong, and the first screen or report to trust it inherits the
      // error. Kept correct for whoever reaches for it next.
      if (status === PurchaseOrderStatus.SENT && po.status === PurchaseOrderStatus.DRAFT) {
        await tx.supplier.update({
          where: { id: po.supplierId },
          data: {
            lastOrderDate: new Date(),
            totalOrders: { increment: 1 }
          }
        });
      }

      const done = await tx.purchaseOrder.update({
        where: { id, clientId },
        data: { status }
      });
      // Cancelled: the new products this order made, that never got stock, go to the bin (restorable). 22 Dec 2026.
      if (status === PurchaseOrderStatus.CANCELLED) binned = await binUnusedFromOrder(tx, clientId, done.poNumber);
      return done;
    });
    if (binned.length) await this.afterNewItems(clientId, updated.poNumber, binned);
    return { ...updated, binnedNewProducts: binned.map(b => b.title) };
  }

  /**
   * One delivery against the order: stock in, the order's counts up, and a goods receipt note.
   *
   * All three happen in one transaction, so a receipt exists exactly when the stock it describes
   * does. Before the receipt existed a delivery left no trace of itself -- no date, no person, no
   * shop, no supplier invoice -- and two part-deliveries of one order were indistinguishable.
   *
   * Where the goods go, in order: a location on the lines (the older request shape), the one the
   * screen chose, the store the order is for, the location selected at the top of the app, then the
   * shop called MAIN-STORE. The order's own store comes before the top bar because it is a
   * statement about THIS order; the top bar is only where the person happens to be looking.
   * It used to be `findFirst({ where: { clientId } })` -- whichever location the database
   * happened to return first, inactive ones included -- because the screen never sent one.
   */
  async receiveGoods(
    clientId: string,
    id: string,
    input: {
      receipts: { poItemId: string; quantityReceived: number; locationId?: string | null }[];
      locationId?: string | null;
      receivedByName?: string | null;
      receivedByPhone?: string | null;
      supplierReference?: string | null;
      notes?: string | null;
      requestKey?: string | null;
    },
    actor: { id?: string; name?: string } = {},
    selectedLocationId?: string
  ) {
    const lines = input.receipts.filter(r => r.quantityReceived > 0);
    if (lines.length === 0) {
      throw Object.assign(new Error('Enter how many of at least one item arrived.'), { statusCode: 400 });
    }

    const requestKey = input.requestKey?.trim() || null;
    const existing = requestKey ? await this.receiptForRequest(clientId, id, requestKey) : null;
    if (existing) return existing;

    const lineLocations = [...new Set(lines.map(l => l.locationId).filter(Boolean))] as string[];
    if (lineLocations.length > 1) {
      throw Object.assign(new Error('Receive into one location at a time: a receipt says where its goods went.'), { statusCode: 400 });
    }

    return await runTransaction(async (tx) => {
        const po = await tx.purchaseOrder.findFirst({
          where: { id, clientId },
          include: { items: true }
        });

        if (!po) throw Object.assign(new Error('Purchase Order not found'), { statusCode: 404 });
        if (po.status === PurchaseOrderStatus.RECEIVED || po.status === PurchaseOrderStatus.CANCELLED) {
          // Usually a second press of Receive, or a stale screen: say what happened, not the status code.
          throw Object.assign(new Error(po.status === PurchaseOrderStatus.RECEIVED
            ? 'Everything on this purchase order has already been received. Refresh to see it.'
            : 'This purchase order was cancelled, so nothing can be received on it.'), { statusCode: 400 });
        }

        const location = await this.receivingLocation(tx, clientId, lineLocations[0] || input.locationId, [po.locationId, selectedLocationId]);

        const itemMap = new Map(po.items.map(i => [i.id, i]));
        const now = new Date();
        const receiptLines: Prisma.PurchaseReceiptItemCreateWithoutReceiptInput[] = [];
        const seen = new Set<string>();

        for (const receipt of lines) {
          // itemMap is built from THIS po's items; without this check the findUnique below
          // matched a line on any other PO in the tenant and booked the receipt -- and the
          // resulting stock/lastPurchaseCost writes -- against that unrelated PO instead.
          if (!itemMap.has(receipt.poItemId)) {
            throw Object.assign(new Error(`PO Item ${receipt.poItemId} does not belong to this purchase order`), { statusCode: 400 });
          }
          // The same line twice in one delivery would each be checked against the remaining
          // quantity before either was added, and so could receive more than was ordered.
          if (seen.has(receipt.poItemId)) {
            throw Object.assign(new Error('Each item can appear once in a delivery.'), { statusCode: 400 });
          }
          seen.add(receipt.poItemId);

          const currentPoItem = await tx.purchaseOrderItem.findUnique({ where: { id: receipt.poItemId } });
          if (!currentPoItem) throw Object.assign(new Error(`PO Item ${receipt.poItemId} not found`), { statusCode: 404 });

          if (currentPoItem.receivedQty + receipt.quantityReceived > currentPoItem.orderedQty) {
            throw Object.assign(new Error(`Cannot receive more than remaining quantity for SKU ${currentPoItem.sku}`), { statusCode: 400 });
          }

          // 1. Update PO Item atomically
          const poItem = await tx.purchaseOrderItem.update({
            where: { id: receipt.poItemId },
            data: {
              receivedQty: { increment: receipt.quantityReceived },
              lastReceivedAt: now
            }
          });

          // Atomic double-check
          if (poItem.receivedQty > poItem.orderedQty) {
            throw Object.assign(new Error(`Cannot receive more than remaining quantity for SKU ${poItem.sku}`), { statusCode: 400 });
          }

          // 2. Adjust Inventory atomically with WAC Calculation using central mutation service
          await inventoryMutationService.applyMovement({
            clientId,
            locationId: location.id,
            variantId: poItem.variantId,
            movementType: 'IN',
            reason: InventoryReason.PURCHASE_RECEIPT,
            quantityDelta: receipt.quantityReceived,
            unitCost: Number(poItem.unitPrice),
            referenceType: 'PO',
            referenceId: po.poNumber,
            notes: 'PO Receipt',
            // Who actually counted it in. This was the string 'Admin' for every receipt ever
            // taken, whoever took it.
            createdBy: actor.name || actor.id || 'Unknown',
            tx
          });

          // applyMovement above already blends this into averageCost; lastPurchaseCost is
          // a separate, simpler field -- "what did the last PO actually charge", not a
          // blended figure -- and was never being written anywhere despite existing on
          // the schema and being exposed in variant API responses.
          await tx.productVariant.update({
            where: { id: poItem.variantId },
            data: { lastPurchaseCost: poItem.unitPrice }
          });

          receiptLines.push({
            poItem: { connect: { id: poItem.id } },
            variant: { connect: { id: poItem.variantId } },
            sku: poItem.sku,
            variantCode: poItem.variantCode,
            productTitle: poItem.productTitle,
            color: poItem.color,
            size: poItem.size,
            orderedQty: poItem.orderedQty,
            receivedBefore: currentPoItem.receivedQty,
            quantity: receipt.quantityReceived,
            unitPrice: poItem.unitPrice
          });
        }

        // Inside the transaction, so a delivery that fails leaves no gap in the GRN numbers.
        const receiptNumber = await generateSequentialCode(clientId, 'GRN', 'PURCHASE_RECEIPT', tx as any);
        const receipt = await tx.purchaseReceipt.create({
          data: {
            clientId,
            receiptNumber,
            po: { connect: { id: po.id } },
            location: { connect: { id: location.id } },
            receivedById: actor.id ?? null,
            recordedByName: actor.name ?? null,
            // The route requires a typed receiver; a caller inside the server that has none (a
            // script, a future integration) falls back to the account, as receipts always did.
            receivedByName: input.receivedByName?.trim() || actor.name || null,
            receivedByPhone: input.receivedByPhone?.trim() || null,
            supplierReference: input.supplierReference?.trim() || null,
            notes: input.notes?.trim() || null,
            requestKey,
            receivedAt: now,
            items: { create: receiptLines }
          },
          include: RECEIPT_INCLUDE
        });

        // Determine new PO Status
        // Re-fetch items to get the most updated received quantities
        const updatedItems = await tx.purchaseOrderItem.findMany({ where: { poId: id } });
        const isFullyReceived = updatedItems.every(i => i.receivedQty >= i.orderedQty);
        const isPartiallyReceived = updatedItems.some(i => i.receivedQty > 0);

        let newStatus: PurchaseOrderStatus = po.status;
        let receivedAt = po.receivedAt;

        if (isFullyReceived) {
          newStatus = PurchaseOrderStatus.RECEIVED;
          receivedAt = now;
        } else if (isPartiallyReceived) {
          newStatus = PurchaseOrderStatus.PARTIALLY_RECEIVED;
        }

        const updated = await tx.purchaseOrder.update({
          where: { id },
          data: {
            status: newStatus,
            receivedAt
          },
          include: {
            items: { orderBy: ITEM_ORDER }
          }
        });

        return { po: updated, receipt, duplicate: false };
      }, {
        label: 'receive delivery',
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        // Every line costs several round trips to the database, and a delivery can have many
        // lines, so this budget is for the whole receipt, not for one row.
        timeout: 120000,
        // Two presses of the same Confirm Receipt that both got past the check above: one wins,
        // and the other is told what the winner recorded rather than failing. The same answer
        // is what makes a retry safe if an attempt committed but the answer was lost.
        alreadyDone: requestKey ? () => this.receiptForRequest(clientId, id, requestKey) : undefined,
        tooSlowMessage: 'Saving this delivery took too long, so nothing was recorded. Check the order and try again.'
      });
  }

  /** The receipt a request key already produced, with the order as it stands now. */
  private async receiptForRequest(clientId: string, poId: string, requestKey: string) {
    const receipt = await prisma.purchaseReceipt.findUnique({
      where: { uq_purchase_receipt_request: { clientId, requestKey } },
      include: RECEIPT_INCLUDE
    });
    if (!receipt) return null;
    if (receipt.poId !== poId) {
      throw Object.assign(new Error('That receipt key was already used for a different purchase order.'), { statusCode: 409 });
    }
    const po = await prisma.purchaseOrder.findFirstOrThrow({ where: { id: poId, clientId }, include: { items: { orderBy: ITEM_ORDER } } });
    return { po, receipt, duplicate: true };
  }

  /**
   * A location of this shop that can take stock in.
   *
   * `wanted` was asked for, so a wrong one is refused. `preferred` were not -- the order's store and
   * the top bar -- so one that has since been switched off is passed over rather than refused.
   */
  private async receivingLocation(tx: Prisma.TransactionClient, clientId: string, wanted?: string | null, preferred: (string | null | undefined)[] = []) {
    if (wanted) {
      const location = await tx.stockLocation.findFirst({ where: { id: wanted, clientId } });
      if (!location) throw Object.assign(new Error('That location does not belong to this shop.'), { statusCode: 400 });
      if (!location.active) throw Object.assign(new Error(`${location.name} is switched off, so it cannot take stock in.`), { statusCode: 400 });
      return location;
    }
    for (const id of preferred) {
      if (!id) continue;
      const location = await tx.stockLocation.findFirst({ where: { id, clientId, active: true } });
      if (location) return location;
    }
    const location =
      await tx.stockLocation.findFirst({ where: { clientId, code: 'MAIN-STORE', active: true } })
      ?? await tx.stockLocation.findFirst({ where: { clientId, active: true }, orderBy: { createdAt: 'asc' } });
    if (!location) throw Object.assign(new Error('Add a location before receiving stock.'), { statusCode: 400 });
    return location;
  }

  /**
   * Emails the order to the supplier, and only then records it as sent.
   *
   * The order of those two matters. "Mark as Sent" already existed and is honest about what it
   * does -- it records that YOU sent it somewhere else. This one does the sending, so the
   * status only moves if the message actually left. A status that says SENT when the email
   * bounced is worse than no email feature at all: the merchant stops chasing it.
   */
  async emailToSupplier(clientId: string, id: string, orderedByName?: string) {
    const po = await prisma.purchaseOrder.findFirst({
      where: { id, clientId },
      include: { supplier: true, items: { orderBy: ITEM_ORDER }, location: { select: DELIVER_TO_SELECT } }
    });
    if (!po) throw Object.assign(new Error('Purchase Order not found'), { statusCode: 404 });

    // A supplier cannot deliver to "one of our stores". Only older orders can have none.
    if (!po.location) {
      throw refuse('Choose the store this order is for before sending it, so the supplier knows where to deliver.');
    }

    // Said plainly, and early, because the fix is on a different screen. "Failed to send" would
    // leave the merchant retrying a button that can never work.
    const to = po.supplier?.email?.trim();
    if (!to) {
      throw Object.assign(
        new Error(`${po.supplier?.name || 'This supplier'} has no email address. Add one on the supplier, then send again.`),
        { statusCode: 400 }
      );
    }
    if (po.items.length === 0) {
      throw Object.assign(new Error('This order has no items to send.'), { statusCode: 400 });
    }
    if (!mailService.isConfigured()) {
      throw Object.assign(
        new Error('Email is not set up on this server yet. Use "Send on WhatsApp" instead.'),
        { statusCode: 503 }
      );
    }

    const unitOf = new Map((await prisma.productVariant.findMany({ where: { id: { in: po.items.map(i => i.variantId).filter(Boolean) as string[] } }, select: { id: true, product: { select: { soldBy: true } } } }))
      .map(v => [v.id, String(v.product.soldBy)]));
    const { businessName } = await getShopSettings(clientId);
    const letterhead = await prisma.clientSettings.findUnique({ where: { clientId }, select: { businessAddress: true, businessPhone: true } });

    const result = await mailService.sendPurchaseOrder({
      to,
      supplierName: po.supplier.name,
      poNumber: po.poNumber,
      shopName: businessName || 'Your customer',
      orderedByName,
      expectedDeliveryDate: po.expectedDeliveryDate,
      // The store's own address when it has one; otherwise the shop's, which for a one-store shop
      // is the same place.
      deliverTo: {
        name: po.location.name,
        address: po.location.address || letterhead?.businessAddress || null,
        phone: po.location.phone || letterhead?.businessPhone || null
      },
      notes: po.notes,
      // Cloth and things sold by weight are kept per centimetre / gram (a boutique's orders hold them, 20 Nov 2026):
      // the supplier reads metres and kilograms, at the price per metre or kilogram -- never "850 x Rs 3".
      items: po.items.map(i => {
        const soldBy = unitOf.get(i.variantId);
        const f = factorOf(soldBy);
        const per = soldBy === 'METRE' ? 'metres' : soldBy === 'KILOGRAM' ? 'kg' : null;
        return {
          title: i.productTitle,
          sku: i.sku,
          variantLabel: [i.color, i.size, per].filter(Boolean).join(' / ') || undefined,
          quantity: i.orderedQty / f,
          unitPrice: Math.round(Number(i.unitPrice) * f * 100) / 100
        };
      }),
      total: po.items.reduce((sum, i) => sum + i.orderedQty * Number(i.unitPrice), 0)
    });

    if (!result.sent) {
      throw Object.assign(
        new Error(result.reason || 'The email could not be sent. The order has not been marked as sent.'),
        { statusCode: 502 }
      );
    }

    // Only a Draft advances. Re-sending a copy of an order already in flight is a normal thing
    // to do -- the supplier lost it, or asked for it again -- and it must not roll a
    // part-received order back to SENT or count the supplier a second time.
    if (po.status === PurchaseOrderStatus.DRAFT) {
      await this.updatePOStatus(clientId, id, PurchaseOrderStatus.SENT);
    }

    return { sent: true, to, poNumber: po.poNumber, statusChanged: po.status === PurchaseOrderStatus.DRAFT };
  }

}

export const purchaseOrderService = new PurchaseOrderService();

import { inventoryRepository } from '../repositories/inventory.repository';
import { TransactionType, InventoryReason, Prisma } from '@prisma/client';
import { inventoryMutationService } from './inventory-mutation.service';
import { prisma } from '../lib/prisma';
import { isLowStock, lowStockThreshold } from '../lib/lowStock';
import { unitCostOf, isEstimatedBasis } from '../lib/inventoryValuation';

/**
 * A service (fall & pico, stitching) keeps no stock, and the ledger quietly moves nothing for one -- right for a sale,
 * wrong for a person adding stock by hand, who was told nothing (27 Nov 2026: a saree ticked as a service by mistake,
 * its stock "added" and never recorded). These three are the by-hand doors, so they say so instead.
 */
async function refuseService(clientId: string, variantId: string) {
  const v = await prisma.productVariant.findFirst({ where: { id: variantId, clientId }, select: { product: { select: { isService: true, productCode: true } } } });
  if (v?.product?.isService) {
    throw Object.assign(new Error(`${v.product.productCode} is marked as a service (no stock), so stock is not kept for it. If you keep it on a shelf, open the product, untick "This is a service" on Overview, and add the stock again.`), { statusCode: 409 });
  }
}

export class InventoryService {
  
  // performedBy: who did it, from the session. It was the clientId -- "demo-client" on every movement
  // a person made by hand -- so the ledger could never say which member of staff moved stock.
  async stockIn(clientId: string, locationId: string, variantId: string, quantity: number, reason?: string, referenceType?: string, reference?: string, unitCost?: number, notes?: string, performedBy?: string) {
    await refuseService(clientId, variantId);
    return inventoryMutationService.applyMovement({
      clientId, 
      locationId,
      variantId, 
      movementType: 'IN', 
      quantityDelta: Math.abs(quantity), // Stock In is always positive
      reason: (reason as InventoryReason) || 'PURCHASE',
      referenceId: reference,
      referenceType: referenceType || 'MANUAL', 
      unitCost,
      notes,
      createdBy: performedBy || 'SYSTEM'
    });
  }

  async stockOut(clientId: string, locationId: string, variantId: string, quantity: number, reason?: string, referenceType?: string, reference?: string, notes?: string, performedBy?: string, spots?: { spotId: string; quantity: number }[]) {
    await refuseService(clientId, variantId);
    return inventoryMutationService.applyMovement({
      spots,
      clientId, 
      locationId,
      variantId, 
      movementType: 'OUT', 
      quantityDelta: -Math.abs(quantity), // Stock Out is always negative
      reason: (reason as InventoryReason) || 'SALE',
      referenceId: reference,
      referenceType: referenceType || 'MANUAL', 
      notes,
      createdBy: performedBy || 'SYSTEM'
    });
  }

  async adjustment(clientId: string, locationId: string, variantId: string, quantityChange: number, reason?: string, referenceType?: string, reference?: string, notes?: string, performedBy?: string) {
    await refuseService(clientId, variantId);
    // Adjustment can be positive or negative
    return inventoryMutationService.applyMovement({
      clientId, 
      locationId,
      variantId, 
      movementType: 'ADJUSTMENT', 
      quantityDelta: quantityChange,
      reason: (reason as InventoryReason) || 'MANUAL_ADJUSTMENT',
      referenceId: reference, 
      referenceType: referenceType || 'MANUAL',
      notes,
      createdBy: performedBy || 'SYSTEM'
    });
  }

  async getTransactions(clientId: string, filters: any = {}) {
    return inventoryRepository.getTransactions(clientId, filters);
  }

  async getVariants(clientId: string, filters: any = {}, locationId?: string) {
    const { search, status, lowStock, outOfStock, sortBy, order = 'asc', page = 1, limit = 50 } = filters;
    const skip = (page - 1) * limit;

    // Services (fall & pico, stitching) keep no stock, so they are never on the stock list.
    const where: Prisma.ProductVariantWhereInput = { clientId, AND: [{ product: { isService: false } }] };

    // Search by SKU, variantCode, barcode, or product title
    if (search) {
      where.OR = [
        { sku: { contains: search, mode: 'insensitive' } },
        { variantCode: { contains: search, mode: 'insensitive' } },
        { barcode: { contains: search, mode: 'insensitive' } },
        { product: { title: { contains: search, mode: 'insensitive' } } }
      ];
    }

    // When a location is selected, all quantity-based filters/aggregates are scoped to it.
    const scopedGt0 = locationId ? { locationId, quantity: { gt: 0 } } : { quantity: { gt: 0 } };

    // LOW_STOCK / HEALTHY and "sort by quantity" can't be expressed in the database query:
    //   - on-hand quantity is a SUM over the InventoryStock rows, not a column on
    //     ProductVariant. `orderBy: { quantity: order }` therefore threw
    //     PrismaClientValidationError and 500'd the whole Inventory Overview -- picking
    //     "Lowest/Highest Stock First" emptied the table until you changed sort again.
    //   - the low-stock threshold is per-variant, `max(reorderLevel, 10)`, and Prisma
    //     can't compare a related row's quantity against the parent's reorderLevel. The
    //     filter used a hardcoded `<= 10`, so a variant with reorderLevel 25 and 20 on
    //     hand was badged "Low Stock" by this same service yet vanished from the list
    //     when you filtered by Low Stock.
    // Both are resolved in one in-memory pass below, using exactly the threshold the
    // badge uses, so the filter and the badge can no longer disagree.
    const isLowStockView = status === 'LOW_STOCK' || lowStock === 'true';
    const isHealthyView = status === 'HEALTHY';
    /*
     * Sorting by cost or value is computed too, now that the figure shown is a fallback chain
     * rather than one column. Ordering by average_cost in the database would sort almost every
     * row of a shop that has never entered costs as 0 while the table displayed a price beside
     * it -- a column that visibly is not in the order it claims to be.
     */
    const isCostSort = sortBy === 'averageCost' || sortBy === 'inventoryValue';
    const needsComputedPass = sortBy === 'quantity' || isLowStockView || isHealthyView || isCostSort;

    if (status === 'ARCHIVED') {
      where.product = { status: { in: ['ARCHIVED', 'TRASHED'] as any } };
    } else if (status === 'OUT_OF_STOCK') {
      where.stocks = { none: scopedGt0 };
      where.product = { status: { in: ['ACTIVE', 'DRAFT'] as any } };
    } else if (isLowStockView || isHealthyView) {
      // Quantity predicate deliberately omitted -- applied in the computed pass.
      where.product = { status: { in: ['ACTIVE', 'DRAFT'] as any } };
    }

    if (outOfStock === 'true') {
      where.stocks = { none: scopedGt0 };
    }

    const orderBy: any = {};
    if (sortBy === 'productTitle') {
      orderBy.product = { title: order };
    } else if (['sku', 'updatedAt'].includes(sortBy)) {
      orderBy[sortBy] = order;
    } else {
      orderBy.createdAt = 'desc';
    }
    // The id breaks ties. Variants made together share a createdAt (and often an updatedAt), and
    // without a tie-breaker Postgres may order them differently from one page to the next -- the
    // same row on pages 1 and 2, another on neither, and the same key twice in the table.
    const ordering: any[] = [orderBy, { id: 'asc' }];

    const onHand = (stocks: { locationId: string | null; quantity: number }[]) =>
      (locationId ? stocks.filter(s => s.locationId === locationId) : stocks)
        .reduce((acc, s) => acc + s.quantity, 0);

    /*
     * The rule now lives in lib/lowStock, and this screen asks it rather than keeping its
     * own copy. The copy here substituted 10 whenever the reorder level was 0, which no
     * other surface did -- so a variant set to 0 was badged Low Stock here and nowhere else.
     * The note in that file explains why the exact level wins.
     */

    let variants: any[];
    let total: number;

    if (needsComputedPass) {
      // Pull just the id + the numbers needed to compute on-hand for every matching
      // variant (no `include`, no pagination), then filter/sort/paginate here and
      // re-fetch only the page's rows in full.
      const candidates = await prisma.productVariant.findMany({
        where,
        orderBy: ordering,
        select: {
          id: true,
          reorderLevel: true,
          mostStock: true,
          stocks: { select: { locationId: true, quantity: true } },
          // Only when the sort needs them: this pulls every matching variant, unpaginated, and
          // six more columns across a large catalogue is not free.
          ...(isCostSort ? {
            averageCost: true, lastPurchaseCost: true, costPrice: true,
            sellingPrice: true, compareAtPrice: true,
            product: { select: { basePrice: true } }
          } : {})
        }
      });

      // reorderLevel is carried through rather than pre-reduced to a threshold, because
      // "not tracked" is a third answer that a single number cannot express: such a variant
      // is neither low nor, meaningfully, healthy-by-comparison.
      let computed = candidates.map((v: any) => {
        const qty = onHand(v.stocks);
        const cost = isCostSort ? unitCostOf(v, v.product?.basePrice).unitCost : 0;
        return { id: v.id, qty, reorderLevel: v.reorderLevel, mostStock: v.mostStock, cost, value: qty * cost };
      });

      if (isLowStockView) {
        /*
         * In stock, AND low -- the badge's order, not just its rule.
         *
         * The badge below decides OUT_OF_STOCK before it ever asks isLowStock, and isLowStock
         * says yes to zero (nothing on hand is at or below any reorder level). This filter asked
         * only isLowStock, so "Low Stock" returned every out-of-stock variant too -- measured on
         * demo-client, the first hundred rows of the Low Stock list were all badged Out of Stock.
         * A merchant using the filter to decide what to reorder soon saw a list of what had
         * already run out.
         */
        computed = computed.filter(v => v.qty > 0 && isLowStock(v.qty, v.reorderLevel, v.mostStock));
      } else if (isHealthyView) {
        // In stock, and not low. A variant nobody tracks counts as healthy once it has
        // stock -- the alternative is a Healthy filter that hides most of a new catalogue.
        computed = computed.filter(v => v.qty > 0 && !isLowStock(v.qty, v.reorderLevel, v.mostStock));
      }

      if (sortBy === 'quantity') {
        computed.sort((a, b) => (order === 'desc' ? b.qty - a.qty : a.qty - b.qty));
      } else if (isCostSort) {
        const of = (r: typeof computed[number]) => (sortBy === 'averageCost' ? r.cost : r.value);
        computed.sort((a, b) => (order === 'desc' ? of(b) - of(a) : of(a) - of(b)));
      }

      total = computed.length;
      const pageIds = computed.slice(skip, skip + Number(limit)).map(v => v.id);

      const rows = pageIds.length
        ? await prisma.productVariant.findMany({
            where: { id: { in: pageIds } },
            include: {
              product: { select: { title: true, category: true, status: true, basePrice: true, soldBy: true, minCut: true } },
              stocks: true
            }
          })
        : [];

      // `IN (...)` gives no ordering guarantee -- restore the order computed above.
      const byId = new Map(rows.map(r => [r.id, r]));
      variants = pageIds.map(id => byId.get(id)).filter(Boolean) as any[];
    } else {
      [variants, total] = await Promise.all([
        prisma.productVariant.findMany({
          where,
          orderBy: ordering,
          skip,
          take: Number(limit),
          include: {
            product: { select: { title: true, category: true, status: true, basePrice: true, soldBy: true, minCut: true } },
            stocks: true
          }
        }),
        prisma.productVariant.count({ where })
      ]);
    }

    // Map to UI-ready DTO
    const items = variants.map(v => {
      // Quantity is scoped to the selected location when one is active, otherwise summed globally
      const qty = onHand(v.stocks);

      let inventoryStatus = 'HEALTHY';
      if (v.product.status === 'ARCHIVED' || v.product.status === 'TRASHED') {
        inventoryStatus = 'ARCHIVED';
      } else if (qty <= 0) {
        inventoryStatus = 'OUT_OF_STOCK';
      } else if (isLowStock(qty, v.reorderLevel, v.mostStock)) {
        inventoryStatus = 'LOW_STOCK';
      }

      /*
       * The same valuation chain the dashboard and the reports use.
       *
       * This table read average_cost alone, and average_cost is 0 for any shop that set opening
       * stock without a costed purchase. Measured on swathy-reddy-boutique: 110 units, this
       * screen said the stock was worth nothing while the dashboard said 13,76,334 -- the same
       * goods, two screens, and no way for the owner to tell which was lying. That is the exact
       * disagreement lib/inventoryValuation exists to end; this screen simply never got joined
       * to it.
       *
       * basis comes back with the figure so the row can be marked as an estimate. The last three
       * steps of the chain are PRICES, so they overstate by the margin, and a number like that
       * shown without a word is worse than the zero it replaced.
       */
      const { unitCost, basis } = unitCostOf(v, v.product?.basePrice);
      const averageCost = unitCost;
      /*
       * Computed, never read from the stored inventory_value column.
       *
       * That column is written by inventory-mutation.service as quantity x averageCost, so it is
       * only as fresh as the last movement -- a variant given an average cost by any other route
       * has a real cost sitting beside a stored value of zero. The row then contradicts itself in
       * public: 1,200 in the cost column, 3 on hand, and 0 in the value column. Multiplying the
       * two figures the row is already showing cannot do that.
       */
      const inventoryValue = qty * unitCost;

      return {
        variantId: v.id,
        productId: v.productId,
        sku: v.sku,
        productTitle: v.product.title,
        // Colour and size in words (20 Dec 2026): two colours can share SKU letters (DAR = Dark Red and Dark Goldenrod).
        colorName: (v as any).colorName ?? null,
        size: (v as any).size ?? null,
        // How it is sold (PLAN-fabrics.md): METRE rows are centimetres and per-centimetre costs; the screen shows metres.
        soldBy: (v.product as any).soldBy ?? 'PIECE',
        minCut: (v.product as any).minCut ?? null,
        category: v.product.category,
        quantity: qty,
        averageCost,
        inventoryValue,
        /*
         * Said, not implied. AVERAGE/LAST_PURCHASE/COST_PRICE are what the goods cost;
         * SELLING/COMPARE_AT/BASE are what they sell for, standing in because nothing better was
         * ever recorded. NONE means the figure really is nothing yet.
         */
        costBasis: basis,
        costIsEstimate: isEstimatedBasis(basis),
        status: v.product.status,
        inventoryStatus,
        // Sent so the screen can work out the badge for itself after it has moved a quantity
        // optimistically. Without it, receiving six pieces against a reorder level of five
        // showed "Low Stock 10" until the refetch landed -- a row contradicting itself, on the
        // screen whose whole job is telling you what is running out.
        reorderLevel: v.reorderLevel ?? null,
        lowStockThreshold: lowStockThreshold(v.reorderLevel, v.mostStock),
        updatedAt: v.updatedAt
      };
    });

    return {
      items,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        pages: Math.ceil(total / Number(limit))
      }
    };
  }

  async getMetadata() {
    return {
      // Reasons a person can pick. SHELF_MOVE is recorded by the shelves service, never chosen by hand.
      inventoryReasons: Object.values(InventoryReason).filter(r => r !== 'SHELF_MOVE'),
      transactionTypes: Object.values(TransactionType)
    };
  }

  async getAlerts(clientId: string) {
    const alerts = await inventoryRepository.getInventoryAlerts(clientId) as any[];
    
    // Process raw query results
    const outOfStock = alerts.filter(a => a.quantity <= 0);
    const lowStock = alerts.filter(a => a.quantity > 0 && a.quantity <= a.reorderLevel);

    return {
      outOfStock,
      lowStock,
      totalAlerts: alerts.length
    };
  }
}

export const inventoryService = new InventoryService();

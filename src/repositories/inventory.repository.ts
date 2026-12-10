import { prisma } from '../lib/prisma';
import { withPerformerNames } from '../lib/performerNames';
import { TransactionType } from '@prisma/client';

export class InventoryRepository {
  
  async createTransaction(
    clientId: string,
    variantId: string,
    type: TransactionType,
    quantityChange: number,
    reason: any, // or InventoryReason
    reference?: string,
    notes?: string,
    createdBy?: string,
    unitCost?: number
  ) {
    // We must ensure the variant belongs to the client before updating stock
    const variant = await prisma.productVariant.findFirst({
      where: { id: variantId, clientId }
    });

    if (!variant) throw new Error("Variant not found or unauthorized");

    const defaultLoc = await prisma.stockLocation.findFirst({ where: { clientId, code: 'MAIN-STORE' } });
    const stock = await prisma.inventoryStock.findFirst({
      where: { variantId, locationId: defaultLoc!.id }
    });
    const balanceBefore = stock?.quantity || 0;
    
    // Execute in a transaction to guarantee atomicity
    return prisma.$transaction(async (tx) => {
      // 1. Create the audit record
      const transaction = await tx.inventoryTransaction.create({
        data: {
          clientId,
          locationId: defaultLoc!.id,
          variantId,
          type,
          reason,
          balanceBefore,
          balanceAfter: balanceBefore + quantityChange,
          quantity: quantityChange, // can be positive or negative
          notes,
          createdBy
        }
      });

      // WAC Calculation Logic
      let isCostAffecting = (reason === 'INITIAL_STOCK' || reason === 'STOCK_IN' || reason === 'PURCHASE_RECEIPT');
      let costToApply = unitCost || Number((variant as any).averageCost);

      if (isCostAffecting && costToApply !== undefined) {
        // Stock Increase: Recalculate WAC
        await tx.$executeRaw`
          UPDATE "inventory_product_variants"
          SET 
            "inventory_value" = "inventory_value" + (${quantityChange} * ${costToApply}),
            "average_cost" = CASE 
              WHEN (COALESCE((SELECT SUM(quantity) FROM inventory_stocks WHERE variant_id = ${variantId}), 0) + ${quantityChange}) > 0 
              THEN ("inventory_value" + (${quantityChange} * ${costToApply})) / (COALESCE((SELECT SUM(quantity) FROM inventory_stocks WHERE variant_id = ${variantId}), 0) + ${quantityChange})
              ELSE "average_cost" 
            END,
            "last_cost_updated_at" = NOW(),
            "updated_at" = NOW()
          WHERE "id" = ${variantId}
        `;
      } else {
        // Stock Decrease or Adjustment Up (without explicit cost): Keep WAC, deduct value proportionally
        await tx.$executeRaw`
          UPDATE "inventory_product_variants"
          SET 
            "inventory_value" = (COALESCE((SELECT SUM(quantity) FROM inventory_stocks WHERE variant_id = ${variantId}), 0) + ${quantityChange}) * "average_cost",
            "updated_at" = NOW()
          WHERE "id" = ${variantId}
        `;
      }

      const updatedVariant = await tx.productVariant.findUnique({
        where: { id: variantId }
      });

      const updatedStock = await tx.inventoryStock.findFirst({
        where: { variantId, locationId: defaultLoc!.id }
      });

      // Prevent negative stock
      if (!updatedStock || updatedStock.quantity < 0) {
        throw new Error("Insufficient stock to complete this transaction");
      }

      return { transaction, variant: updatedVariant };
    });
  }

  async getTransactions(clientId: string, filters: any = {}) {
    const { variantId, page = 1, limit = 50 } = filters;
    const skip = (page - 1) * limit;

    // Moves between shelves are quantity-0 rows with their own history on each shelf.
    const where: any = { clientId, reason: { not: 'SHELF_MOVE' } };
    if (variantId) where.variantId = variantId;

    const [transactions, total] = await Promise.all([
      prisma.inventoryTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: Number(limit),
        include: {
          variant: {
            include: {
              product: {
                select: { title: true, productCode: true }
              }
            }
          }
        }
      }),
      prisma.inventoryTransaction.count({ where })
    ]);

    return {
      data: await withPerformerNames(clientId, transactions),
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        pages: Math.ceil(total / Number(limit))
      }
    };
  }

  /**
   * Variants at or below their reorder level. Raw SQL because the condition compares two
   * columns of the same row, which Prisma's where clause cannot express; fetching everything
   * and filtering in JS would not survive a real catalog.
   *
   * The ::int cast on the quantity matters: SUM() over an integer column returns bigint,
   * which Prisma surfaces as a JS BigInt, and JSON.stringify throws on those. Without it this
   * would serialize fine for tenants with nothing running low and fail with a 500 for exactly
   * the tenants the query is meant to help.
   */
  async getInventoryAlerts(clientId: string) {
    return prisma.$queryRaw`
      SELECT 
        v.id, v.sku, COALESCE(s.qty, 0)::int as quantity, v.reorder_level as "reorderLevel", v.variant_code as "variantCode", v.barcode, v.size, v.color_name as "colorName", v.hex_code as "hexCode",
        p.title as "productTitle", p.id as "productId"
      FROM inventory_product_variants v
      JOIN inventory_products p ON v.product_id = p.id
      LEFT JOIN (SELECT variant_id, SUM(quantity) as qty FROM inventory_stocks WHERE client_id = ${clientId} GROUP BY variant_id) s ON s.variant_id = v.id
      WHERE v.client_id = ${clientId}
        AND p.status IN ('ACTIVE', 'ARCHIVED')
        AND p.is_service = false
        AND COALESCE(s.qty, 0) <= v.reorder_level
        AND v.most_stock > GREATEST(v.reorder_level, 1)  -- lib/lowStock: only what came down to its number
      ORDER BY (COALESCE(s.qty, 0)::float / GREATEST(v.reorder_level, 1)) ASC
    `;
  }
}

export const inventoryRepository = new InventoryRepository();

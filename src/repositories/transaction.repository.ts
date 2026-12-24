import { prisma } from '../lib/prisma';
import { withPerformerNames } from '../lib/performerNames';
import { Prisma, TransactionType, InventoryReason } from '@prisma/client';

export class TransactionRepository {
  
  async createTransaction(clientId: string, data: {
    variantId: string;
    type: TransactionType;
    reason: InventoryReason;
    quantity: number;
    notes?: string;
    referenceType?: string;
    referenceId?: string;
    metadata?: any;
    createdBy?: string;
  }) {
    return prisma.$transaction(async (tx) => {
      // 1. Fetch current variant quantity
      const defaultLoc = await tx.stockLocation.findFirst({ where: { clientId, code: 'MAIN-STORE' } });
      const stock = await tx.inventoryStock.findFirst({
        where: { variantId: data.variantId, locationId: defaultLoc!.id }
      });

      const balanceBefore = stock?.quantity || 0;
      let balanceAfter = balanceBefore;

      // 3. Calculate new quantity
      if (data.type === 'IN') {
        balanceAfter = balanceBefore + data.quantity;
      } else if (data.type === 'OUT') {
        balanceAfter = balanceBefore - data.quantity;
      } else if (data.type === 'ADJUSTMENT') {
        balanceAfter = balanceBefore + data.quantity;
      }

      // 4. Reject if negative
      if (balanceAfter < 0) {
        throw new Error("Insufficient inventory: Resulting quantity cannot be negative");
      }

      // 5. Create transaction record
      const transaction = await tx.inventoryTransaction.create({
        data: {
          clientId,
          locationId: defaultLoc!.id,
          variantId: data.variantId,
          type: data.type,
          reason: data.reason,
          quantity: data.quantity, // store the delta
          balanceBefore,
          balanceAfter,
          notes: data.notes,
          referenceType: data.referenceType,
          referenceId: data.referenceId,
          metadata: data.metadata || {},
          createdBy: data.createdBy
        }
      });

      // 6. Update variant quantity
      await tx.inventoryStock.update({
        where: { variantId_locationId: { variantId: data.variantId, locationId: defaultLoc!.id } },
        data: { quantity: balanceAfter }
      });

      return transaction;
    });
  }

  async getTransactions(clientId: string, filters: {
    productId?: string;
    variantId?: string;
    type?: TransactionType;
    reason?: InventoryReason;
    from?: string;
    to?: string;
    page: number;
    limit: number;
  }) {
    const where: Prisma.InventoryTransactionWhereInput = { clientId };

    if (filters.variantId) {
      where.variantId = filters.variantId;
    }
    
    if (filters.productId) {
      where.variant = { productId: filters.productId };
    }

    if (filters.type) {
      where.type = filters.type;
    }

    if (filters.reason) {
      where.reason = filters.reason;
    } else {
      // Moves between shelves are quantity-0 rows; they have their own history on each shelf. Shown
      // here only when asked for by reason.
      where.reason = { not: 'SHELF_MOVE' };
    }

    if (filters.from || filters.to) {
      where.createdAt = {};
      if (filters.from) where.createdAt.gte = new Date(filters.from);
      if (filters.to) where.createdAt.lte = new Date(filters.to);
    }

    const skip = (filters.page - 1) * filters.limit;

    const [total, data] = await Promise.all([
      prisma.inventoryTransaction.count({ where }),
      prisma.inventoryTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: filters.limit,
        include: {
          variant: {
            // The ledger's "Product & SKU" column renders tx.variant.product.title above
            // the SKU; without this relation it was blank on every single row.
            select: {
              sku: true,
              size: true,
              colorName: true,
              product: { select: { title: true, soldBy: true } }
            }
          },
          location: { select: { name: true } }
        }
      })
    ]);

    // Who, as a name or "System" -- never the shop's id or a raw user id (lib/performerNames). What it came from, as the
    // shop knows it (SO-000003, RET-000001, PO-000001), never an internal id.
    const named = await withPerformerNames(clientId, data);
    const refs = await readableRefs(clientId, named);
    return { total, data: named.map((t: any, i: number) => ({ ...t, ref: refs[i] })), page: filters.page, limit: filters.limit };
  }
}

export const transactionRepository = new TransactionRepository();

/** A number a person wrote, never one of our own ids. */
const readable = (id: string) => !!id && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id);

/**
 * Each movement's source, as words and a page to open: a sale's order number, a return's number, a purchase order's
 * number. The ledger showed the raw reference id, which for sales, returns, shelf counts and unpacking is an internal
 * id nobody can read (18 Dec 2026, the whole-app walk). A handful of lookups per page, never one per row.
 */
async function readableRefs(clientId: string, rows: Array<{ referenceType?: string | null; referenceId?: string | null; boutiqueOrderRef?: string | null }>) {
  const ids = (type: string) => [...new Set(rows.filter(r => r.referenceType === type && r.referenceId).map(r => r.referenceId as string))];
  const poNumbers = [...new Set(rows.filter(r => (r.referenceType === 'PO' || r.referenceType === 'PURCHASE_ORDER') && r.referenceId).map(r => r.referenceId as string))];
  const [dispatches, returns, pos] = await Promise.all([
    ids('DISPATCH').length ? prisma.dispatch.findMany({ where: { clientId, id: { in: ids('DISPATCH') } }, select: { id: true, salesOrder: { select: { id: true, orderNumber: true } } } }) : [],
    ids('SALES_RETURN').length ? prisma.salesReturn.findMany({ where: { clientId, id: { in: ids('SALES_RETURN') } }, select: { id: true, returnNumber: true } }) : [],
    poNumbers.length ? prisma.purchaseOrder.findMany({ where: { clientId, OR: [{ poNumber: { in: poNumbers } }, { id: { in: poNumbers } }] }, select: { id: true, poNumber: true } }) : []
  ]);
  const byDispatch = new Map(dispatches.map(d => [d.id, d.salesOrder]));
  const byReturn = new Map(returns.map(r => [r.id, r]));
  const byPo = new Map<string, { id: string; poNumber: string }>();
  for (const p of pos) { byPo.set(p.poNumber, p); byPo.set(p.id, p); }
  return rows.map((r) => {
    const id = r.referenceId || '';
    switch (r.referenceType) {
      case 'DISPATCH': { const o = byDispatch.get(id); return o ? { kind: 'Order', label: o.orderNumber, link: `/orders/${o.id}` } : { kind: 'Order', label: null, link: null }; }
      case 'SALES_RETURN': { const x = byReturn.get(id); return { kind: 'Return', label: x?.returnNumber ?? null, link: x ? `/returns/${x.id}` : null }; }
      // Stock received by hand carries the kind with no number: it did not come from a purchase order, so say nothing.
      case 'PO': case 'PURCHASE_ORDER': { if (!id) return null; const p = byPo.get(id); return { kind: 'Purchase order', label: p?.poNumber ?? (id || null), link: p ? `/inventory/purchase-orders/${p.id}` : null }; }
      case 'IMPORT': return { kind: 'Import', label: id || null, link: null };
      case 'TRANSFER': return { kind: 'Moved between stores', label: null, link: '/inventory/transfers' };
      case 'SHELF_COUNT': return { kind: 'Shelf count', label: null, link: null };
      case 'UNPACK': return { kind: 'Unpacked', label: null, link: null };
      case 'BOUTIQUE': return { kind: 'Boutique', label: r.boutiqueOrderRef || null, link: null };
      case 'VARIANT_CREATION': return { kind: 'Opening stock', label: null, link: null };
      case 'REVALUATION': return { kind: 'Cost changed', label: null, link: null };
      case 'CONSIGNMENT': return { kind: 'Goods on credit', label: null, link: null };
      // Written by hand on Receive, Issue or Adjust stock: shown only with a number, or it says nothing useful.
      case 'SUPPLIER_BILL': return id ? { kind: 'Supplier bill', label: id, link: null } : null;
      case 'DELIVERY_NOTE': return id ? { kind: 'Delivery note', label: id, link: null } : null;
      case 'SUPPLIER_RETURN': return readable(id) ? { kind: 'Supplier return', label: id, link: null } : null;
      case 'COUNT_SHEET': return id ? { kind: 'Count sheet', label: id, link: null } : null;
      case 'MANUAL': case 'OTHER': return readable(id) ? { kind: 'Reference', label: id, link: null } : null;
      default: return null;
    }
  });
}

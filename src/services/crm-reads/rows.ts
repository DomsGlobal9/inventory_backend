import { prisma } from '../../lib/prisma';
import { badRequest, notFound } from '../../utils/httpError';

/**
 * CRM reads Inventory only through APIs (22 Dec 2026, owner: "everything through APIs only, no direct reads";
 * D:\villy\crm\PLAN-api-only.md, part A). The rows CRM's copy, feed and sweeps need, read only, in exactly the shapes
 * CRM selected from this database before -- so CRM's mapping code does not change. Field names camelCase, money as
 * strings, times ISO (what res.json makes of Prisma's Decimal and Date).
 *
 *   by ids:   up to 200 ids -> { rows, gone }   gone: ids this shop does not have (another shop's, or deleted)
 *   paged:    after=<ISO>|<id>, by=updatedAt|createdAt|lastAt, limit<=500 -> { rows, next }   ordered by (by, id)
 */

type Spec = {
  model: string;
  by: string[];                       // the times this table can be paged by
  notDeleted?: boolean;               // rows with deletedAt are left out (and reported gone by id)
  args: Record<string, unknown>;      // select / include, as CRM's own read
  after?: (clientId: string, rows: any[]) => Promise<any[]>;
};

const billSelect = {
  id: true, orderNumber: true, externalOrderId: true, customerId: true, channel: true, status: true, total: true, createdAt: true, updatedAt: true, createdById: true,
  sourceSystem: true, handover: true, customerPhone: true,
  location: { select: { name: true } },
  items: { select: { id: true, quantity: true, unitPrice: true, variant: { select: { size: true, colorName: true, product: { select: { title: true, dressType: true, fabric: true, craft: true, soldBy: true } } } } } },
  payments: { where: { kind: 'PAYMENT' }, select: { method: true } }
};

/** Bill and return numbers for the ids points and credit entries point at (CRM looked them up itself before). */
async function withNumbers(clientId: string, rows: any[]) {
  const oids = [...new Set(rows.map(r => r.salesOrderId).filter(Boolean))] as string[];
  const rids = [...new Set(rows.map(r => r.salesReturnId).filter(Boolean))] as string[];
  const [o, r] = await Promise.all([
    oids.length ? prisma.salesOrder.findMany({ where: { clientId, id: { in: oids } }, select: { id: true, orderNumber: true } }) : [],
    rids.length ? prisma.salesReturn.findMany({ where: { clientId, id: { in: rids } }, select: { id: true, returnNumber: true } }) : []
  ]);
  const om = new Map(o.map(x => [x.id, x.orderNumber]));
  const rm = new Map(r.map(x => [x.id, x.returnNumber]));
  return rows.map(x => ({ ...x, orderNumber: x.salesOrderId ? om.get(x.salesOrderId) ?? null : null, returnNumber: x.salesReturnId ? rm.get(x.salesReturnId) ?? null : null }));
}

async function withStoreName(clientId: string, rows: any[]) {
  const ids = [...new Set(rows.map(r => r.locationId).filter(Boolean))] as string[];
  const stores = ids.length ? await prisma.stockLocation.findMany({ where: { clientId, id: { in: ids } }, select: { id: true, name: true } }) : [];
  const nameOf = new Map(stores.map(s => [s.id, s.name]));
  return rows.map(({ locationId, ...r }) => ({ ...r, location: locationId && nameOf.has(locationId) ? { name: nameOf.get(locationId) } : null }));
}

export const TABLES: Record<string, Spec> = {
  customers: {
    model: 'customer', by: ['updatedAt'], notDeleted: true,
    args: { include: { addresses: { where: { deletedAt: null }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] } } }
  },
  sales_orders: { model: 'salesOrder', by: ['updatedAt'], notDeleted: true, args: { select: billSelect } },
  sales_returns: {
    model: 'salesReturn', by: ['updatedAt'],
    args: { select: {
      id: true, returnNumber: true, status: true, reason: true, refundTotal: true, refundMethod: true, createdAt: true, updatedAt: true,
      salesOrder: { select: { id: true, orderNumber: true, customerId: true } },
      items: { select: { quantity: true, salesOrderItemId: true, dispatchItem: { select: { salesOrderItemId: true, salesOrderItem: { select: { variant: { select: { size: true, colorName: true, product: { select: { title: true, soldBy: true } } } } } } } } } }
    } }
  },
  loyalty_entries: { model: 'loyaltyEntry', by: ['createdAt'], args: {}, after: withNumbers },
  store_credit_entries: { model: 'storeCreditEntry', by: ['createdAt'], args: {}, after: withNumbers },
  // Inventory's model has no link to the store (CRM's old copy of the schema did): its name is looked up and given in
  // the same shape, location: { name }.
  store_checkins: {
    model: 'storeCheckin', by: ['createdAt'],
    args: { select: { id: true, customerId: true, phone: true, takenByName: true, createdAt: true, doneAt: true, closedAs: true, locationId: true } },
    after: withStoreName
  },
  campaign_recipients: {
    model: 'campaignRecipient', by: ['createdAt'],
    args: { select: { id: true, customerId: true, state: true, skipReason: true, handedAt: true, createdAt: true, campaign: { select: { name: true } } } }
  },
  shop_interests: {
    model: 'shopInterest', by: ['createdAt'],
    args: { select: { id: true, phone: true, handledAt: true, createdAt: true, variant: { select: { size: true, colorName: true, product: { select: { title: true } } } } } }
  },
  shop_product_views: {
    model: 'shopProductView', by: ['lastAt'],
    args: { select: { id: true, phone: true, views: true, tryOns: true, lastAt: true, product: { select: { title: true } } } }
  },
  shop_reviews: { model: 'shopReview', by: ['updatedAt'], args: { include: { product: { select: { title: true } } } } },
  shop_order_feedback: { model: 'shopOrderFeedback', by: ['updatedAt'], args: {} }
};

const specOf = (table: string) => {
  const spec = TABLES[table];
  if (!spec) throw notFound('No such table here.');
  return spec;
};
const delegate = (spec: Spec) => (prisma as any)[spec.model];

/** Up to 200 rows by id. Ids this shop does not have, or has deleted, come back in `gone`. */
export async function byIds(clientId: string, table: string, rawIds: unknown) {
  const spec = specOf(table);
  const ids = [...new Set(String(rawIds ?? '').split(',').map(s => s.trim()).filter(Boolean))];
  if (!ids.length) throw badRequest('Give the ids to read, separated by commas.');
  if (ids.length > 200) throw badRequest('At most 200 ids at a time.');
  let rows: any[] = await delegate(spec).findMany({ where: { clientId, id: { in: ids }, ...(spec.notDeleted ? { deletedAt: null } : {}) }, ...spec.args });
  if (spec.after) rows = await spec.after(clientId, rows);
  const have = new Set(rows.map(r => r.id));
  const gone = ids.filter(id => !have.has(id));
  // Customers: when each one gone by deletedAt (erased, or joined away) was deleted -- CRM keys its "removed" event on
  // it, so joined away, brought back by Undo and deleted again is a new event. This shop's only; hard-deleted ones and
  // another shop's ids are just gone (23 Dec 2026, CRM's ask).
  if (table === 'customers' && gone.length) {
    const soft = await prisma.customer.findMany({ where: { clientId, id: { in: gone }, deletedAt: { not: null } }, select: { id: true, deletedAt: true } });
    return { rows, gone, deleted: Object.fromEntries(soft.map(c => [c.id, c.deletedAt!.toISOString()])) };
  }
  return { rows, gone };
}

/** The rows after a cursor ("<ISO time>|<id>"), in (by, id) order; `next` is the cursor for the next page, or null. */
export async function page(clientId: string, table: string, query: { after?: unknown; by?: unknown; limit?: unknown }) {
  const spec = specOf(table);
  const by = String(query.by ?? spec.by[0]);
  if (!spec.by.includes(by)) throw badRequest(`${table} is read in order of ${spec.by.join(' or ')}.`);
  const n = query.limit === undefined || query.limit === '' ? 500 : Number(query.limit);
  if (!Number.isInteger(n) || n < 1) throw badRequest('limit is a whole number from 1 to 500.');
  const limit = Math.min(n, 500);
  let cursor: { at: Date; id: string } | null = null;
  if (query.after !== undefined && String(query.after) !== '') {
    const raw = String(query.after);
    const cut = raw.lastIndexOf('|');
    const at = new Date(cut >= 0 ? raw.slice(0, cut) : raw);
    if (Number.isNaN(at.getTime())) throw badRequest('after is "<ISO time>|<id>", as the last page\'s next.');
    cursor = { at, id: cut >= 0 ? raw.slice(cut + 1) : '' };
  }
  const where: any = { clientId, ...(spec.notDeleted ? { deletedAt: null } : {}) };
  if (cursor) where.OR = [{ [by]: { gt: cursor.at } }, { [by]: cursor.at, id: { gt: cursor.id } }];
  let rows: any[] = await delegate(spec).findMany({ where, orderBy: [{ [by]: 'asc' }, { id: 'asc' }], take: limit, ...spec.args });
  if (spec.after) rows = await spec.after(clientId, rows);
  const last = rows[rows.length - 1];
  return { rows, next: rows.length === limit && last ? `${new Date(last[by]).toISOString()}|${last.id}` : null };
}

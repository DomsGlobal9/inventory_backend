import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { literal } from '../utils/likeText';
import { phoneSearchDigits } from '../lib/phone';
import { grants, holdsEverything } from '../config/permissions';

/**
 * Suggestions as you type, for the search box at the top of every page (7 Dec 2026). The owner: "whenever I am searching
 * for a customer or anything, even entering half a number, it should suggest".
 *
 * One box, everything a shop looks for: customers, bills and orders, suppliers, purchase orders, products. Each kind only
 * for someone whose role may see it -- a salesperson without suppliers never learns a supplier's name from here.
 *
 * THE SAME RULE IN EVERY MODULE (sent to CRM and POS the same day):
 *  - from 2 letters, or 4 digits for a number; at most 8 suggestions;
 *  - a number is compared by its digits only, anywhere in the phone (spaces, dashes, +91 and a leading 0 ignored), and
 *    only when what was typed IS a number: "Old Customer 221504" is a name, never a phone to match strangers against;
 *  - words are "contains", ignoring case, and % and _ are themselves (literal()), never wildcards.
 * The scanner's own search (GET /search, the exact code first) is unchanged.
 */

const MOST = 8;
const PER_KIND = 4;

type Actor = { clientId: string; permissions?: string[]; roles?: string[] };
const may = (a: Actor, key: string) => holdsEverything(a.permissions, a.roles) || grants(a.permissions ?? [], key);

export type Suggestion = { type: 'customer' | 'order' | 'supplier' | 'purchase_order' | 'product'; id: string; label: string; detail: string | null; url: string };

const money = (n: unknown) => {
  const v = Number(n);
  return Number.isFinite(v) ? `₹${v.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : null;
};
const day = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
/** "+919876543210" as a person reads it: "+91 98765 43210". Anything else as stored. */
const showPhone = (p: string | null | undefined) => {
  const m = /^\+91(\d{5})(\d{5})$/.exec(p ?? '');
  return m ? `+91 ${m[1]} ${m[2]}` : (p ?? null);
};
const words = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ') || null;
const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s_])\w/g, c => c.toUpperCase()).replace(/_/g, ' ');

export async function suggest(actor: Actor, raw: unknown): Promise<{ q: string; groups: { type: Suggestion['type']; items: Suggestion[] }[]; total: number }> {
  const q = typeof raw === 'string' ? raw.trim().slice(0, 80) : '';
  const digits = phoneSearchDigits(q);
  // Too short to mean anything yet: 2 letters, or 4 digits when it is a number.
  const isNumber = /^[+\d\s\-.()]+$/.test(q);
  if (isNumber ? !digits && q.replace(/\D/g, '').length < 4 : q.length < 2) return { q, groups: [], total: 0 };
  const lit = literal(q);
  const { clientId } = actor;
  const asked: Promise<{ type: Suggestion['type']; items: Suggestion[] }>[] = [];

  if (may(actor, 'customer:view')) {
    asked.push(prisma.customer.findMany({
      where: {
        clientId, deletedAt: null,
        OR: [
          { name: { contains: lit, mode: 'insensitive' } },
          { customerCode: { contains: lit, mode: 'insensitive' } },
          { email: { contains: lit, mode: 'insensitive' } },
          ...(digits ? [{ phone: { contains: digits } }] : [])
        ]
      },
      orderBy: [{ updatedAt: 'desc' }],
      take: PER_KIND,
      select: { id: true, name: true, phone: true, customerCode: true, _count: { select: { salesOrders: true } } }
    }).then(rows => ({
      type: 'customer' as const,
      items: rows.map(c => ({
        type: 'customer' as const, id: c.id, label: c.name,
        detail: words(showPhone(c.phone), c._count.salesOrders ? `${c._count.salesOrders} ${c._count.salesOrders === 1 ? 'bill' : 'bills'}` : 'No bills yet', c.customerCode),
        url: `/customers/${c.id}`
      }))
    })));
  }

  if (may(actor, 'sales_order:view')) {
    asked.push(prisma.salesOrder.findMany({
      where: {
        clientId, deletedAt: null,
        OR: [
          { orderNumber: { contains: lit, mode: 'insensitive' } },
          { externalOrderId: { contains: lit, mode: 'insensitive' } },
          { customerName: { contains: lit, mode: 'insensitive' } },
          { customer: { name: { contains: lit, mode: 'insensitive' } } },
          ...(digits ? [{ customerPhone: { contains: digits } }, { customer: { phone: { contains: digits } } }] : [])
        ]
      },
      orderBy: { createdAt: 'desc' },
      take: PER_KIND,
      select: { id: true, orderNumber: true, externalOrderId: true, sourceSystem: true, total: true, status: true, createdAt: true, customerName: true, customer: { select: { name: true } } }
    }).then(rows => ({
      type: 'order' as const,
      items: rows.map(o => ({
        type: 'order' as const, id: o.id,
        label: words(o.orderNumber, money(o.total))!,
        // Who, when and how it stands first; the till's or website's own long number last (it may be cut off).
        // The other system's number only where people know it by that (the till's INV/…, Shopify's #1001); an online shop
        // order's id is an internal key ("mxsyks93-9vh7…", 20 Dec 2026), so it is left out.
        detail: words(o.customer?.name ?? o.customerName, day(o.createdAt), titleCase(String(o.status)), o.sourceSystem === 'SCALEEZY_SHOP' ? null : o.externalOrderId),
        url: `/orders/${o.id}`
      }))
    })));
  }

  if (may(actor, 'supplier:view')) {
    // A supplier's phone is kept as it was typed ("98765 43210", "+91-98765..."): compared by its digits here.
    const byPhone = digits
      ? (await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM suppliers WHERE client_id = ${clientId} AND regexp_replace(coalesce(phone, ''), '\\D', '', 'g') LIKE ${'%' + digits + '%'} LIMIT ${PER_KIND}`).map(r => r.id)
      : [];
    asked.push(prisma.supplier.findMany({
      where: {
        clientId,
        OR: [
          { name: { contains: lit, mode: 'insensitive' } },
          { supplierCode: { contains: lit, mode: 'insensitive' } },
          { contactPerson: { contains: lit, mode: 'insensitive' } },
          { email: { contains: lit, mode: 'insensitive' } },
          ...(byPhone.length ? [{ id: { in: byPhone } }] : [])
        ]
      },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      take: PER_KIND,
      select: { id: true, name: true, phone: true, supplierCode: true, contactPerson: true, isActive: true }
    }).then(rows => ({
      type: 'supplier' as const,
      items: rows.map(s => ({
        type: 'supplier' as const, id: s.id, label: s.name,
        detail: words(s.phone, s.contactPerson, s.supplierCode, !s.isActive && 'Switched off'),
        url: `/inventory/suppliers/${s.id}`
      }))
    })));
  }

  if (may(actor, 'purchase_order:view')) {
    asked.push(prisma.purchaseOrder.findMany({
      where: {
        clientId,
        OR: [
          { poNumber: { contains: lit, mode: 'insensitive' } },
          { supplier: { name: { contains: lit, mode: 'insensitive' } } }
        ]
      },
      orderBy: { createdAt: 'desc' },
      take: PER_KIND,
      select: { id: true, poNumber: true, status: true, totalAmount: true, createdAt: true, supplier: { select: { name: true } } }
    }).then(rows => ({
      type: 'purchase_order' as const,
      items: rows.map(p => ({
        type: 'purchase_order' as const, id: p.id, label: words(p.poNumber, money(p.totalAmount))!,
        detail: words(p.supplier?.name, day(p.createdAt), titleCase(String(p.status))),
        url: `/inventory/purchase-orders/${p.id}`
      }))
    })));
  }

  // Products: not for a phone number (a piece has none); by name, code, SKU or barcode otherwise.
  if (may(actor, 'product:view') && !digits) {
    asked.push(prisma.product.findMany({
      where: {
        clientId, trashedAt: null, status: { not: 'TRASHED' as any },
        OR: [
          { title: { contains: lit, mode: 'insensitive' } },
          { productCode: { contains: lit, mode: 'insensitive' } },
          { variants: { some: { OR: [{ sku: { contains: lit, mode: 'insensitive' } }, { barcode: { equals: q } }, { variantCode: { contains: lit, mode: 'insensitive' } }] } } }
        ]
      } as Prisma.ProductWhereInput,
      orderBy: { updatedAt: 'desc' },
      take: PER_KIND,
      select: { id: true, title: true, productCode: true, status: true, _count: { select: { variants: true } } }
    }).then(rows => ({
      type: 'product' as const,
      items: rows.map(p => ({
        type: 'product' as const, id: p.id, label: p.title,
        detail: words(p.productCode, p._count.variants > 1 ? `${p._count.variants} colours and sizes` : null, p.status !== 'ACTIVE' && titleCase(String(p.status))),
        url: `/products/${p.id}`
      }))
    })));
  }

  const found = (await Promise.all(asked)).filter(g => g.items.length);
  // A number reads as a person first; words as a product first (what this box was for), then people.
  const order: Suggestion['type'][] = digits
    ? ['customer', 'order', 'supplier', 'purchase_order', 'product']
    : ['product', 'customer', 'order', 'supplier', 'purchase_order'];
  found.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
  // At most 8 in all, shared fairly: each kind keeps its first, then the rest fill in order.
  let left = MOST;
  const kept = found.map(g => ({ type: g.type, items: [] as Suggestion[] }));
  for (let round = 0; left > 0 && round < PER_KIND; round++) {
    found.forEach((g, i) => { if (left > 0 && g.items[round]) { kept[i].items.push(g.items[round]); left--; } });
  }
  const groups = kept.filter(g => g.items.length);
  return { q, groups, total: groups.reduce((t, g) => t + g.items.length, 0) };
}

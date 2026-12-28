import { prisma } from '../../lib/prisma';
import { badRequest } from '../../utils/httpError';

/**
 * CRM reads Inventory only through APIs (22 Dec 2026, D:\villy\crm\PLAN-api-only.md parts B and C).
 *
 *   team()     everyone Inventory has for the shop, active or not, and who is an owner (active, SUPER_ADMIN or '*')
 *   pieces()   the Shop floor: what is in stock in one store, or given pieces anywhere, with price, photos, new-in, hearted
 *   hearts()   how many pieces a phone liked lately, and which
 * The same rules CRM's own SQL used, so CRM's answers do not change: price is the variant's selling price, else the
 * product's base price, per metre (x100) or per kilogram (x1000) for measured goods; "new in" is on a purchase receipt
 * in the last 21 days (CRM's own rule since 11 Nov 2026); "liked" is liked_at set, within the days asked; a phone is matched on its digits.
 */

const NEW_IN_DAYS = 21;
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
/** The phone key CRM keeps: the last 10 digits. */
const phoneKey = (v: unknown) => { const d = digits(v); return d.length >= 10 ? d.slice(-10) : ''; };
const daysOf = (v: unknown, fallback = 90) => {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw badRequest('days is a whole number of days, 1 or more.');
  return Math.min(n, 365);
};
const idList = (v: unknown, max = 200) => {
  const ids = [...new Set(String(v ?? '').split(',').map(s => s.trim()).filter(Boolean))];
  if (ids.length > max) throw badRequest(`At most ${max} ids at a time.`);
  return ids;
};

export async function team(clientId: string) {
  const users = await prisma.$queryRaw<{ id: string; name: string | null; status: string }[]>`
    SELECT id, name, status::text AS status FROM users WHERE client_id = ${clientId}`;
  const owners = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT u.id FROM users u
      JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
      LEFT JOIN role_permissions rp ON rp.role_id = r.id LEFT JOIN permissions p ON p.id = rp.permission_id
     WHERE u.client_id = ${clientId} AND u.status = 'ACTIVE' AND (r.name = 'SUPER_ADMIN' OR p.key = '*')`;
  const own = new Set(owners.map(o => o.id));
  return { people: users.map(u => ({ id: u.id, name: (u.name ?? '').trim(), active: u.status === 'ACTIVE', owner: own.has(u.id) })) };
}

type Row = { variant_id: string; product_id: string; title: string; kind: string | null; fabric: string | null; size: string | null; colour: string | null; price: unknown; sku: string | null; here: number; product_code: string | null; sold_by: string | null; status: string };

/** Photos, new-in and hearts for the rows, in the shape CRM reads. */
async function dress(clientId: string, rows: Row[], phone: string, days: number) {
  const productIds = [...new Set(rows.map(r => r.product_id))];
  const [hearts, fresh, photos] = await Promise.all([
    phone && productIds.length ? prisma.$queryRaw<{ product_id: string }[]>`
      SELECT DISTINCT product_id FROM shop_product_views WHERE client_id = ${clientId} AND liked_at IS NOT NULL
         AND liked_at > now() - (${days} * interval '1 day')
         AND product_id = ANY(${productIds}) AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ${phone}` : Promise.resolve([]),
    productIds.length ? prisma.$queryRaw<{ variant_id: string }[]>`
      SELECT DISTINCT i.variant_id FROM purchase_receipt_items i JOIN purchase_receipts r ON r.id = i.receipt_id
       WHERE r.client_id = ${clientId} AND r.received_at > now() - (${NEW_IN_DAYS} * interval '1 day') AND i.quantity > 0` : Promise.resolve([]),
    productIds.length ? prisma.$queryRaw<{ product_id: string; variant_id: string | null; url: string; is_primary: boolean; order_index: number }[]>`
      SELECT product_id, variant_id, url, COALESCE(is_primary, false) AS is_primary, COALESCE(order_index, 0) AS order_index
        FROM inventory_product_images WHERE product_id = ANY(${productIds}) AND image_type IN ('COVER', 'GALLERY')
       ORDER BY COALESCE(is_primary, false) DESC, COALESCE(order_index, 0)` : Promise.resolve([])
  ]);
  const hearted = new Set(hearts.map(h => h.product_id));
  const newIn = new Set(fresh.map(f => f.variant_id));
  const photosOf = new Map<string, { variantId: string | null; url: string; primary: boolean; order: number }[]>();
  for (const p of photos) {
    const list = photosOf.get(p.product_id) ?? [];
    list.push({ variantId: p.variant_id, url: p.url, primary: p.is_primary, order: Number(p.order_index) });
    photosOf.set(p.product_id, list);
  }
  return rows.map(r => ({
    variantId: r.variant_id, productId: r.product_id, title: r.title, kind: r.kind, fabric: r.fabric, size: r.size, colour: r.colour,
    price: r.price == null ? null : String(r.price), sku: r.sku, here: Number(r.here), productCode: r.product_code, soldBy: r.sold_by,
    newIn: newIn.has(r.variant_id), hearted: phone ? hearted.has(r.product_id) : false, photos: photosOf.get(r.product_id) ?? [],
    // Whether Try-On can show it on the customer (services/fitting-room asks again when the link is made).
    canTryOn: r.status === 'ACTIVE' && (photosOf.get(r.product_id) ?? []).some(p => /^https:\/\//i.test(p.url))
  }));
}

/** In stock in this store: free quantity above 0, not binned, not a service. */
export async function storePieces(clientId: string, locationId: string, query: { customerPhone?: unknown; days?: unknown }) {
  const store = await prisma.stockLocation.findFirst({ where: { id: locationId, clientId }, select: { id: true } });
  if (!store) throw badRequest('That store is not in this shop.');
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT v.id AS variant_id, v.product_id, p.title, p.dress_type AS kind, p.fabric, v.size, v.color_name AS colour,
           COALESCE(v.selling_price, p.base_price) * CASE p.sold_by WHEN 'METRE' THEN 100 WHEN 'KILOGRAM' THEN 1000 ELSE 1 END AS price,
           v.sku, (s.quantity - COALESCE(s.reserved_qty, 0))::int AS here, p.product_code, p.sold_by, p.status::text AS status
      FROM inventory_stocks s
      JOIN inventory_product_variants v ON v.id = s.variant_id
      JOIN inventory_products p ON p.id = v.product_id
     WHERE p.client_id = ${clientId} AND s.location_id = ${locationId} AND s.quantity - COALESCE(s.reserved_qty, 0) > 0
       AND p.trashed_at IS NULL AND COALESCE(p.is_service, false) = false`;
  return { pieces: await dress(clientId, rows, phoneKey(query.customerPhone), daysOf(query.days)) };
}

/** Given pieces, in any store (the ones already picked on a visit). `here` is what is free across the shop's stores. */
export async function piecesById(clientId: string, query: { variantIds?: unknown; productIds?: unknown; customerPhone?: unknown; days?: unknown }) {
  const vids = idList(query.variantIds), pids = idList(query.productIds);
  if (!vids.length && !pids.length) throw badRequest('Give variantIds or productIds, separated by commas.');
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT v.id AS variant_id, v.product_id, p.title, p.dress_type AS kind, p.fabric, v.size, v.color_name AS colour,
           COALESCE(v.selling_price, p.base_price) * CASE p.sold_by WHEN 'METRE' THEN 100 WHEN 'KILOGRAM' THEN 1000 ELSE 1 END AS price,
           v.sku, COALESCE((SELECT SUM(GREATEST(s.quantity - COALESCE(s.reserved_qty, 0), 0)) FROM inventory_stocks s WHERE s.variant_id = v.id), 0)::int AS here,
           p.product_code, p.sold_by, p.status::text AS status
      FROM inventory_product_variants v JOIN inventory_products p ON p.id = v.product_id
     WHERE p.client_id = ${clientId} AND (v.id = ANY(${vids}) OR v.product_id = ANY(${pids}))`;
  return { pieces: await dress(clientId, rows, phoneKey(query.customerPhone), daysOf(query.days)) };
}

/** How many pieces this phone liked in the last `days` (90 unless asked), and which. */
export async function hearts(clientId: string, query: { phone?: unknown; days?: unknown }) {
  const phone = phoneKey(query.phone);
  if (!phone) throw badRequest('Give the customer\'s phone number (10 digits or more).');
  const days = daysOf(query.days);
  const rows = await prisma.$queryRaw<{ product_id: string }[]>`
    SELECT DISTINCT product_id FROM shop_product_views
     WHERE client_id = ${clientId} AND liked_at IS NOT NULL AND liked_at > now() - (${days} * interval '1 day')
       AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ${phone}`;
  return { count: rows.length, productIds: rows.map(r => r.product_id) };
}

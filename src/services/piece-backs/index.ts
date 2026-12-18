import { prisma } from '../../lib/prisma';
import { normalisePhone } from '../../lib/phone';

/**
 * BACK IN STOCK (owner, approved in the CRM chat, 18 Dec 2026).
 *
 * Someone hearted a piece (in the shop or online) or asked to be told about it, and it ran out. When it is back, CRM
 * puts "Back in stock · saved 12 days ago" on To do today and the staff send the WhatsApp from their own phone --
 * nothing is sent from here. Inventory's part is one row per person per return in piece_backs, which CRM reads from
 * the feed (piece_backs_capture, CRM only).
 *
 * A piece is a COLOUR of a product (every size), or the whole product for a heart with no colour ('*'). "In stock" is
 * FREE stock in all the shop's stores: what a customer can actually buy (pieces held for an order or a supplier's due
 * date do not count; a hold let go does). Every few minutes each watched piece is compared with what was seen last:
 *   0 -> more   back: a row for each person who wanted it in the last 180 days and has not bought it since
 *   more -> 0   sold out: its open rows close (sold_out)
 *   changed     the open rows' `left` follows
 * and an open row whose person bought the piece after it came back closes (bought). The first look at a piece only
 * remembers its stock: a deploy never fills To do today with returns that happened long ago.
 */

const WINDOW_DAYS = 180;
const WHOLE = '*';
const key10 = (p: string | null | undefined) => String(p ?? '').replace(/\D/g, '').slice(-10);
const e164 = (p: string) => { const n = normalisePhone(p); return n.ok ? n.value : (p.startsWith('+') ? p : `+${p.replace(/\D/g, '')}`); };

type Wanted = { phone: string; how: 'saved_shop' | 'saved_online' | 'asked'; at: Date; interestId: string | null; size: string | null; tryOns: number };

/** Free stock now, per watched product: per colour and for the whole product, with the store holding most. */
async function freeNow(clientId: string, productIds: string[]) {
  if (!productIds.length) return new Map<string, { free: number; store: string | null }>();
  const rows = await prisma.$queryRaw<{ product_id: string; colour: string; location: string | null; free: number }[]>`
    SELECT v.product_id, COALESCE(v.color_name, '') AS colour, l.name AS location,
           SUM(GREATEST(s.quantity - s.reserved_qty, 0))::int AS free
      FROM inventory_stocks s
      JOIN inventory_product_variants v ON v.id = s.variant_id
      LEFT JOIN inventory_locations l ON l.id = s.location_id
     WHERE s.client_id = ${clientId} AND v.product_id = ANY(${productIds}::text[])
     GROUP BY v.product_id, COALESCE(v.color_name, ''), l.name`;
  const out = new Map<string, { free: number; store: string | null; best: number }>();
  const add = (k: string, free: number, store: string | null) => {
    const cur = out.get(k) ?? { free: 0, store: null, best: -1 };
    cur.free += free;
    if (free > cur.best) { cur.best = free; cur.store = free > 0 ? store : cur.store; }
    out.set(k, cur);
  };
  for (const r of rows) { add(`${r.product_id}|${r.colour}`, Number(r.free), r.location); add(`${r.product_id}|${WHOLE}`, Number(r.free), r.location); }
  // A watched product with no stock rows at all is at 0.
  for (const id of productIds) if (!out.has(`${id}|${WHOLE}`)) out.set(`${id}|${WHOLE}`, { free: 0, store: null, best: -1 });
  return new Map([...out].map(([k, v]) => [k, { free: v.free, store: v.store }]));
}

/** Did this person buy this piece (product, and colour unless '*') at or after `since`? */
async function bought(clientId: string, phone: string, customerId: string | null, productId: string, colour: string, since: Date) {
  const p10 = key10(phone);
  const rows = await prisma.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n
      FROM sales_orders o
      JOIN sales_order_items i ON i.sales_order_id = o.id
      JOIN inventory_product_variants v ON v.id = i.variant_id
      LEFT JOIN customers c ON c.id = o.customer_id
     WHERE o.client_id = ${clientId} AND o.deleted_at IS NULL AND o.status::text NOT IN ('DRAFT', 'CANCELLED')
       AND o.created_at >= ${since} AND v.product_id = ${productId}
       AND (${colour} = '*' OR COALESCE(v.color_name, '') = ${colour})
       AND ( (${customerId}::text IS NOT NULL AND o.customer_id = ${customerId})
             OR RIGHT(regexp_replace(COALESCE(o.customer_phone, ''), '\\D', '', 'g'), 10) = ${p10}
             OR RIGHT(regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g'), 10) = ${p10} )`;
  return Number(rows[0]?.n ?? 0) > 0;
}

/** Who wants each piece: hearts and asks in the last 180 days, one entry per person (the earliest). */
async function watchers(clientId: string, since: Date) {
  const [hearts, asks] = await Promise.all([
    prisma.shopProductView.findMany({
      where: { clientId, likedAt: { gte: since } },
      select: { phone: true, productId: true, variantId: true, likedAt: true, likedFrom: true, tryOns: true }
    }),
    prisma.shopInterest.findMany({
      where: { clientId, createdAt: { gte: since } },
      select: { id: true, phone: true, productId: true, variantId: true, createdAt: true }
    })
  ]);
  const variantIds = [...new Set([...hearts.map(h => h.variantId), ...asks.map(a => a.variantId)].filter((v): v is string => !!v))];
  const variants = new Map((variantIds.length ? await prisma.productVariant.findMany({ where: { id: { in: variantIds } }, select: { id: true, colorName: true, size: true } }) : []).map(v => [v.id, v]));
  const sizesOf = new Map<string, number>();
  for (const pid of new Set(asks.map(a => a.productId))) {
    const sizes = await prisma.productVariant.findMany({ where: { productId: pid }, select: { size: true }, distinct: ['size'] });
    sizesOf.set(pid, sizes.length);
  }
  // product|colour -> phone10 -> wanted
  const byPiece = new Map<string, Map<string, Wanted>>();
  const put = (productId: string, colour: string, w: Wanted) => {
    const k = `${productId}|${colour}`, p = key10(w.phone);
    if (!p) return;
    const m = byPiece.get(k) ?? new Map<string, Wanted>();
    const had = m.get(p);
    if (!had || w.at < had.at) m.set(p, { ...w, tryOns: Math.max(w.tryOns, had?.tryOns ?? 0), interestId: w.interestId ?? had?.interestId ?? null, size: w.size ?? had?.size ?? null });
    else { had.tryOns = Math.max(had.tryOns, w.tryOns); had.interestId = had.interestId ?? w.interestId; had.size = had.size ?? w.size; }
    byPiece.set(k, m);
  };
  for (const h of hearts) {
    const v = h.variantId ? variants.get(h.variantId) : null;
    put(h.productId, v ? (v.colorName ?? '') : WHOLE, { phone: h.phone, how: h.likedFrom === 'SHOP' ? 'saved_shop' : 'saved_online', at: h.likedAt!, interestId: null, size: null, tryOns: h.tryOns ?? 0 });
  }
  for (const a of asks) {
    const v = variants.get(a.variantId);
    put(a.productId, v?.colorName ?? '', { phone: a.phone, how: 'asked', at: a.createdAt, interestId: a.id, size: (sizesOf.get(a.productId) ?? 1) > 1 ? (v?.size ?? null) : null, tryOns: 0 });
  }
  return byPiece;
}

/** The customer this number belongs to in this shop, if any. */
async function customerFor(clientId: string, phone: string) {
  const p10 = key10(phone);
  if (!p10) return null;
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM customers WHERE client_id = ${clientId} AND deleted_at IS NULL
       AND RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = ${p10}
     ORDER BY created_at ASC LIMIT 1`;
  return rows[0]?.id ?? null;
}

/** The piece as CRM shows it: title, price, a photo of that colour. */
async function pieceFacts(productId: string, colour: string) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: {
      productCode: true, title: true, basePrice: true,
      variants: { where: colour === WHOLE ? {} : { colorName: colour || null }, select: { id: true, sellingPrice: true }, take: 50 },
      images: { where: { imageType: { in: ['COVER', 'GALLERY'] } }, select: { url: true, variantId: true, isPrimary: true }, orderBy: [{ isPrimary: 'desc' }, { orderIndex: 'asc' }], take: 24 }
    }
  });
  if (!product) return null;
  const ids = new Set(product.variants.map(v => v.id));
  const price = product.variants.find(v => v.sellingPrice != null)?.sellingPrice ?? product.basePrice;
  const photo = (colour === WHOLE ? null : product.images.find(i => i.variantId && ids.has(i.variantId))) ?? product.images[0] ?? null;
  return { productCode: product.productCode, title: product.title, pricePaise: price != null ? Math.round(Number(price) * 100) : null, photoUrl: photo?.url ?? null };
}

export type ScanResult = { clientId: string; watched: number; back: number; made: number; soldOut: number; bought: number; leftChanged: number };

/** One shop. Safe to run twice: a return or a sell-out is seen once, rows are never doubled. */
export async function scanShop(clientId: string, now = new Date()): Promise<ScanResult> {
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);
  const want = await watchers(clientId, since);
  const openRows = await prisma.pieceBack.findMany({ where: { clientId, closedAt: null } });
  const productIds = [...new Set([...[...want.keys()].map(k => k.split('|')[0]), ...openRows.map(r => r.productId)])];
  const result: ScanResult = { clientId, watched: want.size, back: 0, made: 0, soldOut: 0, bought: 0, leftChanged: 0 };
  if (!productIds.length) return result;

  const free = await freeNow(clientId, productIds);
  const seen = new Map((await prisma.pieceStockSeen.findMany({ where: { clientId, productId: { in: productIds } } })).map(s => [`${s.productId}|${s.colour}`, s.free]));
  // Colours before whole products, so someone who wanted both gets the colour's line, not two.
  const pieces = [...new Set([...want.keys(), ...openRows.map(r => `${r.productId}|${r.colour ?? WHOLE}`)])].sort((a, b) => Number(a.endsWith('|*')) - Number(b.endsWith('|*')));

  for (const piece of pieces) {
    const [productId, colour] = piece.split('|');
    const nowFree = free.get(piece)?.free ?? 0;
    const before = seen.get(piece);
    // Written only when it changed: this runs every five minutes for every watched piece.
    if (before !== nowFree) await prisma.pieceStockSeen.upsert({
      where: { clientId_productId_colour: { clientId, productId, colour } },
      create: { clientId, productId, colour, free: nowFree },
      update: { free: nowFree }
    });
    const open = openRows.filter(r => r.productId === productId && (r.colour ?? WHOLE) === colour);

    if (before !== undefined && before > 0 && nowFree === 0 && open.length) {
      result.soldOut += (await prisma.pieceBack.updateMany({ where: { id: { in: open.map(r => r.id) }, closedAt: null }, data: { closedAt: now, closedWhy: 'sold_out', leftQty: 0 } })).count;
      continue;
    }
    if (nowFree > 0) {
      for (const r of open) if (r.leftQty !== nowFree) { await prisma.pieceBack.update({ where: { id: r.id }, data: { leftQty: nowFree, storeName: free.get(piece)?.store ?? r.storeName } }); result.leftChanged++; }
    }
    if (before === 0 && nowFree > 0) {
      result.back++;
      const people = want.get(piece);
      if (!people?.size) continue;
      const facts = await pieceFacts(productId, colour);
      if (!facts) continue;
      for (const w of people.values()) {
        // Wanted the whole product, and has a row for one of its colours from this same return: one is enough.
        if (colour === WHOLE && await prisma.pieceBack.findFirst({ where: { clientId, productId, closedAt: null, backAt: { gte: new Date(now.getTime() - 60_000) }, phone: e164(w.phone) }, select: { id: true } })) continue;
        if (open.some(r => key10(r.phone) === key10(w.phone))) continue;
        const customerId = await customerFor(clientId, w.phone);
        if (await bought(clientId, w.phone, customerId, productId, colour, w.at)) continue;
        await prisma.pieceBack.create({
          data: {
            clientId, phone: e164(w.phone), customerId, productId, productCode: facts.productCode,
            colour: colour === WHOLE ? null : (colour || null), size: w.size, title: facts.title, pricePaise: facts.pricePaise, photoUrl: facts.photoUrl,
            storeName: free.get(piece)?.store ?? null, leftQty: nowFree, wantedHow: w.how, wantedAt: w.at, interestId: w.interestId, tryOns: w.tryOns, backAt: now
          }
        });
        result.made++;
      }
    }
  }

  // Bought since it came back: that person's line closes.
  for (const r of await prisma.pieceBack.findMany({ where: { clientId, closedAt: null } })) {
    if (await bought(clientId, r.phone, r.customerId, r.productId, r.colour ?? WHOLE, r.backAt)) {
      await prisma.pieceBack.update({ where: { id: r.id }, data: { closedAt: now, closedWhy: 'bought' } });
      result.bought++;
    }
  }
  return result;
}

/** Every shop with CRM on and someone watching a piece (or a line open). */
export async function scanAll(now = new Date()) {
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);
  const shops = await prisma.$queryRaw<{ client_id: string }[]>`
    SELECT DISTINCT m.client_id FROM module_subscriptions m
     WHERE m.module = 'crm' AND (
       EXISTS (SELECT 1 FROM shop_product_views v WHERE v.client_id = m.client_id AND v.liked_at >= ${since})
       OR EXISTS (SELECT 1 FROM shop_interests i WHERE i.client_id = m.client_id AND i.created_at >= ${since})
       OR EXISTS (SELECT 1 FROM piece_backs b WHERE b.client_id = m.client_id AND b.closed_at IS NULL))`;
  const out: ScanResult[] = [];
  for (const s of shops) {
    try { out.push(await scanShop(s.client_id, now)); }
    catch (e) { console.error(`[piece-backs] ${s.client_id} failed:`, (e as Error)?.message); }
  }
  return out;
}

/** A customer erased in Inventory: their lines go (CRM hears piece_back.deleted). */
export async function forgetPieceBacksOf(tx: any, clientId: string, phone: string | null, customerId: string | null) {
  const p10 = key10(phone);
  const rows = await tx.pieceBack.findMany({ where: { clientId }, select: { id: true, phone: true, customerId: true } });
  const ids = rows.filter((r: any) => (customerId && r.customerId === customerId) || (p10 && key10(r.phone) === p10)).map((r: any) => r.id);
  if (ids.length) await tx.pieceBack.deleteMany({ where: { id: { in: ids } } });
}

/**
 * Reel links (PLAN-reel-links.md, 16 Nov): the pieces shown in one Instagram reel, behind one link.
 *
 * The shop picks the pieces; a shopper who opens the link sees the shop's logo and only those pieces, in the shop's
 * own online shop, and buys them the usual way.
 *
 *  - The link points at the REEL LINK (its code), never at products. The page reads the pieces fresh every time, so
 *    editing the pieces, a price change, an offer or a piece selling out all show without the link changing.
 *  - The short link (go.scaleezy.com) goes to /_look/<code> on the shop's host, which sends the shopper on to the
 *    shop's CURRENT address. A shop that changes its address (only possible while closed) keeps every old reel working.
 *  - It never expires: a reel stays on Instagram for years. The shop switches a link off, or deletes it.
 *  - This module only READS products, stock and prices. Its own tables are reel_links and reel_link_items.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { links } from '../links';
import { newCode, CODE_SHAPE } from '../links/rules';
import { ELIGIBLE_PRODUCT } from '../storefront-catalogue.service';
import { literal } from '../../utils/likeText';
import { checkKind, kindWhere, kindLabelOf, piecesOfKind, countOfKind, kindOptions, type Kind } from './kinds';

export { kindOptions };

export const MAX_PIECES = 12;
/** An "everything of one kind" link shows at most this many pieces (newest first; the page puts those in stock first). */
export const KIND_MAX = 60;
const TITLE_MAX = 80;
const URL_MAX = 500;
const OWNER_MODULE = 'reel-links';

export class ReelLinkError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}
const fail = (status: number, message: string): never => { throw new ReelLinkError(status, message); };

export type Actor = { id: string; clientId: string };

// ── Addresses ──────────────────────────────────────────────────────────────────────────────

const shopBase = () => env.SHOP_BASE_URL?.replace(/\/+$/, '') ?? null;

/** Where a reel link's short link goes: the shop host's own "find this reel" address. */
const lookTarget = (code: string) => (shopBase() ? `${shopBase()}/_look/${code}` : null);

/** The page itself, on the shop's current address. */
const lookUrl = (slug: string | null, code: string) => (shopBase() && slug ? `${shopBase()}/${slug}/look/${code}` : null);

/** The bio page: every reel link of the shop, newest first. */
const bioUrl = (slug: string | null) => (shopBase() && slug ? `${shopBase()}/${slug}/reels` : null);

async function shopOf(clientId: string) {
  return prisma.onlineShop.findUnique({ where: { clientId }, select: { slug: true, isLive: true, locationIds: true } });
}

// ── Checking what the shop sends ──────────────────────────────────────────────────────────

function checkTitle(raw: unknown): string {
  const t = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!t) fail(400, 'Give the reel link a title. The shopper sees it at the top of the page.');
  if (t.length > TITLE_MAX) fail(400, `Keep the title to ${TITLE_MAX} letters.`);
  return t;
}

function checkReelUrl(raw: unknown): string | null {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return null;
  if (typeof raw !== 'string') return fail(400, 'The reel address should be a web address.');
  const text = raw.trim();
  if (text.length > URL_MAX) fail(400, 'That reel address is too long.');
  let u: URL;
  try { u = new URL(text); } catch { return fail(400, 'That is not a web address. Copy it from Instagram with Share, then Copy link.'); }
  if (u.protocol !== 'https:') fail(400, 'The reel address must start with https://');
  if (u.username || u.password) fail(400, 'The reel address must not contain a user name or password.');
  return u.toString();
}

type PieceIn = { productId: string; colour: string | null };

function readPieces(raw: unknown, { atLeastOne = true } = {}): PieceIn[] {
  if (!Array.isArray(raw)) return fail(400, 'Choose the pieces shown in the reel.');
  const out: PieceIn[] = [];
  for (const r of raw) {
    const productId = typeof r === 'string' ? r : (r && typeof r === 'object' ? (r as any).productId : null);
    const colourRaw = r && typeof r === 'object' ? (r as any).colour : null;
    if (typeof productId !== 'string' || !productId.trim()) fail(400, 'One of the pieces is missing. Remove it and add it again.');
    if (colourRaw != null && typeof colourRaw !== 'string') fail(400, 'The colour of a piece should be one of its colours.');
    if (out.some(p => p.productId === productId)) continue; // the same piece twice is the same piece
    out.push({ productId: productId.trim(), colour: typeof colourRaw === 'string' && colourRaw.trim() ? colourRaw.trim() : null });
  }
  if (atLeastOne && out.length === 0) fail(400, 'Add at least one piece from the reel.');
  if (out.length > MAX_PIECES) fail(400, `A reel link can hold up to ${MAX_PIECES} pieces.`);
  return out;
}

/**
 * Only the shop's own pieces that a shopper could see: active, not in the bin, not a material. The colour must be
 * one the piece really has (kept in the product's own spelling), or none.
 */
async function checkPieces(clientId: string, pieces: PieceIn[]): Promise<PieceIn[]> {
  if (pieces.length === 0) return pieces;
  const found = await prisma.product.findMany({
    where: { clientId, id: { in: pieces.map(p => p.productId) } },
    select: { id: true, title: true, status: true, trashedAt: true, sellInShop: true, sellOnline: true, variants: { select: { colorName: true } } }
  });
  const byId = new Map(found.map(p => [p.id, p]));
  return pieces.map(p => {
    const prod = byId.get(p.productId);
    // Another shop's piece reads exactly like a missing one: nothing about it is told.
    if (!prod) return fail(400, 'One of the pieces is no longer in your products. Remove it and try again.');
    if (prod.trashedAt) fail(400, `"${prod.title}" is in the bin. Restore it first, or leave it out.`);
    if (!prod.sellInShop) fail(400, `"${prod.title}" is a material, not for sale, so it cannot go in a reel link.`);
    if (prod.status !== 'ACTIVE') fail(400, `"${prod.title}" is not published yet. Publish it first, or leave it out.`);
    if (!prod.sellOnline) fail(400, `"${prod.title}" is switched off for selling online. Switch it on first, or leave it out.`);
    if (!p.colour) return p;
    const match = prod.variants.map(v => v.colorName).find(c => c && c.toLowerCase() === p.colour!.toLowerCase());
    if (!match) fail(400, `"${prod.title}" does not come in ${p.colour}. Choose one of its colours.`);
    return { productId: p.productId, colour: match ?? null };
  });
}

// ── The short link ─────────────────────────────────────────────────────────────────────────

/**
 * Makes the go.scaleezy.com link once. Never fatal: a reel link without a short link still works on its full shop
 * address, and the next time the list is opened it tries again.
 */
async function ensureShortLink(link: { id: string; clientId: string; code: string; shortCode: string | null }, by: string | null) {
  if (link.shortCode || !links.available()) return link.shortCode;
  const target = lookTarget(link.code);
  if (!target) return null;
  try {
    const [made] = await links.makeLinks({
      clientId: link.clientId, owner: { module: OWNER_MODULE, ref: link.id },
      links: [{ targetType: 'CAMPAIGN', target }], forever: true, createdById: by
    });
    // Two screens making it at the same moment: the first one written wins, the other link is never shown.
    const n = await prisma.reelLink.updateMany({ where: { id: link.id, shortCode: null }, data: { shortCode: made.code } });
    if (n.count === 1) return made.code;
    return (await prisma.reelLink.findUnique({ where: { id: link.id }, select: { shortCode: true } }))?.shortCode ?? null;
  } catch (e) {
    console.error('[reel-links] short link not made yet:', (e as Error)?.message);
    return null;
  }
}

const shortUrlOf = (code: string | null) => {
  if (!code || !links.available()) return null;
  try { return links.shortUrl(code); } catch { return null; }
};

// ── "Everything of one kind" links (7 Dec 2026) ──────────────────────────────────────────────

const kindOf = (r: { kindType?: string | null; kindValue?: string | null; kindLabel?: string | null }): Kind | null =>
  r.kindType && r.kindValue ? { type: r.kindType, value: r.kindValue, label: r.kindLabel || r.kindValue } : null;

/** What the screens show about a kind link: the list's name and the value ("Occasion", "Wedding"). */
const kindView = (k: Kind | null) => (k ? { type: k.type, value: k.value, label: k.label, typeLabel: kindLabelOf(k.type) } : null);

// ── For the shop (signed in) ───────────────────────────────────────────────────────────────

/** Whether reel links can be made here, and the bio link. */
export async function overview(clientId: string) {
  const [shop, look, settings] = await Promise.all([
    shopOf(clientId),
    prisma.onlineShop.findUnique({ where: { clientId }, select: { displayName: true, logoUrl: true, accent: true } }),
    prisma.clientSettings.findUnique({ where: { clientId }, select: { businessName: true } }).catch(() => null)
  ]);
  return {
    shopReady: Boolean(shop?.slug),
    shopLive: Boolean(shop?.isLive),
    bioUrl: bioUrl(shop?.slug ?? null),
    shortLinks: links.available(),
    // For the phone preview beside the editor: the shop as a shopper sees it.
    shopName: look?.displayName?.trim() || settings?.businessName?.trim() || 'Your shop',
    logoUrl: look?.logoUrl ?? null,
    accent: look?.accent ?? null
  };
}

const PHOTO_SELECT = {
  where: { imageType: { not: 'RAW_UPLOAD' } },
  orderBy: [{ isPrimary: 'desc' }, { orderIndex: 'asc' }],
  take: 1,
  select: { url: true }
} satisfies Prisma.Product$imagesArgs;

/** Pieces in a reel link (or a search result), with what the shop needs to choose: photo, price, stock, colours. */
async function describePieces(clientId: string, productIds: string[]) {
  if (productIds.length === 0) return new Map<string, any>();
  const shop = await shopOf(clientId);
  const locations = shop?.locationIds?.length ? shop.locationIds : undefined;
  const rows = await prisma.product.findMany({
    where: { clientId, id: { in: productIds } },
    select: {
      id: true, title: true, productCode: true, status: true, trashedAt: true, sellInShop: true, sellOnline: true, soldBy: true, basePrice: true,
      images: PHOTO_SELECT,
      variants: {
        select: {
          colorName: true, size: true, sellingPrice: true,
          locationProfiles: { where: { priceOverride: { not: null }, ...(locations ? { locationId: { in: locations } } : {}) }, select: { priceOverride: true } },
          images: PHOTO_SELECT,
          stocks: { where: locations ? { locationId: { in: locations } } : {}, select: { quantity: true, reservedQty: true } }
        }
      }
    }
  });
  const out = new Map<string, any>();
  for (const p of rows) {
    // The price the shopper is shown, by the shop's own rule (storefront resolvePrice): a store's own price (the
    // lowest), else the piece's selling price, else the product's base price. Reading only the selling price showed
    // "No price" on a piece the shop was selling at ₹11,500 (found live on sphl, 16 Nov).
    const priceOf = (v: typeof p.variants[number]) => v.locationProfiles.length
      ? Math.min(...v.locationProfiles.map(l => Number(l.priceOverride)))
      : v.sellingPrice !== null ? Number(v.sellingPrice) : Number(p.basePrice);
    const prices = p.variants.map(priceOf).filter(n => Number.isFinite(n) && n > 0);
    const free = p.variants.reduce((t, v) => t + v.stocks.reduce((s, st) => s + Math.max(0, st.quantity - st.reservedQty), 0), 0);
    const colours: string[] = [];
    for (const v of p.variants) if (v.colorName && !colours.some(c => c.toLowerCase() === v.colorName!.toLowerCase())) colours.push(v.colorName);
    const sizes = [...new Set(p.variants.map(v => v.size).filter(Boolean))];
    out.set(p.id, {
      productId: p.id, title: p.title, productCode: p.productCode, soldBy: p.soldBy,
      photo: p.images[0]?.url ?? p.variants.find(v => v.images[0])?.images[0]?.url ?? null,
      priceFrom: prices.length ? Math.min(...prices) : null,
      priceTo: prices.length ? Math.max(...prices) : null,
      inStock: free,
      colours, sizes,
      // Why a shopper would not see it, in words; null when they would.
      hidden: p.trashedAt ? 'In the bin' : !p.sellInShop ? 'A material, not for sale' : p.status !== 'ACTIVE' ? 'Not published' : !p.sellOnline ? 'Not sold online' : null
    });
  }
  return out;
}

/** Search for pieces to add: the shop's published, for-sale products, by name, code or SKU. */
export async function searchPieces(clientId: string, raw: unknown, filterRaw?: unknown, kindRaw?: unknown) {
  const q = typeof raw === 'string' ? raw.trim().slice(0, 80) : '';
  // The picker's quick filters: made in the last 7 days, or with stock to sell.
  const filter = filterRaw === 'new' || filterRaw === 'instock' ? filterRaw : null;
  // Prisma's `contains`, and `equals` with mode 'insensitive', are an ILIKE that does not escape: "%" or "_" matched
  // everything, and a backslash at the end broke the query.
  const like = literal(q);
  // A kind from the shop's own Settings lists ("Occasion: Wedding"), 7 Dec 2026. One that is not (any longer) on its
  // lists finds nothing, rather than quietly showing everything.
  const kind = kindRaw && (kindRaw as any).type ? await checkKind(clientId, kindRaw) : null;
  if (kindRaw && (kindRaw as any).type && !kind) return [];
  const rows = await prisma.product.findMany({
    where: {
      clientId, ...ELIGIBLE_PRODUCT,
      ...(kind ? kindWhere(kind) : {}),
      ...(filter === 'new' ? { createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) } } : {}),
      ...(q ? {
        OR: [
          { title: { contains: like, mode: 'insensitive' } },
          { productCode: { contains: like, mode: 'insensitive' } },
          { variants: { some: { OR: [{ sku: { equals: like, mode: 'insensitive' } }, { sku: { contains: like, mode: 'insensitive' } }, { barcode: q }] } } }
        ]
      } : {})
    },
    orderBy: { updatedAt: 'desc' },
    // A photo grid to pick from: 36 at a time (more are found by searching). In stock: read more, keep those with stock.
    take: filter === 'instock' ? 120 : 36,
    select: { id: true }
  });
  const described = await describePieces(clientId, rows.map(r => r.id));
  const found = rows.map(r => described.get(r.id)).filter(Boolean);
  return (filter === 'instock' ? found.filter(p => p.inStock > 0) : found).slice(0, 36);
}

/** People (not link-preview robots) who opened each reel link in the last 7 days. */
async function openedThisWeek(clientId: string, refs: string[]) {
  const out = new Map<string, number>();
  if (!refs.length) return out;
  const rows = await prisma.$queryRaw<{ ref: string; n: bigint }[]>`
    SELECT sl.owner_ref AS ref, COUNT(*) AS n
      FROM short_link_taps t JOIN short_links sl ON sl.id = t.link_id
     WHERE sl.client_id = ${clientId} AND sl.owner_module = ${OWNER_MODULE} AND sl.is_test = false
       AND t.visitor = 'HUMAN' AND t.at >= now() - interval '7 days'
       AND sl.owner_ref IN (${Prisma.join(refs.slice(0, 500))})
     GROUP BY 1`;
  for (const r of rows) out.set(r.ref, Number(r.n));
  return out;
}

/** The shop's reel links, newest first, with how many people opened each. */
export async function list(clientId: string) {
  const [shop, rows] = await Promise.all([
    shopOf(clientId),
    prisma.reelLink.findMany({
      // Picks links (ScaleEzy CRM, one customer each) are private: never in the shop's own list.
      where: { clientId, deletedAt: null, purpose: 'REEL' },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, clientId: true, code: true, title: true, active: true, shortCode: true, createdAt: true, createdById: true, reelUrl: true,
        kindType: true, kindValue: true, kindLabel: true,
        items: { orderBy: { position: 'asc' }, select: { productId: true, product: { select: { images: PHOTO_SELECT } } } },
        _count: { select: { items: true } }
      }
    })
  ]);
  // A link made while short links were not set up yet gets one now.
  for (const r of rows) if (!r.shortCode) r.shortCode = await ensureShortLink(r, null);
  // A kind link's pieces are whatever is of that kind now: counted, and its first few read for the card.
  const kindPieces = new Map<string, { ids: string[]; count: number }>();
  for (const r of rows) {
    const k = kindOf(r);
    if (k) {
      const [first, count] = await Promise.all([piecesOfKind(clientId, k, KIND_MAX), countOfKind(clientId, k)]);
      kindPieces.set(r.id, { ids: first.map(f => f.id), count });
    }
  }
  const [stats, people, week, described] = await Promise.all([
    links.statsForMany(clientId, OWNER_MODULE, rows.map(r => r.id)),
    prisma.user.findMany({ where: { id: { in: [...new Set(rows.map(r => r.createdById).filter(Boolean) as string[])] } }, select: { id: true, name: true } }),
    openedThisWeek(clientId, rows.map(r => r.id)),
    // Each piece's free stock (in the shop's online-shop places), so a card can say how many are sold out.
    describePieces(clientId, [...new Set([...rows.flatMap(r => r.items.map(i => i.productId)), ...[...kindPieces.values()].flatMap(k => k.ids)])])
  ]);
  const nameOf = new Map(people.map(p => [p.id, p.name]));
  return rows.map(r => {
    const kp = kindPieces.get(r.id);
    const ids = kp ? kp.ids : r.items.map(i => i.productId);
    const photos = kp ? ids.map(id => described.get(id)?.photo).filter(Boolean) : r.items.map(i => i.product.images[0]?.url).filter(Boolean);
    return {
    id: r.id, code: r.code, title: r.title, active: r.active, createdAt: r.createdAt,
    kind: kindView(kindOf(r)),
    // The Instagram address typed for it, so the card can play the reel here (17 Nov 2026).
    reelUrl: r.reelUrl ?? null,
    createdBy: r.createdById ? nameOf.get(r.createdById) ?? null : null,
    pieces: kp ? kp.count : r._count.items,
    cover: photos[0] ?? null,
    // Up to three photos, in reel order, for the card's collage.
    covers: photos.slice(0, 3),
    soldOut: ids.filter(id => { const d = described.get(id); return d && !d.hidden && !(d.inStock > 0); }).length,
    openedWeek: week.get(r.id) ?? 0,
    shortUrl: shortUrlOf(r.shortCode),
    pageUrl: lookUrl(shop?.slug ?? null, r.code),
    opened: stats.get(r.id)?.totalTaps ?? 0
    };
  });
}

async function own(clientId: string, id: string) {
  const r = typeof id === 'string' && id ? await prisma.reelLink.findFirst({ where: { id, clientId, deletedAt: null, purpose: 'REEL' } }) : null;
  if (!r) fail(404, 'That reel link is no longer here. It may have been deleted.');
  return r!;
}

/** One reel link with its pieces, for the edit screen. */
export async function get(clientId: string, id: string) {
  const r = await own(clientId, id);
  const [shop, items, stats] = await Promise.all([
    shopOf(clientId),
    prisma.reelLinkItem.findMany({ where: { reelLinkId: r.id }, orderBy: { position: 'asc' } }),
    links.statsForMany(clientId, OWNER_MODULE, [r.id])
  ]);
  const shortCode = r.shortCode ?? await ensureShortLink(r, null);
  const kind = kindOf(r);
  if (kind) {
    // Everything of one kind: the pieces it shows right now (the first 12, for the editor's preview) and how many.
    const [first, count] = await Promise.all([piecesOfKind(clientId, kind, MAX_PIECES), countOfKind(clientId, kind)]);
    const described = await describePieces(clientId, first.map(f => f.id));
    return {
      id: r.id, code: r.code, title: r.title, reelUrl: r.reelUrl, active: r.active, createdAt: r.createdAt,
      shortUrl: shortUrlOf(shortCode), pageUrl: lookUrl(shop?.slug ?? null, r.code),
      opened: stats.get(r.id)?.totalTaps ?? 0,
      kind: kindView(kind), kindCount: count, kindMax: KIND_MAX,
      pieces: first.map(f => ({ ...described.get(f.id), colour: null })).filter(p => p.productId)
    };
  }
  const described = await describePieces(clientId, items.map(i => i.productId));
  return {
    id: r.id, code: r.code, title: r.title, reelUrl: r.reelUrl, active: r.active, createdAt: r.createdAt, kind: null,
    shortUrl: shortUrlOf(shortCode), pageUrl: lookUrl(shop?.slug ?? null, r.code),
    opened: stats.get(r.id)?.totalTaps ?? 0,
    // A colour the piece no longer comes in (renamed, or its last variant removed) falls back to none, so the reel
    // link can still be saved; the screen then shows the piece's own first colour.
    pieces: items.map(i => {
      const d = described.get(i.productId);
      const colour = i.colour && d ? d.colours.find((c: string) => c.toLowerCase() === i.colour!.toLowerCase()) ?? null : null;
      return { ...d, colour };
    }).filter(p => p.productId)
  };
}

async function needShop(clientId: string) {
  const shop = await shopOf(clientId);
  if (!shop?.slug) fail(409, 'Choose your online shop address first, in Settings, Online shop. Reel links open in your online shop.');
}

async function writeItems(tx: Prisma.TransactionClient, reelLinkId: string, pieces: PieceIn[]) {
  await tx.reelLinkItem.deleteMany({ where: { reelLinkId } });
  if (pieces.length) {
    await tx.reelLinkItem.createMany({ data: pieces.map((p, i) => ({ reelLinkId, productId: p.productId, colour: p.colour, position: i })) });
  }
}

/** The title a new reel link starts with: "Reel 1", "Reel 2", ... counting every one the shop has made. */
export async function nextTitle(clientId: string) {
  const n = await prisma.reelLink.count({ where: { clientId, purpose: 'REEL' } });
  return `Reel ${n + 1}`;
}

/** A kind the shop chose: null for none (hand-picked), else one of its own active Settings entries -- or refused. */
async function readKind(clientId: string, raw: unknown): Promise<Kind | null> {
  if (raw == null) return null;
  const k = await checkKind(clientId, raw);
  if (!k) fail(400, 'That is not on your lists in Settings, Catalogue (or it was switched off there). Choose another, or add it there first.');
  return k;
}
const kindData = (k: Kind | null) => ({ kindType: k?.type ?? null, kindValue: k?.value ?? null, kindLabel: k?.label ?? null });

export async function create(actor: Actor, body: any) {
  await needShop(actor.clientId);
  const title = checkTitle(body?.title);
  const reelUrl = checkReelUrl(body?.reelUrl);
  const kind = await readKind(actor.clientId, body?.kind);
  const pieces = kind ? [] : await checkPieces(actor.clientId, readPieces(body?.pieces));
  let made: { id: string; clientId: string; code: string; shortCode: string | null } | null = null;
  for (let attempt = 0; attempt < 5 && !made; attempt++) {
    try {
      made = await prisma.$transaction(async tx => {
        const r = await tx.reelLink.create({
          data: { clientId: actor.clientId, code: newCode(), title, reelUrl, createdById: actor.id, ...kindData(kind) },
          select: { id: true, clientId: true, code: true, shortCode: true }
        });
        await writeItems(tx, r.id, pieces);
        return r;
      });
    } catch (e) {
      // A code that already exists (one in 3.5 million million): draw another.
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
    }
  }
  if (!made) fail(500, 'The reel link could not be made. Please try again.');
  await ensureShortLink(made!, actor.id);
  return get(actor.clientId, made!.id);
}

/** Title, reel address and pieces. The link never changes. */
export async function update(actor: Actor, id: string, body: any) {
  const r = await own(actor.clientId, id);
  const title = body?.title !== undefined ? checkTitle(body.title) : r.title;
  const reelUrl = body?.reelUrl !== undefined ? checkReelUrl(body.reelUrl) : r.reelUrl;
  // kind: { type, value } makes it "everything of one kind"; kind: null makes it hand-picked again (pieces needed).
  const kind = body?.kind !== undefined ? await readKind(actor.clientId, body.kind) : undefined;
  // Pieces sent to an "everything of one kind" link without saying so would be quietly dropped: refused in words.
  if (kind === undefined && kindOf(r) && body?.pieces !== undefined) {
    fail(400, `"${r.title}" shows everything that is ${r.kindLabel || r.kindValue}, so it has no pieces of its own to change. To hand-pick its pieces instead, send kind: null with the pieces.`);
  }
  const handPicked = kind === null || (kind === undefined && !kindOf(r));
  const pieces = handPicked && (body?.pieces !== undefined || kind === null) ? await checkPieces(actor.clientId, readPieces(body?.pieces)) : null;
  await prisma.$transaction(async tx => {
    // Locked first, so two people saving the same reel link at once leave one whole list, never a mix of both.
    await tx.$queryRaw`SELECT id FROM reel_links WHERE id = ${r.id} FOR UPDATE`;
    await tx.reelLink.update({ where: { id: r.id }, data: { title, reelUrl, ...(kind !== undefined ? kindData(kind) : {}) } });
    if (kind) await writeItems(tx, r.id, []);
    if (pieces) await writeItems(tx, r.id, pieces);
  });
  return get(actor.clientId, r.id);
}

/**
 * From the Products list: add the ticked pieces to an existing reel link (after the ones already in it), or make a
 * new one with them. Pieces already in the reel link stay where they are.
 */
export async function addPieces(actor: Actor, body: any) {
  const incoming = await checkPieces(actor.clientId, readPieces(body?.productIds));
  if (!body?.reelLinkId) {
    return create(actor, { title: body?.title || await nextTitle(actor.clientId), pieces: incoming });
  }
  const r = await own(actor.clientId, String(body.reelLinkId));
  if (kindOf(r)) fail(400, `"${r.title}" shows everything that is ${r.kindLabel || r.kindValue}, so pieces are not added to it one by one. Give the pieces that kind, or add them to another reel link.`);
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM reel_links WHERE id = ${r.id} FOR UPDATE`;
    const have = await tx.reelLinkItem.findMany({ where: { reelLinkId: r.id }, orderBy: { position: 'asc' } });
    const fresh = incoming.filter(p => !have.some(h => h.productId === p.productId));
    const all = [...have.map(h => ({ productId: h.productId, colour: h.colour })), ...fresh];
    if (all.length > MAX_PIECES) {
      fail(400, `"${r.title}" has ${have.length} pieces. A reel link can hold up to ${MAX_PIECES}, so add at most ${Math.max(0, MAX_PIECES - have.length)} more.`);
    }
    await writeItems(tx, r.id, all);
  });
  return get(actor.clientId, r.id);
}

export async function setActive(actor: Actor, id: string, active: boolean) {
  const r = await own(actor.clientId, id);
  await prisma.reelLink.update({ where: { id: r.id }, data: { active } });
  return get(actor.clientId, r.id);
}

/** Gone from the list and the bio page. The link keeps answering, with "no longer available". */
export async function remove(actor: Actor, id: string) {
  const r = await own(actor.clientId, id);
  await prisma.reelLink.update({ where: { id: r.id }, data: { deletedAt: new Date(), active: false } });
  return { deleted: true };
}

// ── For shoppers (public, by code) ─────────────────────────────────────────────────────────

/** /_look/<code>: which shop address a reel link lives at now. Null for an unknown code. */
export async function slugForCode(raw: unknown): Promise<string | null> {
  const code = typeof raw === 'string' ? raw.trim() : '';
  if (!CODE_SHAPE.test(code)) return null;
  const r = await prisma.reelLink.findUnique({ where: { code }, select: { clientId: true } });
  if (!r) return null;
  return (await shopOf(r.clientId))?.slug ?? null;
}

/**
 * A reel link as the shopper's page needs it: the title and its pieces in the shop's order, each with the colour
 * worn in the reel. `null` when there is no such reel link IN THIS SHOP (another shop's code reads as unknown).
 * `available: false` when it was switched off or deleted.
 */
/**
 * The reel the link was made from, as Instagram's OWN embeddable player (17 Nov 2026: shoppers watch it on the page).
 * Only an https Instagram address of a reel or post becomes a player -- /reel/, /reels/, /p/ or /tv/ and a plain code
 * -- rebuilt from that code alone, so whatever else was typed (a query, a fragment, another site) can never be framed.
 * Anything else: null, and the page shows no player.
 */
export function instagramPlayer(raw: unknown): { url: string; embed: string } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || !['instagram.com', 'www.instagram.com', 'm.instagram.com'].includes(u.hostname.toLowerCase())) return null;
    const m = /^\/(?:[A-Za-z0-9._]{1,30}\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]{5,40})\/?$/.exec(u.pathname);
    if (!m) return null;
    const kind = m[1] === 'reels' ? 'reel' : m[1];
    return { url: `https://www.instagram.com/${kind}/${m[2]}/`, embed: `https://www.instagram.com/${kind}/${m[2]}/embed/` };
  } catch { return null; }
}

export async function forShopper(clientId: string, raw: unknown) {
  const code = typeof raw === 'string' ? raw.trim() : '';
  if (!CODE_SHAPE.test(code)) return null;
  const r = await prisma.reelLink.findFirst({
    where: { code, clientId },
    select: { title: true, active: true, deletedAt: true, reelUrl: true, kindType: true, kindValue: true, kindLabel: true, items: { orderBy: { position: 'asc' }, select: { colour: true, product: { select: { productCode: true } } } } }
  });
  if (!r) return null;
  if (!r.active || r.deletedAt) return { available: false as const, title: null, pieces: [], reel: null };
  // Everything of one kind: whatever is of that kind right now.
  const kind = kindOf(r);
  const pieces = kind
    ? (await piecesOfKind(clientId, kind, KIND_MAX)).map(p => ({ productCode: p.productCode, colour: null as string | null }))
    : r.items.map(i => ({ productCode: i.product.productCode, colour: i.colour }));
  return { available: true as const, title: r.title, reel: instagramPlayer(r.reelUrl), pieces };
}

/**
 * The bio page: the shop's switched-on reel links, newest first, each with its pieces in the shop's order and the
 * colour worn in the reel. What a piece looks like and costs is the shop window's business (the route reads that).
 */
export async function bioForShopper(clientId: string, limit = 40) {
  const rows = await prisma.reelLink.findMany({
    where: { clientId, active: true, deletedAt: null, purpose: 'REEL', OR: [{ items: { some: { product: ELIGIBLE_PRODUCT } } }, { kindType: { not: null } }] },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      code: true, title: true, kindType: true, kindValue: true, kindLabel: true,
      items: { where: { product: ELIGIBLE_PRODUCT }, orderBy: { position: 'asc' }, select: { colour: true, product: { select: { productCode: true } } } }
    }
  });
  const out: { code: string; title: string; pieces: { productCode: string; colour: string | null }[] }[] = [];
  for (const r of rows) {
    const kind = kindOf(r);
    const pieces = kind
      ? (await piecesOfKind(clientId, kind, MAX_PIECES)).map(p => ({ productCode: p.productCode, colour: null as string | null }))
      : r.items.map(i => ({ productCode: i.product.productCode, colour: i.colour }));
    // A kind with nothing in it just now is not shown (it comes back when a piece of that kind does).
    if (pieces.length) out.push({ code: r.code, title: r.title, pieces });
  }
  return out;
}

// ── Picks for one customer (ScaleEzy CRM's "Send picks", 20 Nov 2026) ─────────────────────────

const PICK_VARIANTS_MAX = 30;

/**
 * A PRIVATE reel link of the pieces a salesperson picked for one customer: the same page and short link as a reel link,
 * with try-on, but never on the shop's reels page or in its Reel links list. Chosen as variants (a colour and size);
 * the page shows each piece in that colour. Remembers the customer and who sent it, so a later order bought through it
 * (sales_orders.reel_link_code) can be credited by CRM.
 */
export async function createPicks(clientId: string, body: any) {
  await needShop(clientId);
  const ids = Array.isArray(body?.variantIds) ? [...new Set(body.variantIds.filter((v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v as string)).map((v: string) => v.toLowerCase()))] as string[] : [];
  if (!ids.length) fail(400, 'Choose at least one piece (variantIds).');
  if (ids.length > PICK_VARIANTS_MAX) fail(400, `Choose at most ${PICK_VARIANTS_MAX} pieces.`);
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: ids }, clientId },
    select: { id: true, colorName: true, product: { select: { id: true, title: true, status: true, trashedAt: true, sellInShop: true, sellOnline: true } } }
  });
  if (variants.length !== ids.length) fail(400, 'One of the pieces is no longer in this shop. Choose again.');
  const pieces: PieceIn[] = [];
  for (const v of variants) {
    const prod = v.product;
    if (prod.trashedAt || prod.status !== 'ACTIVE' || !prod.sellInShop || !prod.sellOnline) fail(400, `"${prod.title}" is not for sale online just now. Leave it out.`);
    const colour = v.colorName?.trim() || null;
    if (!pieces.some(p => p.productId === prod.id && (p.colour ?? '').toLowerCase() === (colour ?? '').toLowerCase())) pieces.push({ productId: prod.id, colour });
  }
  if (pieces.length > MAX_PIECES) fail(400, `A picks link can show up to ${MAX_PIECES} pieces (colours of a piece count apart).`);

  let customerId: string | null = null, firstName: string | null = null;
  if (body?.customerId != null && body.customerId !== '') {
    const c = typeof body.customerId === 'string' ? await prisma.customer.findFirst({ where: { id: body.customerId.toLowerCase(), clientId, deletedAt: null }, select: { id: true, name: true } }) : null;
    if (!c) fail(400, 'That customer is not in this shop.');
    customerId = c!.id;
    firstName = c!.name.trim().split(/\s+/)[0] || null;
  }
  const by = body?.sentBy && typeof body.sentBy === 'object' ? body.sentBy : null;
  const sentByName = typeof by?.name === 'string' && by.name.trim() ? by.name.trim().slice(0, 80) : null;
  const byUser = typeof by?.userId === 'string' ? await prisma.user.findFirst({ where: { id: by.userId, clientId }, select: { id: true } }) : null;
  const title = (firstName ? `Picks for ${firstName}` : 'Picks for you').slice(0, TITLE_MAX);

  let made: { id: string; clientId: string; code: string; shortCode: string | null } | null = null;
  for (let attempt = 0; attempt < 5 && !made; attempt++) {
    try {
      made = await prisma.$transaction(async tx => {
        const r = await tx.reelLink.create({
          data: { clientId, code: newCode(), title, createdById: byUser?.id ?? null, purpose: 'PICKS', customerId, sentByName },
          select: { id: true, clientId: true, code: true, shortCode: true }
        });
        await writeItems(tx, r.id, pieces);
        return r;
      });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
    }
  }
  if (!made) fail(500, 'The picks link could not be made. Please try again.');
  const shortCode = await ensureShortLink(made!, byUser?.id ?? null);
  const shop = await shopOf(clientId);
  const pageUrl = lookUrl(shop?.slug ?? null, made!.code);
  return { code: made!.code, url: shortUrlOf(shortCode) ?? pageUrl, pageUrl, title, pieces: pieces.length };
}

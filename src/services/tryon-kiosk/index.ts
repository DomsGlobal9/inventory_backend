import crypto from 'crypto';
import { prisma } from '../../lib/prisma';
import { categoryFor } from '../shopper-tryon/gateway.service';
import { tryOnUsageService } from '../tryon';
import { garmentTryOns } from '../garment-tryons';

/**
 * Shop-floor try-on kiosk (TryOn2Buy), 2 Dec 2026.
 *
 * TryOn2Buy runs the kiosk screen and the try-on itself (its own pipeline). Inventory gives it, through the service
 * door, what only Inventory knows:
 *   - the shop's try-on catalogue: every published piece of a garment the studio can dress (saree, lehenga, anarkali,
 *     sharara, kurti), sold online OR only at the till, with the colours in stock and the garment photographs;
 *   - a one-time link that proves which shop a kiosk belongs to (the owner opens it from Inventory);
 *   - the shop's monthly try-on allowance: checked before each try-on, one counted after (once per requestId);
 *   - hearts, as daily totals for the shop's garment counts.
 * Off for every shop until ScaleEzy switches it on in the Platform Console.
 */

export class KioskError extends Error {
  constructor(public statusCode: number, message: string, public code?: string) { super(message); }
}

const LINK_MINUTES = 10;
const LINK_URL = () => (process.env.TRYON_KIOSK_LINK_URL || 'https://www.tryon2buy.com/vendor/kiosk').replace(/\/+$/, '');
const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/* ---------------- the switch (Platform Console) ---------------- */

export async function kioskState(clientId: string) {
  const k = await prisma.tryOnKiosk.findUnique({ where: { clientId } });
  return { on: !!k?.on, linkedAt: k?.linkedAt ?? null, linkedBy: k?.linkedBy ?? null };
}

export async function setKioskOn(clientId: string, on: boolean, by: string) {
  if (typeof on !== 'boolean') throw new KioskError(400, 'Say on: true or on: false.');
  await prisma.tryOnKiosk.upsert({
    where: { clientId },
    create: { clientId, on, updatedBy: by },
    update: { on, updatedBy: by }
  });
  return kioskState(clientId);
}

/** The door routes answer a shop only while ScaleEzy has the kiosk on for it and a kiosk has been linked. */
export async function assertKioskReady(clientId: string) {
  const k = await prisma.tryOnKiosk.findUnique({ where: { clientId }, select: { on: true, linkedAt: true } });
  if (!k?.on) throw new KioskError(403, 'The shop-floor kiosk is not switched on for this shop.', 'KIOSK_OFF');
  if (!k.linkedAt) throw new KioskError(403, 'No kiosk is linked to this shop yet. The owner links one from Inventory.', 'KIOSK_NOT_LINKED');
}

/* ---------------- the one-time link ---------------- */

/** The owner (or an admin) asks for a link to open on TryOn2Buy. 10 minutes, one use. */
export async function makeLink(clientId: string, user: { id: string; name?: string | null }) {
  const k = await prisma.tryOnKiosk.findUnique({ where: { clientId }, select: { on: true } });
  if (!k?.on) throw new KioskError(403, 'The shop-floor kiosk is not switched on for this shop. Ask ScaleEzy.', 'KIOSK_OFF');
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + LINK_MINUTES * 60_000);
  await prisma.tryOnKioskLink.create({ data: { tokenHash: hash(token), clientId, userId: user.id, userName: user.name ?? null, expiresAt } });
  return { url: `${LINK_URL()}?link=${encodeURIComponent(token)}`, expiresAt };
}

/** TryOn2Buy proves the link. Burns it: a second use is 410, an unknown or expired one 404. */
export async function verifyLink(token: unknown, issuer: string) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw new KioskError(404, 'That link is not known, or it has expired. Open a new one from Inventory.', 'LINK_UNKNOWN');
  const row = await prisma.tryOnKioskLink.findUnique({ where: { tokenHash: hash(token) } });
  if (!row) throw new KioskError(404, 'That link is not known, or it has expired. Open a new one from Inventory.', 'LINK_UNKNOWN');
  if (row.usedAt) throw new KioskError(410, 'This link was already used. Open a new one from Inventory.', 'LINK_USED');
  if (row.expiresAt.getTime() < Date.now()) throw new KioskError(404, 'That link is not known, or it has expired. Open a new one from Inventory.', 'LINK_EXPIRED');
  const k = await prisma.tryOnKiosk.findUnique({ where: { clientId: row.clientId }, select: { on: true } });
  if (!k?.on) throw new KioskError(403, 'The shop-floor kiosk is not switched on for this shop.', 'KIOSK_OFF');
  // One use, even when two calls race: only the call that flips used_at from empty wins.
  const won = await prisma.tryOnKioskLink.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date(), usedBy: issuer } });
  if (won.count !== 1) throw new KioskError(410, 'This link was already used. Open a new one from Inventory.', 'LINK_USED');
  // Not "linked" yet: the module may still refuse it (another account holds this shop). It confirms when it accepts.
  const [settings, shop] = await Promise.all([
    prisma.clientSettings.findUnique({ where: { clientId: row.clientId }, select: { businessName: true } }),
    prisma.onlineShop.findUnique({ where: { clientId: row.clientId }, select: { slug: true } }).catch(() => null)
  ]);
  return { clientId: row.clientId, shopName: settings?.businessName ?? null, slug: shop?.slug ?? null, linkedBy: { name: row.userName ?? null } };
}

/**
 * The module accepted the link (2 Dec 2026, asked by TryOn2Buy): only now is the shop "linked", by whoever made the
 * link. A verified link that the module refused (say, another account already holds this shop) never marks it.
 * Same module only, within 15 minutes of the verify; a second confirm answers the same (safe to retry).
 */
export async function confirmLink(token: unknown, issuer: string) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw new KioskError(404, 'That link is not known.', 'LINK_UNKNOWN');
  const row = await prisma.tryOnKioskLink.findUnique({ where: { tokenHash: hash(token) } });
  if (!row || !row.usedAt || row.usedBy !== issuer) throw new KioskError(404, 'That link is not known, or it was not verified by you.', 'LINK_UNKNOWN');
  if (row.confirmedAt) return { clientId: row.clientId, linked: true, linkedBy: { name: row.userName ?? null } };
  if (Date.now() - row.usedAt.getTime() > 15 * 60_000) throw new KioskError(410, 'Too long since this link was checked. Open a new one from Inventory.', 'LINK_STALE');
  const k = await prisma.tryOnKiosk.findUnique({ where: { clientId: row.clientId }, select: { on: true } });
  if (!k?.on) throw new KioskError(403, 'The shop-floor kiosk is not switched on for this shop.', 'KIOSK_OFF');
  const now = new Date();
  await prisma.tryOnKioskLink.updateMany({ where: { id: row.id, confirmedAt: null }, data: { confirmedAt: now } });
  await prisma.tryOnKiosk.update({ where: { clientId: row.clientId }, data: { linkedAt: now, linkedBy: row.userName ?? row.userId } });
  return { clientId: row.clientId, linked: true, linkedBy: { name: row.userName ?? null } };
}

/* ---------------- the catalogue ---------------- */

type Img = { url: string; view: string | null; variantId: string | null; generated: boolean; slot: string | null; imageType: string; isPrimary: boolean; orderIndex: number };
const https = (u?: string | null) => (u && /^https:\/\//i.test(u) ? u : null);
const order = (a: Img, b: Img) => Number(b.isPrimary) - Number(a.isPrimary) || a.orderIndex - b.orderIndex;

/**
 * The garment a try-on dresses the shopper in, exactly as the tag fitting room picks it (shopper-tryon resolve):
 * this colour's front view, any generated view of it, its own lead photo, the product's front view, its lead photo.
 * Plus the shop's own part photographs by slot (saree, blouse, top, bottom...), flat-lays included.
 */
function garmentFor(images: Img[], colourIds: Set<string>) {
  const shown = images.filter(i => i.imageType === 'COVER' || i.imageType === 'GALLERY').sort(order);
  const ofColour = shown.filter(i => i.variantId && colourIds.has(i.variantId));
  const own = shown.filter(i => !i.variantId);
  const front = ofColour.find(i => i.view === 'front') ?? ofColour.find(i => i.generated) ?? ofColour[0] ?? own.find(i => i.view === 'front') ?? shown[0];
  const parts: Record<string, string> = {};
  for (const i of [...images].sort(order)) {
    if (i.generated || !i.slot || parts[i.slot]) continue;
    if (i.variantId ? !colourIds.has(i.variantId) : false) continue;
    const u = https(i.url); if (u) parts[i.slot] = u;
  }
  // The photo a shopper sees on the screen: the colour's own photo first, never a hidden flat-lay.
  const photo = ofColour.find(i => !i.generated) ?? ofColour[0] ?? own[0] ?? shown[0];
  return { front: https(front?.url), photo: https(photo?.url), parts };
}

export async function catalogue(clientId: string, q: { dressType?: unknown; colour?: unknown; page?: unknown; pageSize?: unknown }) {
  const page = Math.max(1, Math.min(500, Number.parseInt(String(q.page ?? '1'), 10) || 1));
  const pageSize = Math.max(1, Math.min(48, Number.parseInt(String(q.pageSize ?? '24'), 10) || 24));
  const wantType = typeof q.dressType === 'string' ? q.dressType.trim().toLowerCase() : '';
  const wantColour = typeof q.colour === 'string' ? q.colour.trim().toLowerCase() : '';

  const stores = (await prisma.stockLocation.findMany({ where: { clientId, active: true }, select: { id: true } })).map(l => l.id);
  const products = await prisma.product.findMany({
    where: { clientId, status: 'ACTIVE', trashedAt: null },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    select: {
      id: true, productCode: true, title: true, dressType: true, basePrice: true, soldBy: true,
      images: { where: { imageType: { in: ['COVER', 'GALLERY', 'RAW_UPLOAD'] as any } }, select: { url: true, view: true, variantId: true, generated: true, slot: true, imageType: true, isPrimary: true, orderIndex: true } },
      variants: {
        orderBy: [{ colorName: 'asc' }, { variantCode: 'asc' }],
        select: {
          id: true, variantCode: true, colorName: true, hexCode: true, sellingPrice: true, size: true,
          stocks: { where: { locationId: { in: stores } }, select: { locationId: true, quantity: true, reservedQty: true } },
          locationProfiles: { where: { locationId: { in: stores }, isAvailable: false }, select: { locationId: true } }
        }
      }
    }
  });

  const items: any[] = [];
  const typeCount: Record<string, number> = {}, colourCount: Record<string, number> = {};
  for (const p of products) {
    const category = categoryFor(p.dressType);
    if (category === 'DEFAULT') continue;                        // a garment the studio cannot dress
    if (p.soldBy && String(p.soldBy) !== 'PIECE') continue;       // cloth by the metre is not worn
    const groups = new Map<string, typeof p.variants>();
    for (const v of p.variants) {
      // One entry per colour; a piece with no colours is ONE entry in all its sizes (not one per size).
      const k = (v.colorName ?? '').trim().toLowerCase() || '~no-colour';
      groups.set(k, [...(groups.get(k) ?? []), v]);
    }
    const colours: any[] = [];
    for (const vs of groups.values()) {
      const inStock = vs.filter(v => {
        const off = new Set(v.locationProfiles.map(l => l.locationId));
        return v.stocks.some(s => !off.has(s.locationId) && s.quantity - s.reservedQty > 0);
      });
      if (!inStock.length) continue;
      const g = garmentFor(p.images as Img[], new Set(vs.map(v => v.id)));
      if (!g.front) continue;                                       // no photograph, no try-on
      const lead = inStock[0];
      colours.push({
        name: lead.colorName ?? null, hex: lead.hexCode ?? null, variantCode: lead.variantCode,
        sizes: [...new Set(inStock.map(v => v.size).filter(Boolean))],
        price: Number(lead.sellingPrice ?? p.basePrice),
        photo: g.photo ?? g.front,
        garment: { category, front: g.front, parts: g.parts }
      });
    }
    if (!colours.length) continue;
    const typeName = (p.dressType ?? '').trim();
    typeCount[typeName] = (typeCount[typeName] ?? 0) + 1;
    for (const c of colours) if (c.name) colourCount[c.name] = (colourCount[c.name] ?? 0) + 1;
    if (wantType && typeName.toLowerCase() !== wantType && category.toLowerCase() !== wantType) continue;
    if (wantColour && !colours.some(c => (c.name ?? '').toLowerCase() === wantColour)) continue;
    items.push({ productCode: p.productCode, title: p.title, dressType: p.dressType, price: Number(p.basePrice), colours });
  }
  return {
    items: items.slice((page - 1) * pageSize, page * pageSize),
    counts: { dressTypes: typeCount, colours: colourCount },
    page, pageSize, total: items.length
  };
}

/* ---------------- the allowance, and hearts ---------------- */

async function garmentOf(clientId: string, productCode: unknown, variant: unknown) {
  if (typeof productCode !== 'string' || !productCode.trim()) throw new KioskError(400, 'Say which piece: productCode.');
  const p = await prisma.product.findFirst({
    where: { clientId, productCode: productCode.trim(), trashedAt: null },
    select: { id: true, variants: { select: { variantCode: true, colorName: true } } }
  });
  if (!p) throw new KioskError(404, 'There is no such piece in this shop.', 'NO_PIECE');
  const v = typeof variant === 'string' ? p.variants.find(x => x.variantCode === variant) : undefined;
  return { productId: p.id, colour: v?.colorName ?? null };
}

/** Before each try-on: is there allowance left this month? 403 LIMIT when not (nothing is spent). */
export async function usageCheck(clientId: string) {
  try {
    const s: any = await tryOnUsageService.assertWithinLimit(clientId, 'SHOPPER_TRYON');
    return { allowed: true, remaining: s?.remaining ?? null };
  } catch (e: any) {
    if (e?.statusCode === 429) throw new KioskError(403, e.message || 'This shop has used its try-ons for this month.', 'LIMIT');
    throw e;
  }
}

/** After a try-on worked: one SHOPPER_TRYON, once per requestId (a retry answers the same and counts nothing). */
export async function usageRecord(clientId: string, body: { requestId?: unknown; productCode?: unknown; variant?: unknown }) {
  const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
  if (!UUID.test(requestId)) throw new KioskError(400, 'requestId must be a uuid.');
  const g = await garmentOf(clientId, body.productCode, body.variant);
  const made = await prisma.tryOnKioskUse.createMany({ data: [{ clientId, requestId, productId: g.productId, colour: g.colour }], skipDuplicates: true });
  if (made.count === 1) {
    await tryOnUsageService.record(clientId, { started: true, completed: true, viewsGenerated: 1 }, 'SHOPPER_TRYON');
    void garmentTryOns.record(clientId, g, 'KIOSK' as any, true);
  }
  return { counted: made.count === 1, requestId };
}

/** A heart (or un-heart) on the kiosk: daily totals per garment and colour. */
export async function heart(clientId: string, body: { productCode?: unknown; variant?: unknown; liked?: unknown }) {
  const g = await garmentOf(clientId, body.productCode, body.variant);
  const step = body.liked === false ? -1 : 1;
  await prisma.$executeRaw`
    INSERT INTO tryon_kiosk_heart_days (client_id, product_id, colour, day, hearts)
    VALUES (${clientId}, ${g.productId}, ${(g.colour ?? '').slice(0, 80)}, (NOW() AT TIME ZONE 'Asia/Kolkata')::date, ${Math.max(0, step)})
    ON CONFLICT (client_id, product_id, colour, day) DO UPDATE SET hearts = GREATEST(0, tryon_kiosk_heart_days.hearts + ${step})`;
  return { saved: true };
}

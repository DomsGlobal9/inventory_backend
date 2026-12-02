import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { validatePlacement, placementPath, taxonomyTree, TaxonomyError } from '../../lib/fabric-taxonomy';

/**
 * What a fabric can be used for (2 Dec 2026, moved from CRM-B into Inventory): "Lehenga / Skirt / Border",
 * "Blouse / Sleeves", "Saree" (anywhere on it). One fabric, many uses.
 *
 * Kept per item (colour/variant), the way CRM-B keeps them: a colour's item code can change and a colour can be
 * archived onto its own shelf product, and its uses go with it because they are tied to the colour's id. Deleting the
 * colour deletes its uses. Served to CRM-B (the boutique app owns the screens) through the boutique API.
 *
 * Only for a shop that sells fabrics (ScaleEzy's switch), and only on cloth and materials (a kind, or sold by the
 * metre/kg) -- not on ready-made garments. Garment, section and part come from the shared list (lib/fabric-taxonomy).
 */

type Db = Prisma.TransactionClient | typeof prisma;
const MAX_USES = 60, MAX_PHOTOS = 10;
export const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export const options = () => taxonomyTree();

export async function assertSellsFabrics(clientId: string, db: Db = prisma) {
  const s = await db.clientSettings.findUnique({ where: { clientId }, select: { fabricsOn: true } });
  if (!s?.fabricsOn) throw fail('This shop does not sell fabrics, so fabric uses are not available. ScaleEzy switches fabrics on.', 403);
}

/** Cloth or a material, not a ready-made garment. */
const isMaterial = (p: { kind: string | null; soldBy: string; sellInShop: boolean }) => !!p.kind || p.soldBy !== 'PIECE' || p.sellInShop === false;

const shape = (u: { id: string; garment: string; section: string; slot: string; imageUrls: string[]; updatedAt: Date }) => ({
  id: u.id, garment: u.garment, section: u.section, slot: u.slot, path: placementPath(u.garment, u.section, u.slot), imageUrls: u.imageUrls, updatedAt: u.updatedAt
});

function cleanPhotos(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw fail('imageUrls must be a list of https links.');
  const out = [...new Set(raw.map(u => String(u ?? '').trim()).filter(Boolean))];
  if (out.length > MAX_PHOTOS) throw fail(`At most ${MAX_PHOTOS} photos for one use.`);
  for (const u of out) if (!/^https:\/\/[^\s]{4,2000}$/i.test(u)) throw fail(`"${u.slice(0, 60)}" is not an https link.`);
  return out;
}

/** Each use checked against the shared list; the same use twice in one list is kept once. */
export function cleanUses(raw: unknown) {
  if (!Array.isArray(raw)) throw fail('Send uses as a list: [{ "garment": "lehenga", "section": "SKIRT", "slot": "BORDER" }].');
  if (raw.length > MAX_USES) throw fail(`At most ${MAX_USES} uses for one fabric.`);
  const seen = new Map<string, { garment: string; section: string; slot: string; imageUrls?: string[] }>();
  raw.forEach((u: any, i) => {
    if (!u || typeof u !== 'object') throw fail(`Use ${i + 1} is not an object.`);
    try {
      const v = validatePlacement(u.garment, u.section, u.slot);
      seen.set(`${v.garment}|${v.section}|${v.slot}`, { ...v, imageUrls: cleanPhotos(u.imageUrls) });
    } catch (e) { if (e instanceof TaxonomyError) throw fail(`Use ${i + 1}: ${e.message}`); throw e; }
  });
  return [...seen.values()];
}

/* ---------------- one colour (the boutique's "item") ---------------- */

async function itemOf(db: Db, clientId: string, variantId: string) {
  const v = await db.productVariant.findFirst({ where: { id: variantId, clientId }, select: { id: true, boutiqueRef: true, variantCode: true, colorName: true, product: { select: { id: true, title: true, kind: true, soldBy: true, sellInShop: true } } } });
  if (!v) throw fail('There is no such item in this shop.', 404);
  if (!isMaterial(v.product)) throw fail(`${v.product.title} is a ready-made garment. Uses are for fabrics and materials.`);
  return v;
}
export async function forItem(db: Db, clientId: string, variantId: string) {
  const v = await itemOf(db, clientId, variantId);
  const uses = await db.fabricUse.findMany({ where: { clientId, variantId: v.id }, orderBy: [{ garment: 'asc' }, { section: 'asc' }, { slot: 'asc' }] });
  return { itemCode: v.boutiqueRef ?? v.variantCode, productId: v.product.id, name: v.product.title, colour: v.colorName, uses: uses.map(shape) };
}
/** Add uses to one item. Already there: left as it is, its photos replaced only when this call sends photos. */
export async function addToItem(db: Db, clientId: string, variantId: string, rawUses: unknown, by: string) {
  await assertSellsFabrics(clientId, db);
  await itemOf(db, clientId, variantId);
  const uses = cleanUses(rawUses);
  if (!uses.length) throw fail('Send at least one use.');
  const now = await db.fabricUse.findMany({ where: { variantId }, select: { id: true, garment: true, section: true, slot: true } });
  const byKey = new Map(now.map(u => [`${u.garment}|${u.section}|${u.slot}`, u.id]));
  const fresh = uses.filter(u => !byKey.has(`${u.garment}|${u.section}|${u.slot}`));
  if (now.length + fresh.length > MAX_USES) throw fail(`At most ${MAX_USES} uses for one item.`);
  for (const u of uses) {
    const id = byKey.get(`${u.garment}|${u.section}|${u.slot}`);
    if (!id) await db.fabricUse.create({ data: { clientId, variantId, garment: u.garment, section: u.section, slot: u.slot, imageUrls: u.imageUrls ?? [], createdBy: by } });
    else if (u.imageUrls !== undefined) await db.fabricUse.update({ where: { id }, data: { imageUrls: u.imageUrls } });
  }
  return { added: fresh.length, ...(await forItem(db, clientId, variantId)) };
}
/** The item's uses become exactly this list (an empty list removes them all). */
export async function replaceItem(db: Db, clientId: string, variantId: string, rawUses: unknown, by: string) {
  await assertSellsFabrics(clientId, db);
  await itemOf(db, clientId, variantId);
  const uses = cleanUses(rawUses);
  const keep = new Set(uses.map(u => `${u.garment}|${u.section}|${u.slot}`));
  const now = await db.fabricUse.findMany({ where: { variantId }, select: { id: true, garment: true, section: true, slot: true } });
  const gone = now.filter(u => !keep.has(`${u.garment}|${u.section}|${u.slot}`)).map(u => u.id);
  if (gone.length) await db.fabricUse.deleteMany({ where: { id: { in: gone } } });
  for (const u of uses) await db.fabricUse.upsert({
    where: { variantId_garment_section_slot: { variantId, garment: u.garment, section: u.section, slot: u.slot } },
    create: { clientId, variantId, garment: u.garment, section: u.section, slot: u.slot, imageUrls: u.imageUrls ?? [], createdBy: by },
    update: u.imageUrls !== undefined ? { imageUrls: u.imageUrls } : {}
  });
  return forItem(db, clientId, variantId);
}
/** Change one use: its garment/section/part (only what is sent changes) and/or its photos. */
export async function updateUse(db: Db, clientId: string, variantId: string, useId: string, body: { garment?: unknown; section?: unknown; slot?: unknown; imageUrls?: unknown }) {
  await assertSellsFabrics(clientId, db);
  const u = await db.fabricUse.findFirst({ where: { id: useId, clientId, variantId } });
  if (!u) throw fail('There is no such use on this item.', 404);
  const next = (() => {
    try { return validatePlacement(body.garment !== undefined ? body.garment : u.garment, body.section !== undefined ? body.section : u.section, body.slot !== undefined ? body.slot : u.slot); }
    catch (e: any) { throw fail(e.message); }
  })();
  const photos = cleanPhotos(body.imageUrls);
  if (`${next.garment}|${next.section}|${next.slot}` !== `${u.garment}|${u.section}|${u.slot}`) {
    const clash = await db.fabricUse.findFirst({ where: { variantId, garment: next.garment, section: next.section, slot: next.slot }, select: { id: true } });
    if (clash) throw fail(`This item already has ${placementPath(next.garment, next.section, next.slot)}.`, 409);
  }
  await db.fabricUse.update({ where: { id: u.id }, data: { ...next, ...(photos !== undefined ? { imageUrls: photos } : {}) } });
  return forItem(db, clientId, variantId);
}
export async function removeUse(db: Db, clientId: string, variantId: string, useId: string) {
  await assertSellsFabrics(clientId, db);
  const r = await db.fabricUse.deleteMany({ where: { id: useId, clientId, variantId } });
  if (!r.count) throw fail('There is no such use on this item.', 404);
  return forItem(db, clientId, variantId);
}
export async function removeAll(db: Db, clientId: string, variantId: string) {
  await assertSellsFabrics(clientId, db);
  await itemOf(db, clientId, variantId);
  const r = await db.fabricUse.deleteMany({ where: { clientId, variantId } });
  return { removed: r.count, ...(await forItem(db, clientId, variantId)) };
}

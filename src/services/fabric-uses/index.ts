import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { validatePlacement, placementPath, taxonomyTree, TaxonomyError } from '../../lib/fabric-taxonomy';

/**
 * Fabric placements: what a fabric can be used for (2 Dec 2026, moved from CRM-B into Inventory). "Lehenga / Skirt /
 * Border", "Blouse / Body", "Saree" (anywhere on it). One fabric, many placements.
 *
 * Kept per item (colour/variant), the way CRM-B kept its ItemPlacement rows per item code: a colour's item code can
 * change and a colour can be archived onto its own shelf product, and its placements go with it because they are tied
 * to the colour's id. Erasing the colour erases its placements. Served to CRM-B (the boutique app owns the screens)
 * through the boutique API, and on every item row of GET /items so CRM-B's fabric picker needs no second call.
 *
 * Only written for a shop that sells fabrics (ScaleEzy's switch; linking a boutique turns it on), and only on cloth and
 * materials (a kind, or sold by the metre/kg) -- not on ready-made garments. Garment, section and slot come from the
 * shared list (lib/fabric-taxonomy). Field names follow CRM-B's (garment/section/slot); photos are `imageUrls`, and
 * CRM-B's `image_urls` is read too.
 */

type Db = Prisma.TransactionClient | typeof prisma;
/** CRM-B's own limits (scaleezy_app/placements.py MAX_ROWS / MAX_IMAGES). */
const MAX_PLACEMENTS = 100, MAX_PHOTOS = 10;
export const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export const options = () => taxonomyTree();

async function sellsFabrics(clientId: string, db: Db) {
  const s = await db.clientSettings.findUnique({ where: { clientId }, select: { fabricsOn: true } });
  return !!s?.fabricsOn;
}
export async function assertSellsFabrics(clientId: string, db: Db = prisma) {
  if (!(await sellsFabrics(clientId, db))) throw fail('This shop does not sell fabrics, so fabric placements are not available. ScaleEzy switches fabrics on.', 403);
}

/** Cloth or a material, not a ready-made garment. */
export const isMaterial = (p: { kind: string | null; soldBy: string; sellInShop: boolean }) => !!p.kind || p.soldBy !== 'PIECE' || p.sellInShop === false;

type Row = { id: string; garment: string; section: string; slot: string; imageUrls: string[]; updatedAt: Date };
export const placementView = (u: Row) => ({
  id: u.id, garment: u.garment, section: u.section, slot: u.slot, path: placementPath(u.garment, u.section, u.slot), imageUrls: u.imageUrls, updatedAt: u.updatedAt
});
const ORDER: Prisma.FabricUseOrderByWithRelationInput[] = [{ garment: 'asc' }, { section: 'asc' }, { slot: 'asc' }, { id: 'asc' }];

/** Each item's placements, for many items at once (the item list). */
export async function placementsFor(clientId: string, variantIds: string[], db: Db = prisma) {
  const out = new Map<string, ReturnType<typeof placementView>[]>();
  if (!variantIds.length) return out;
  const rows = await db.fabricUse.findMany({ where: { clientId, variantId: { in: variantIds } }, orderBy: ORDER });
  for (const r of rows) { if (!out.has(r.variantId)) out.set(r.variantId, []); out.get(r.variantId)!.push(placementView(r)); }
  return out;
}

/** Photos: CRM-B sends `image_urls`, we say `imageUrls`; either is read. Absent = leave the photos as they are. */
const photosOf = (u: any) => (u?.imageUrls !== undefined ? u.imageUrls : u?.image_urls);
function cleanPhotos(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  if (!Array.isArray(raw)) throw fail('imageUrls must be a list of https links.');
  const out = [...new Set(raw.map(u => String(u ?? '').trim()).filter(Boolean))];
  if (out.length > MAX_PHOTOS) throw fail(`At most ${MAX_PHOTOS} photos for one placement.`);
  for (const u of out) if (!/^https:\/\/[^\s]{4,2000}$/i.test(u)) throw fail(`"${u.slice(0, 60)}" is not an https link.`);
  return out;
}

/** Each placement checked against the shared list; the same placement twice in one list is kept once (the last). */
export function cleanPlacements(raw: unknown) {
  if (!Array.isArray(raw)) throw fail('Send placements as a list: { "placements": [{ "garment": "lehenga", "section": "SKIRT", "slot": "BORDER" }] }.');
  if (raw.length > MAX_PLACEMENTS) throw fail(`At most ${MAX_PLACEMENTS} placements for one item.`);
  const seen = new Map<string, { garment: string; section: string; slot: string; imageUrls?: string[] }>();
  raw.forEach((u: any, i) => {
    if (!u || typeof u !== 'object' || Array.isArray(u)) throw fail(`Placement ${i + 1} is not an object.`);
    try {
      const v = validatePlacement(u.garment, u.section, u.slot);
      seen.set(`${v.garment}|${v.section}|${v.slot}`, { ...v, imageUrls: cleanPhotos(photosOf(u)) });
    } catch (e) { if (e instanceof TaxonomyError) throw fail(`Placement ${i + 1}: ${e.message}`); throw e; }
  });
  return [...seen.values()];
}

/* ---------------- one colour (the boutique's "item") ---------------- */

async function itemOf(db: Db, clientId: string, variantId: string) {
  const v = await db.productVariant.findFirst({ where: { id: variantId, clientId }, select: { id: true, boutiqueRef: true, variantCode: true, colorName: true, product: { select: { id: true, title: true, kind: true, soldBy: true, sellInShop: true } } } });
  if (!v) throw fail('There is no such item in this shop.', 404);
  return v;
}
async function materialOf(db: Db, clientId: string, variantId: string) {
  const v = await itemOf(db, clientId, variantId);
  if (!isMaterial(v.product)) throw fail(`${v.product.title} is a ready-made garment. Placements are for fabrics and materials.`);
  return v;
}
/** One item's placements. Never refuses a real item: `canPlace` says whether placements may be added to it. */
export async function forItem(db: Db, clientId: string, variantId: string) {
  const v = await itemOf(db, clientId, variantId);
  const [rows, on] = await Promise.all([
    db.fabricUse.findMany({ where: { clientId, variantId: v.id }, orderBy: ORDER }),
    sellsFabrics(clientId, db)
  ]);
  return { itemCode: v.boutiqueRef ?? v.variantCode, name: v.product.title, colour: v.colorName, canPlace: on && isMaterial(v.product), placements: rows.map(placementView) };
}
/** Add placements to one item. One already there is left as it is; its photos are replaced only when this call sends photos. */
export async function addToItem(db: Db, clientId: string, variantId: string, raw: unknown, by: string) {
  await assertSellsFabrics(clientId, db);
  await materialOf(db, clientId, variantId);
  const wanted = cleanPlacements(raw);
  if (!wanted.length) throw fail('Send at least one placement.');
  const now = await db.fabricUse.findMany({ where: { variantId }, select: { id: true, garment: true, section: true, slot: true } });
  const byKey = new Map(now.map(u => [`${u.garment}|${u.section}|${u.slot}`, u.id]));
  const fresh = wanted.filter(u => !byKey.has(`${u.garment}|${u.section}|${u.slot}`));
  if (now.length + fresh.length > MAX_PLACEMENTS) throw fail(`At most ${MAX_PLACEMENTS} placements for one item.`);
  for (const u of wanted) {
    const id = byKey.get(`${u.garment}|${u.section}|${u.slot}`);
    if (id && u.imageUrls !== undefined) await db.fabricUse.update({ where: { id }, data: { imageUrls: u.imageUrls } });
  }
  // Two screens adding the same placement at the same moment: the second finds the first's row (ON CONFLICT DO
  // NOTHING) instead of failing on the unique key, and counts it as not added.
  const made = fresh.length ? await db.fabricUse.createMany({ data: fresh.map(u => ({ clientId, variantId, garment: u.garment, section: u.section, slot: u.slot, imageUrls: u.imageUrls ?? [], createdBy: by })), skipDuplicates: true }) : { count: 0 };
  return { added: made.count, ...(await forItem(db, clientId, variantId)) };
}
/**
 * The item's placements become exactly this list (an empty list removes them all) -- CRM-B's PUT. A placement sent
 * without photos keeps the photos it has; send `imageUrls: []` to clear them.
 */
export async function replaceItem(db: Db, clientId: string, variantId: string, raw: unknown, by: string) {
  await assertSellsFabrics(clientId, db);
  await materialOf(db, clientId, variantId);
  const wanted = cleanPlacements(raw);
  const keep = new Set(wanted.map(u => `${u.garment}|${u.section}|${u.slot}`));
  const now = await db.fabricUse.findMany({ where: { variantId }, select: { id: true, garment: true, section: true, slot: true } });
  const gone = now.filter(u => !keep.has(`${u.garment}|${u.section}|${u.slot}`)).map(u => u.id);
  if (gone.length) await db.fabricUse.deleteMany({ where: { id: { in: gone } } });
  for (const u of wanted) await db.fabricUse.upsert({
    where: { variantId_garment_section_slot: { variantId, garment: u.garment, section: u.section, slot: u.slot } },
    create: { clientId, variantId, garment: u.garment, section: u.section, slot: u.slot, imageUrls: u.imageUrls ?? [], createdBy: by },
    update: u.imageUrls !== undefined ? { imageUrls: u.imageUrls } : {}
  });
  return forItem(db, clientId, variantId);
}
/** Change one placement: its garment/section/slot (only what is sent changes) and/or its photos. */
export async function updateOne(db: Db, clientId: string, variantId: string, placementId: string, body: any) {
  await assertSellsFabrics(clientId, db);
  const u = await db.fabricUse.findFirst({ where: { id: placementId, clientId, variantId } });
  if (!u) throw fail('There is no such placement on this item.', 404);
  const next = (() => {
    try { return validatePlacement(body?.garment !== undefined ? body.garment : u.garment, body?.section !== undefined ? body.section : u.section, body?.slot !== undefined ? body.slot : u.slot); }
    catch (e: any) { throw fail(e.message); }
  })();
  const photos = cleanPhotos(photosOf(body));
  if (`${next.garment}|${next.section}|${next.slot}` !== `${u.garment}|${u.section}|${u.slot}`) {
    const clash = await db.fabricUse.findFirst({ where: { variantId, garment: next.garment, section: next.section, slot: next.slot }, select: { id: true } });
    if (clash) throw fail(`This item already has ${placementPath(next.garment, next.section, next.slot)}.`, 409);
  }
  await db.fabricUse.update({ where: { id: u.id }, data: { ...next, ...(photos !== undefined ? { imageUrls: photos } : {}) } });
  return forItem(db, clientId, variantId);
}
export async function removeOne(db: Db, clientId: string, variantId: string, placementId: string) {
  await assertSellsFabrics(clientId, db);
  const r = await db.fabricUse.deleteMany({ where: { id: placementId, clientId, variantId } });
  if (!r.count) throw fail('There is no such placement on this item.', 404);
  return forItem(db, clientId, variantId);
}
export async function removeAll(db: Db, clientId: string, variantId: string) {
  await assertSellsFabrics(clientId, db);
  await itemOf(db, clientId, variantId);
  const r = await db.fabricUse.deleteMany({ where: { clientId, variantId } });
  return { removed: r.count, ...(await forItem(db, clientId, variantId)) };
}

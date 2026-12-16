/**
 * Each shop's own fabric word lists (16 Dec 2026, owner: "they also can add custom things, all through APIs"; "a
 * ready-made word it never uses can be hidden").
 *
 * The words live in the shop's Settings -> Catalogue lists (client_catalog_items), so Inventory's Settings screen and
 * the boutique API work on the same rows:
 *   - a shop that sells fabric is given the ready-made words once (lib/fabric-details.ts), never a word it already
 *     has in its own spelling ("Silk" stands for Pure silk, and is marked so);
 *   - it can add its own words, rename them, and remove them;
 *   - a ready-made word is never removed, only switched off (isActive false), so it can always come back.
 * An item keeps its words: a shop word is stored with its label, so renaming or removing it later loses nothing.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { KIND_KEYS } from '../../lib/units';
import {
  DETAILS, KIND_TYPE, KIND_TYPES, readyMade, readyMadeOnly, squash, detailOptions,
  type ListFor, type Option
} from '../../lib/fabric-details';

type Db = typeof prisma | any;
type Row = { id: string; type: string; value: string; label: string; category: string | null; metadata: any; isActive: boolean; sortOrder: number };
export class WordError extends Error { constructor(message: string, public statusCode = 400) { super(message); } }

const TYPES = [...new Set(readyMade().map(r => r.type))];
const readyByKey = new Map(readyMade().map(r => [`${r.type}|${r.category ?? ''}`, r.words]));
const metaOf = (r: Row) => (r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? r.metadata : {}) as Record<string, any>;
/** The ready-made word a row is, or stands for (a shop's own "Silk" stands for PURE_SILK). */
const standsFor = (r: Row) => metaOf(r).readyMade ?? metaOf(r).sameAs ?? null;

const fabricsOn = async (clientId: string, db: Db = prisma) =>
  (await db.clientSettings.findUnique({ where: { clientId }, select: { fabricsOn: true } }))?.fabricsOn === true;

const given = new Set<string>();   // shops given their lists since this server started (the work is idempotent anyway)

/**
 * Give a fabric shop the ready-made words it does not have yet. Safe to call on every read: a word the shop already
 * has (same key, or its own spelling of it) is left alone, and a switched-off word stays off -- it is never added again.
 */
const running = new Map<string, Promise<void>>();
export async function ensureLists(clientId: string, db: Db = prisma) {
  if (given.has(clientId)) return;
  // Two requests at once give the words once: the second waits for the first. Across servers, the lock below does it
  // (the table's unique key does not, as an empty category never counts as equal in Postgres).
  if (!running.has(clientId)) running.set(clientId, prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`fabric-lists|${clientId}`}))::text`;
    await giveLists(clientId, tx);
  }, { timeout: 30_000 }).finally(() => running.delete(clientId)));
  await running.get(clientId);
}
async function giveLists(clientId: string, db: Db) {
  if (given.has(clientId) || !(await fabricsOn(clientId, db))) return;
  const rows: Row[] = await db.clientCatalogItem.findMany({ where: { clientId, type: { in: TYPES } } });
  const create: any[] = [], mark: { id: string; meta: any }[] = [];
  for (const { type, category, words } of readyMade()) {
    const mine = rows.filter(r => r.type === type && (r.category ?? null) === category);
    let order = mine.reduce((m, r) => Math.max(m, r.sortOrder), 0);
    for (const w of words) {
      if (mine.some(r => standsFor(r) === w.key)) continue;
      // A word the shop already has under our own key (its starting list has KANCHIPURAM): linked, with its group.
      const sameKey = mine.find(r => r.value === w.key);
      if (sameKey) { const meta = { ...metaOf(sameKey), sameAs: w.key, ...(w.group ? { group: w.group } : {}) }; mark.push({ id: sameKey.id, meta }); (sameKey as any).metadata = meta; continue; }
      const names = [w.key, w.label, ...(w.aka ?? [])].map(squash);
      const same = mine.find(r => !standsFor(r) && (names.includes(squash(r.label)) || names.includes(squash(r.value))));
      if (same) { const meta = { ...metaOf(same), sameAs: w.key, ...(w.group ? { group: w.group } : {}) }; mark.push({ id: same.id, meta }); (same as any).metadata = meta; continue; }
      order += 10;
      create.push({ clientId, type, category, value: w.key, label: w.label, isSystem: true, isActive: true, sortOrder: order, metadata: { readyMade: w.key, ...(w.group ? { group: w.group } : {}) } });
    }
  }
  if (create.length) await db.clientCatalogItem.createMany({ data: create, skipDuplicates: true });
  for (const m of mark) await db.clientCatalogItem.update({ where: { id: m.id }, data: { metadata: m.meta } });
  given.add(clientId);
}

/** The shop's lists, hidden words included (marked), for matching words and showing labels. */
export async function listsFor(clientId: string, db: Db = prisma): Promise<ListFor> {
  const rows: Row[] = await db.clientCatalogItem.findMany({ where: { clientId, type: { in: TYPES } }, orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }] });
  const by = new Map<string, Option[]>();
  for (const r of rows) {
    const key = `${r.type}|${r.category ?? ''}`;
    const ready = (readyByKey.get(key) ?? []).find(w => w.key === (standsFor(r) ?? r.value));
    const opt: Option = {
      key: r.value, label: r.label,
      ...(ready ? { aka: [ready.key, ready.label, ...(ready.aka ?? [])].filter(a => squash(a) !== squash(r.label)) } : {}),
      ...(metaOf(r).group ? { group: metaOf(r).group } : ready?.group ? { group: ready.group } : {}),
      // own: a word only this shop has. A word from its starting list that is one of ours (KANCHIPURAM) is not.
      ...(metaOf(r).readyMade || ready ? {} : { own: true }),
      ...(r.isActive ? {} : { hidden: true })
    };
    by.set(key, [...(by.get(key) ?? []), opt]);
  }
  // A shop with no list of this kind yet (fabrics off, or nothing given yet) still matches the ready-made words.
  return (type, category) => by.get(`${type}|${category ?? ''}`) ?? readyMadeOnly(type, category);
}

/** The pickers' lists for this shop: kind types and the 17 details. `all` adds the switched-off words, marked. */
export async function options(clientId: string, all = false, db: Db = prisma) {
  await ensureLists(clientId, db);
  return detailOptions(await listsFor(clientId, db), KIND_KEYS, all);
}

/* ── Words a shop adds, renames, switches off, removes (boutique API; Inventory uses /catalog/items) ─────────── */

/** "border" -> BORDER; "kindType" + kind BORDER -> KIND_TYPE / BORDER. A refusal in words otherwise. */
function listOf(input: { list?: unknown; kind?: unknown }) {
  const list = String(input.list ?? '').trim();
  if (list === 'kindType') {
    const kind = String(input.kind ?? '').trim().toUpperCase();
    if (!KIND_KEYS.includes(kind)) throw new WordError(`Give the kind the type is for, one of ${KIND_KEYS.join(', ')}.`);
    return { type: KIND_TYPE, category: kind, name: `${kind.toLowerCase().replace(/_/g, ' ')} types` };
  }
  const f = Object.prototype.hasOwnProperty.call(DETAILS, list) ? DETAILS[list] : undefined;
  if (!f?.type) throw new WordError(`"${list.slice(0, 40)}" is not a list. Use kindType (with kind) or ${Object.keys(DETAILS).filter(k => DETAILS[k].type).join(', ')}.`);
  return { type: f.type, category: null as string | null, name: f.label.toLowerCase() };
}
const labelIn = (v: unknown) => {
  const label = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!label || label.length > 60) throw new WordError('Give the word, up to 60 letters.');
  return label;
};

async function mustSell(clientId: string, db: Db) {
  if (!(await fabricsOn(clientId, db))) throw new WordError('This shop does not sell fabric, so it has no fabric lists.', 409);
  await ensureLists(clientId, db);
}

export async function addWord(db: Db, clientId: string, input: { list?: unknown; kind?: unknown; label?: unknown }) {
  await mustSell(clientId, db);
  const L = listOf(input), label = labelIn(input.label);
  const words = (await listsFor(clientId, db))(L.type, L.category);
  const same = words.find(w => [w.key, w.label, ...(w.aka ?? [])].some(a => squash(a) === squash(label)));
  if (same) throw new WordError(same.hidden ? `"${same.label}" is already in the ${L.name}, switched off. Switch it on instead.` : `"${same.label}" is already in the ${L.name}.`, 409);
  const base = label.toUpperCase().normalize('NFKD').replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 50) || 'WORD';
  let value = base;
  for (let i = 2; words.some(w => w.key === value) || KIND_TYPES[L.category ?? '']?.some(w => w.key === value) || value === 'OTHER'; i++) value = `${base}_${i}`;
  const last = await db.clientCatalogItem.aggregate({ where: { clientId, type: L.type, category: L.category }, _max: { sortOrder: true } });
  const row = await db.clientCatalogItem.create({ data: { clientId, type: L.type, category: L.category, value, label, isSystem: false, isActive: true, sortOrder: (last._max.sortOrder ?? 0) + 10 } });
  return { key: row.value, label: row.label, own: true };
}

async function rowOf(db: Db, clientId: string, L: { type: string; category: string | null; name: string }, key: unknown) {
  const k = String(key ?? '').trim();
  const row = k ? await db.clientCatalogItem.findFirst({ where: { clientId, type: L.type, category: L.category, value: k } }) : null;
  if (!row) throw new WordError(`"${k.slice(0, 40)}" is not in the ${L.name}.`, 404);
  return row as Row;
}

/** Rename a word (the shop's own or a ready-made one), or switch it off / on with hidden. */
export async function changeWord(db: Db, clientId: string, input: { list?: unknown; kind?: unknown; key?: unknown; label?: unknown; hidden?: unknown }) {
  await mustSell(clientId, db);
  const L = listOf(input), row = await rowOf(db, clientId, L, input.key);
  if (input.hidden !== undefined && typeof input.hidden !== 'boolean') throw new WordError('"hidden" is true or false.');
  const data: any = {};
  if (input.label !== undefined) {
    const label = labelIn(input.label);
    const words = (await listsFor(clientId, db))(L.type, L.category).filter(w => w.key !== row.value);
    const same = words.find(w => [w.label, ...(w.aka ?? [])].some(a => squash(a) === squash(label)));
    if (same) throw new WordError(`"${same.label}" is already in the ${L.name}.`, 409);
    data.label = label;
  }
  if (typeof input.hidden === 'boolean') data.isActive = !input.hidden;
  if (!Object.keys(data).length) throw new WordError('Send a new label, or hidden true / false.');
  const now = await db.clientCatalogItem.update({ where: { id: row.id }, data });
  return { key: now.value, label: now.label, ...(metaOf(now).readyMade ? {} : { own: true }), ...(now.isActive ? {} : { hidden: true }) };
}

/** Remove one of the shop's own words. A ready-made word is switched off instead, so it can come back. */
export async function removeWord(db: Db, clientId: string, input: { list?: unknown; kind?: unknown; key?: unknown }) {
  await mustSell(clientId, db);
  const L = listOf(input), row = await rowOf(db, clientId, L, input.key);
  if (metaOf(row).readyMade) throw new WordError(`"${row.label}" is a ready-made word, so it is not removed. Switch it off instead (hidden: true).`, 409);
  // Items that say this word keep it under its latest name (they were saved with the name it had then).
  const detail = L.type === KIND_TYPE ? null : Object.keys(DETAILS).find(k => DETAILS[k].type === L.type)!;
  const using: any[] = await db.product.findMany({
    where: L.type === KIND_TYPE ? { clientId, kind: L.category, kindType: { path: ['key'], equals: row.value } } : { clientId, fabricDetails: { path: [detail!], not: Prisma.DbNull } },
    select: { id: true, kindType: true, fabricDetails: true }
  });
  const named = (c: any) => (c && typeof c === 'object' && c.key === row.value ? { ...c, text: row.label } : c);
  for (const p of using) {
    if (L.type === KIND_TYPE) { await db.product.update({ where: { id: p.id }, data: { kindType: named(p.kindType) } }); continue; }
    const v = (p.fabricDetails as any)?.[detail!];
    const next = Array.isArray(v) ? v.map(named) : named(v);
    if (JSON.stringify(next) !== JSON.stringify(v)) await db.product.update({ where: { id: p.id }, data: { fabricDetails: { ...(p.fabricDetails as any), [detail!]: next } } });
  }
  await db.clientCatalogItem.delete({ where: { id: row.id } });
  return { key: row.value, label: row.label, removed: true };
}

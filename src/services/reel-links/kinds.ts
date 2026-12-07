/**
 * Kinds of piece for reel links (7 Dec 2026): the shop's OWN lists in Settings -> Catalogue -- Craft / work, Occasions,
 * Saree types, Fabrics, Dress types, Patterns, Borders, Blouse, Categories, Product types.
 *
 * Two uses: the reel editor narrows its picker to one value ("Occasion: Wedding"), and a reel link can be "everything of
 * one kind" -- it keeps only the rule, and the page works out its pieces each time it is opened, so a new wedding saree
 * appears on the link by itself.
 *
 * The lists are read live, so a craft the owner adds in Settings is offered here at once and one switched off is gone.
 * A product holds the entry's LABEL as the form wrote it (sometimes the value), so both are matched, ignoring case --
 * the same rule as catalog-usage.service, which once counted every colour as unused for matching the value alone.
 */
import { Prisma, ProductCategory, ProductType } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { ELIGIBLE_PRODUCT } from '../storefront-catalogue.service';
import { literal } from '../../utils/likeText';

type KindDef = { type: string; label: string; field: string; array?: boolean; enumOf?: Record<string, string> };

/** In the order the editor shows them: what a shop most often makes a reel about first. */
export const KINDS: KindDef[] = [
  { type: 'OCCASION', label: 'Occasion', field: 'occasions', array: true },
  { type: 'DESIGN_TYPE', label: 'Craft / work', field: 'craft' },
  { type: 'WEAVE', label: 'Saree type', field: 'weave' },
  { type: 'MATERIAL', label: 'Fabric', field: 'fabric' },
  { type: 'DRESS_TYPE', label: 'Dress type', field: 'dressType' },
  { type: 'PATTERN', label: 'Pattern', field: 'pattern' },
  { type: 'BORDER', label: 'Border', field: 'border' },
  { type: 'BLOUSE', label: 'Blouse', field: 'blouse' },
  { type: 'CATEGORY', label: 'Category', field: 'category', enumOf: ProductCategory },
  { type: 'PRODUCT_TYPE', label: 'Product type', field: 'productType', enumOf: ProductType }
];
const byType = new Map(KINDS.map(k => [k.type, k]));
export const kindLabelOf = (type: string | null | undefined) => (type ? byType.get(type)?.label ?? null : null);

export type Kind = { type: string; value: string; label: string };

const lower = (s: unknown) => (typeof s === 'string' ? s.trim().toLowerCase() : '');

/**
 * Products of this kind, as a Prisma condition: the entry's label or value, ignoring case. Always one AND, so it can be
 * spread beside another condition (the picker's search box has an OR of its own) without either overwriting the other.
 */
export function kindWhere(k: Kind): Prisma.ProductWhereInput {
  return { AND: [kindCondition(k)] };
}

function kindCondition(k: Kind): Prisma.ProductWhereInput {
  const def = byType.get(k.type);
  if (!def) return { id: '__no_such_kind__' };
  const words = [...new Set([k.label, k.value].map(s => (s ?? '').trim()).filter(Boolean))];
  if (def.enumOf) {
    const members = Object.values(def.enumOf);
    const hit = members.filter(m => words.some(w => w.toLowerCase() === m.toLowerCase()));
    return hit.length ? { [def.field]: { in: hit } } as any : { id: '__no_such_kind__' };
  }
  if (def.array) {
    // No case-insensitive "has" for a text[]: the spellings a shop really stores (as typed, all lower, Title Case).
    const title = (w: string) => w.replace(/\b\w/g, c => c.toUpperCase());
    const spellings = [...new Set(words.flatMap(w => [w, w.toLowerCase(), title(w.toLowerCase())]))];
    return { [def.field]: { hasSome: spellings } } as any;
  }
  // `equals` with mode insensitive is an unescaped ILIKE in Prisma: literal() keeps "%" and "_" as themselves.
  return { OR: words.map(w => ({ [def.field]: { equals: literal(w), mode: 'insensitive' } })) } as any;
}

/**
 * The editor's kinds: each Settings list that has entries, each entry with how many pieces a shopper could see have it.
 * Entries with none are listed too (greyed on the screen), so the owner sees the whole list they keep.
 */
export async function kindOptions(clientId: string) {
  const [entries, products] = await Promise.all([
    prisma.clientCatalogItem.findMany({
      where: { clientId, isActive: true, type: { in: KINDS.map(k => k.type) } },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
      select: { type: true, value: true, label: true }
    }),
    prisma.product.findMany({
      where: { clientId, ...ELIGIBLE_PRODUCT },
      select: { category: true, productType: true, dressType: true, fabric: true, craft: true, weave: true, pattern: true, border: true, blouse: true, occasions: true }
    })
  ]);
  const counts = new Map<string, Map<string, number>>();
  for (const def of KINDS) {
    const m = new Map<string, number>();
    for (const p of products as any[]) {
      const v = p[def.field];
      for (const w of def.array ? (Array.isArray(v) ? v : []) : [v]) {
        const key = lower(w);
        if (key) m.set(key, (m.get(key) ?? 0) + 1);
      }
    }
    counts.set(def.type, m);
  }
  const out: { type: string; label: string; values: { value: string; label: string; count: number }[] }[] = [];
  for (const def of KINDS) {
    const mine = entries.filter(e => e.type === def.type);
    if (!mine.length) continue;
    const m = counts.get(def.type)!;
    // A product carrying both spellings of one entry is still one product: the larger count, never the sum.
    const values = mine.map(e => ({ value: e.value, label: e.label, count: Math.max(m.get(lower(e.label)) ?? 0, m.get(lower(e.value)) ?? 0) }));
    // Two entries with the same label (one per category scope): shown once.
    const seen = new Set<string>();
    out.push({ type: def.type, label: def.label, values: values.filter(v => (seen.has(lower(v.label)) ? false : (seen.add(lower(v.label)), true))) });
  }
  return out;
}

/** A kind the shop sent: one of its own active Settings entries, in that entry's own spelling. Null when it is not. */
export async function checkKind(clientId: string, raw: unknown): Promise<Kind | null> {
  const type = typeof (raw as any)?.type === 'string' ? (raw as any).type.trim().toUpperCase() : '';
  const value = typeof (raw as any)?.value === 'string' ? (raw as any).value.trim() : '';
  if (!byType.has(type) || !value || value.length > 120) return null;
  const entry = await prisma.clientCatalogItem.findFirst({
    where: { clientId, type, isActive: true, OR: [{ value: { equals: literal(value), mode: 'insensitive' } }, { label: { equals: literal(value), mode: 'insensitive' } }] },
    select: { value: true, label: true }
  });
  return entry ? { type, value: entry.value, label: entry.label } : null;
}

/** The shop's pieces of one kind, newest first: product ids (the page orders them in stock first). */
export async function piecesOfKind(clientId: string, k: Kind, take: number) {
  const rows = await prisma.product.findMany({
    where: { clientId, ...ELIGIBLE_PRODUCT, ...kindWhere(k) },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    take,
    select: { id: true, productCode: true }
  });
  return rows;
}

export async function countOfKind(clientId: string, k: Kind) {
  return prisma.product.count({ where: { clientId, ...ELIGIBLE_PRODUCT, ...kindWhere(k) } });
}

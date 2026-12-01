/*
 * The shop's filters (1 Dec 2026, owner: "filters on the side like Myntra ... do the best filters, check every
 * filter, sort, every scenario").
 *
 *   - Several choices in a group: Silk OR Cotton. Every group must hold: (Silk or Cotton) AND Red AND under 5,000.
 *   - Groups: kind (dressType), fabric, made (craft), saree type (weave), pattern, occasion, colour -- the last four
 *     from "More about it" (30 Nov) and the colour rows, which shoppers ask for first.
 *   - Live counts: next to every choice, how many pieces the shopper would see if they picked it, given everything
 *     else they have picked (the group's own other choices left out, since those are OR). A choice that would give
 *     nothing shows 0 and can be told apart before it is pressed -- no dead ends.
 *
 * In the address as comma lists (?fabric=Silk,Cotton), so a filtered page can still be sent to someone; an old link
 * with one value is a list of one.
 *
 * Counts come from a small per-shop index held for a minute (the facets' own rule for which products count), so a
 * shopper ticking boxes costs no extra database work. The product LIST itself is still filtered by the database.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { ELIGIBLE_PRODUCT } from '../storefront-catalogue.service';
import { literal } from '../../utils/likeText';

export const GROUPS = ['dressType', 'fabric', 'craft', 'weave', 'pattern', 'occasion', 'colour'] as const;
export type Group = typeof GROUPS[number];
export type Chosen = Partial<Record<Group, string[]>>;

const MAX_PER_GROUP = 20;
const MAX_LEN = 60;

/** From the address: "Silk, Cotton" -> ['Silk', 'Cotton']; trimmed, de-duplicated, bounded. */
export function listFrom(v: unknown): string[] | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of v.split(',')) {
    const s = raw.trim().slice(0, MAX_LEN);
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
    if (out.length >= MAX_PER_GROUP) break;
  }
  return out.length ? out : undefined;
}

export function chosenFrom(query: Record<string, unknown>): Chosen {
  const c: Chosen = {};
  for (const g of GROUPS) {
    const l = listFrom(query[g]);
    if (l) c[g] = l;
  }
  return c;
}

const anyOf = (field: 'dressType' | 'fabric' | 'craft' | 'weave' | 'pattern', list: string[]): Prisma.ProductWhereInput =>
  ({ OR: list.map(v => ({ [field]: { equals: literal(v), mode: 'insensitive' } })) });

/** The database's half: one AND entry per group that has choices. */
export function whereFor(c: Chosen): Prisma.ProductWhereInput[] {
  const out: Prisma.ProductWhereInput[] = [];
  for (const f of ['dressType', 'fabric', 'craft', 'weave', 'pattern'] as const) if (c[f]?.length) out.push(anyOf(f, c[f]!));
  if (c.occasion?.length) {
    // The shop offers its own words exactly as stored (facets), so an exact match is the match.
    out.push({ occasions: { hasSome: c.occasion } });
  }
  if (c.colour?.length) {
    out.push({ variants: { some: { OR: c.colour.map(v => ({ colorName: { equals: literal(v), mode: 'insensitive' } })) } } });
  }
  return out;
}

// ---- the counts --------------------------------------------------------------------------------------------

type Row = {
  category: string; q: string;
  dressType: string; fabric: string; craft: string; weave: string; pattern: string;
  occasion: string[]; colour: string[];
  prices: number[];   // what a shopper reads, per variant (per metre for cloth)
};
const TTL_MS = 60_000;
const cache = new Map<string, { at: number; rows: Row[]; occasionCase: Map<string, string> }>();
const low = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

async function indexFor(clientId: string, scope: { locationIds: string[]; hideOutOfStock: boolean }) {
  const key = `${clientId}|${[...scope.locationIds].sort().join(',')}|${scope.hideOutOfStock}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  const where: any = { ...ELIGIBLE_PRODUCT, clientId };
  if (scope.hideOutOfStock && scope.locationIds.length) {
    where.variants = { some: { stocks: { some: { locationId: { in: scope.locationIds }, quantity: { gt: 0 } } } } };
  }
  const found = await prisma.product.findMany({
    where,
    select: {
      category: true, title: true, productCode: true, brand: true, soldBy: true, basePrice: true,
      dressType: true, fabric: true, craft: true, weave: true, pattern: true, occasions: true,
      variants: { select: { colorName: true, sellingPrice: true } }
    }
  });
  const occasionCase = new Map<string, string>();
  const rows: Row[] = found.map(p => {
    const f = p.soldBy === 'METRE' ? 100 : p.soldBy === 'KILOGRAM' ? 1000 : 1;
    const base = Number(p.basePrice);
    const vs = p.variants.length ? p.variants : [{ colorName: null, sellingPrice: null }];
    for (const o of p.occasions ?? []) if (o.trim() && !occasionCase.has(low(o))) occasionCase.set(low(o), o.trim());
    return {
      category: String(p.category),
      q: [p.title, p.productCode, p.brand, p.fabric, p.craft, p.dressType, ...p.variants.map(v => v.colorName)].map(low).join(' '),
      dressType: low(p.dressType), fabric: low(p.fabric), craft: low(p.craft), weave: low(p.weave), pattern: low(p.pattern),
      occasion: (p.occasions ?? []).map(low).filter(Boolean),
      colour: [...new Set(p.variants.map(v => low(v.colorName)).filter(Boolean))],
      prices: vs.map(v => (v.sellingPrice != null ? Number(v.sellingPrice) : base) * f)
    };
  });
  const value = { at: Date.now(), rows, occasionCase };
  cache.set(key, value);
  return value;
}

export function forgetFilterIndex(clientId: string) {
  for (const key of cache.keys()) if (key.startsWith(`${clientId}|`)) cache.delete(key);
}

const has = (row: Row, g: Group, want: Set<string>) => {
  const v = row[g];
  return Array.isArray(v) ? v.some(x => want.has(x)) : want.has(v);
};

/**
 * For each group: value -> how many pieces, with every OTHER group (and the search, category and price) applied.
 * Plus `total`: everything applied.
 */
export async function countsFor(
  clientId: string,
  scope: { locationIds: string[]; hideOutOfStock: boolean },
  c: Chosen,
  rest: { q?: string; category?: string; minPrice?: number; maxPrice?: number }
): Promise<{ total: number; groups: Record<Group, Record<string, number>> }> {
  const { rows } = await indexFor(clientId, scope);
  const q = low(rest.q);
  const base = rows.filter(r =>
    (!rest.category || r.category === rest.category)
    && (!q || r.q.includes(q))
    && (rest.minPrice == null && rest.maxPrice == null
      || r.prices.some(x => (rest.minPrice == null || x >= rest.minPrice) && (rest.maxPrice == null || x <= rest.maxPrice))));
  const wants = Object.fromEntries(GROUPS.map(g => [g, new Set((c[g] ?? []).map(low))])) as Record<Group, Set<string>>;
  const passes = (r: Row, skip?: Group) => GROUPS.every(g => g === skip || !wants[g].size || has(r, g, wants[g]));
  const groups = {} as Record<Group, Record<string, number>>;
  for (const g of GROUPS) {
    const counts: Record<string, number> = {};
    for (const r of base) {
      if (!passes(r, g)) continue;
      const v = r[g];
      for (const x of Array.isArray(v) ? v : [v]) if (x) counts[x] = (counts[x] ?? 0) + 1;
    }
    groups[g] = counts;
  }
  return { total: base.filter(r => passes(r)).length, groups };
}

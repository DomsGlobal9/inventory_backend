import { z } from 'zod';

/** What a page of a Console list is asked for by. Without `page` a list answers whole, as the old Console expects. */
export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(100_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().max(120).default(''),
  show: z.string().trim().max(30).default('all')
});
export type PageAsk = { page: number; pageSize: number; q: string; show: string };
export type PageMeta = { page: number; pageSize: number; total: number; totalPages: number; counts?: Record<string, number> };

/** The page asked for, or the last one there is: a list that got shorter never shows an empty page. */
export function metaOf(ask: PageAsk, total: number, counts?: Record<string, number>): PageMeta {
  const totalPages = Math.max(1, Math.ceil(total / ask.pageSize));
  return { page: Math.min(ask.page, totalPages), pageSize: ask.pageSize, total, totalPages, ...(counts ? { counts } : {}) };
}
export const skipOf = (meta: PageMeta) => (meta.page - 1) * meta.pageSize;

/** A page of a list already in hand (one line per shop, never more than there are shops). */
export function cut<T>(rows: T[], ask: PageAsk, counts?: Record<string, number>) {
  const meta = metaOf(ask, rows.length, counts);
  return { rows: rows.slice(skipOf(meta), skipOf(meta) + meta.pageSize), meta };
}

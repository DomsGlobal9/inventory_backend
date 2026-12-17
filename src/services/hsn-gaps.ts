/**
 * Products with no HSN code or no GST rate (owner, 17 Dec 2026).
 *
 * A shop that registers for GST after adding its products has bills that quietly show no tax on those products, because
 * an untaxed line is recorded with no GST (freezeTaxForLine). Right after the registration is saved, Settings lists
 * them here with the usual code suggested (suggestHsn: silk 5007, cotton 5208, a lehenga 6204), and the owner saves
 * them in one press. The suggestion is only filled in the boxes: nothing is written until the owner presses Save, the
 * same bargain suggestHsn was written for.
 *
 * Services (the boutique's) and products in the bin are left out. Saving goes through productService.updateProduct, so
 * each product gets the same checks as its Edit form.
 */
import { prisma } from '../lib/prisma';
import { suggestHsn } from './pricing/hsn';
import { productService } from './product.service';
import { HttpError } from '../utils/httpError';

const LIMIT = 200;
const HSN = /^\d{4}$|^\d{6}$|^\d{8}$/;
const RATES = new Set([0, 500, 1800, 4000]);

const gapWhere = (clientId: string) => ({
  clientId, trashedAt: null, isService: false,
  OR: [{ hsnCode: null }, { hsnCode: '' }, { taxRateBps: null }],
});

export async function hsnGaps(clientId: string) {
  const [count, rows] = await Promise.all([
    prisma.product.count({ where: gapWhere(clientId) }),
    prisma.product.findMany({
      where: gapWhere(clientId), take: LIMIT, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, title: true, productCode: true, dressType: true, fabric: true, productType: true, soldBy: true, hsnCode: true, taxRateBps: true, taxSlabbed: true },
    }),
  ]);
  return {
    count,
    items: rows.map(p => {
      // No fabric typed: the name decides the material ("Kanchi Silk Saree" is silk, 5007, not the cotton default). Only a
      // suggestion in a box the owner checks, never saved by itself.
      const s = suggestHsn({ dressType: p.dressType, fabric: p.fabric || p.title, productType: p.productType, title: p.title })
        // Cloth sold by the metre with nothing typed about it is still fabric.
        ?? (p.soldBy && p.soldBy !== 'PIECE' ? suggestHsn({ dressType: 'fabric', fabric: p.fabric }) : null);
      return {
        id: p.id, title: p.title, productCode: p.productCode,
        hsnCode: p.hsnCode || null, taxRateBps: p.taxRateBps, taxSlabbed: p.taxSlabbed,
        suggested: s ? { hsnCode: s.hsnCode, taxRateBps: s.taxRateBps, taxSlabbed: s.taxSlabbed, because: s.because } : null,
      };
    }),
  };
}

/** Saves the codes (and rates) the owner confirmed. Each item: { id, hsnCode, taxRateBps?, taxSlabbed? }. */
export async function saveHsnGaps(clientId: string, body: unknown) {
  const items = (body as any)?.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > LIMIT) throw new HttpError(400, `Send 1 to ${LIMIT} products to save.`);
  const clean = items.map((it: any) => {
    const hsnCode = String(it?.hsnCode ?? '').trim();
    if (!HSN.test(hsnCode)) throw new HttpError(400, `An HSN code is 4, 6 or 8 digits. Check "${hsnCode || 'empty'}".`);
    const out: Record<string, unknown> = { hsnCode };
    if (it?.taxRateBps !== undefined && it?.taxRateBps !== null) {
      const r = Number(it.taxRateBps);
      if (!RATES.has(r)) throw new HttpError(400, 'Choose a GST rate of 0%, 5%, 18% or 40%.');
      out.taxRateBps = r;
      out.taxSlabbed = it?.taxSlabbed === true;
    }
    return { id: String(it?.id ?? ''), data: out };
  });
  const mine = await prisma.product.findMany({ where: { clientId, id: { in: clean.map(c => c.id) }, trashedAt: null }, select: { id: true, title: true } });
  const known = new Map(mine.map(p => [p.id, p.title]));
  const missing = clean.find(c => !known.has(c.id));
  if (missing) throw new HttpError(404, 'One of these products is no longer here. Close this and open it again.');

  let saved = 0;
  const failed: { id: string; title: string; reason: string }[] = [];
  for (const c of clean) {
    try { await productService.updateProduct(c.id, clientId, c.data); saved++; }
    catch (e: any) { failed.push({ id: c.id, title: known.get(c.id) ?? '', reason: e?.statusCode && e.statusCode < 500 ? e.message : 'It could not be saved. Try again.' }); }
  }
  const left = await prisma.product.count({ where: gapWhere(clientId) });
  return { saved, failed, left };
}

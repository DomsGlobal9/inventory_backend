/**
 * A new price in a sheet for products already here (28 Dec 2026, found on the live site: 899 to 949 said "Nothing to
 * change"). Checks what a CUSTOMER PAYS for every piece, the product's own price, and that nothing else moves.
 * LOCAL DATABASE ONLY; its throwaway shop is removed at the end.
 */
import { prisma } from '../lib/prisma';
import { productImportService } from '../services/product-import.service';
import { makeThrowawayShop } from './lib/throwaway-shop';

let good = 0, bad = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? good++ : bad++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${n}${ok ? '' : ' -> ' + JSON.stringify(d)?.slice(0, 600)}`); };

async function main() {
  const shop = await makeThrowawayShop('ImpPrice');
  const C = shop.clientId, P = ['*'];
  let n = 1;
  const old = (sku: string, size: string, price: number, r: any = {}) => ({ rowNumber: ++n, category: 'MEN', productKey: 'shirt', title: 'Shirt', sku, size, color: 'Blue', basePrice: price, autoKey: true, ...r });
  const plan = (rows: any[]) => productImportService.plan(C, rows, P);
  const apply = async (rows: any[]) => { const p = await plan(rows); if (!p.canApply) throw new Error(JSON.stringify(p.errors)); await productImportService.apply(C, rows, P, undefined as any, p.fingerprint); return p; };
  const says = (p: any, re: RegExp) => [...p.errors, ...p.warnings].some((e: any) => re.test(e.message));
  const now = async (code = 'T-M') => {
    const v = (await prisma.productVariant.findFirst({ where: { clientId: C, sku: code } }))!;
    const p = (await prisma.product.findUnique({ where: { id: v.productId }, include: { variants: true } }))!;
    return { base: Number(p.basePrice), ...Object.fromEntries(p.variants.map(x => [x.sku.replace('T-', ''), Number(x.sellingPrice ?? p.basePrice)])) } as any;
  };
  const same = (x: any, y: any) => Object.keys(y).every(k => x[k] === y[k]) && Object.keys(x).length === Object.keys(y).length;
  /** Our own download, as the browser reads it back. */
  const download = async () => (await productImportService.exportRows(C)).rows.filter((r: any) => r.Title === 'Shirt').map((r: any) => ({
    rowNumber: ++n, productCode: r.ProductCode, title: r.Title, category: r.Category, sku: r.SKU, size: r.Size || undefined, color: r.Color || undefined,
    basePrice: Number(r.BasePrice), sellingPrice: r.SellingPrice === '' ? undefined : Number(r.SellingPrice), costPrice: r.CostPrice === '' ? undefined : Number(r.CostPrice), reorderLevel: r.ReorderLevel === '' ? undefined : Number(r.ReorderLevel)
  }));
  try {
    await apply([old('T-M', 'M', 899), old('T-L', 'L', 899), old('T-XL', 'XL', 1199, { sellingPrice: 1199 })]);
    check('first time', same(await now(), { base: 899, M: 899, L: 899, XL: 1199 }), await now());

    // ── Another software's sheet ──
    let p = await plan([old('T-M', 'M', 899), old('T-L', 'L', 899), old('T-XL', 'XL', 1199)]);
    check('the same sheet again: nothing changes, nothing said about prices', p.summary.updatedVariants === 0 && !says(p, /price of/), p);
    p = await apply([old('T-M', 'M', 949)]);
    check('one piece at a new price: said before it is made', p.summary.updatedVariants === 1 && says(p, /price of 1 piece changes: "Shirt", ₹899 to ₹949/), p);
    check('only that piece changes; pieces not in the sheet do not', same(await now(), { base: 899, M: 949, L: 899, XL: 1199 }), await now());
    p = await apply([old('T-M', 'M', 999), old('T-L', 'L', 999), old('T-XL', 'XL', 999)]);
    check('every piece at one new price: the product moves too', p.summary.updatedVariants === 3 && same(await now(), { base: 999, M: 999, L: 999, XL: 999 }), { s: p.summary, now: await now() });
    await apply([old('T-M', 'M', 1050), old('T-L', 'L', 1100), old('T-XL', 'XL', 1150)]);
    check('three pieces, three prices', same(await now(), { base: 999, M: 1050, L: 1100, XL: 1150 }), await now());
    await apply([old('T-S', 'S', 1500)]);
    check('a new size under a product already here gets the price of its row', same(await now(), { base: 999, M: 1050, L: 1100, XL: 1150, S: 1500 }), await now());

    // ── Our own download, edited ──
    p = await plan(await download());
    check('our download, not edited: nothing changes', p.canApply && p.summary.updatedVariants === 0 && p.summary.updatedProducts === 0 && !p.warnings.length, p);
    p = await apply((await download()).map(r => ({ ...r, basePrice: 1200 })));
    check('BasePrice edited, every piece has its own price: said, and those stay', says(p, /has its own SellingPrice/) && p.summary.updatedProducts === 1 && same(await now(), { base: 1200, M: 1050, L: 1100, XL: 1150, S: 1500 }), { p, now: await now() });
    await prisma.productVariant.updateMany({ where: { clientId: C, sku: 'T-M' }, data: { sellingPrice: null } });
    await prisma.productVariant.updateMany({ where: { clientId: C, sku: 'T-L' }, data: { sellingPrice: 1200 } });
    p = await apply((await download()).map(r => ({ ...r, basePrice: 1300 })));
    check('BasePrice edited: the pieces that follow it move, the others keep theirs', p.summary.updatedVariants === 2 && same(await now(), { base: 1300, M: 1300, L: 1300, XL: 1150, S: 1500 }), { s: p.summary, now: await now() });
    p = await apply((await download()).filter(r => r.sku === 'T-M').map(r => ({ ...r, basePrice: 1400 })));
    check('BasePrice edited on one row only: the product and its followers move', same(await now(), { base: 1400, M: 1400, L: 1400, XL: 1150, S: 1500 }), await now());
    p = await apply((await download()).map(r => (r.sku === 'T-XL' ? { ...r, sellingPrice: 1250 } : r)));
    check('SellingPrice edited on one piece: only it', p.summary.updatedVariants === 1 && same(await now(), { base: 1400, M: 1400, L: 1400, XL: 1250, S: 1500 }), { s: p.summary, now: await now() });
    p = await plan((await download()).map((r, i) => ({ ...r, basePrice: 1410 + i })));
    check('two new BasePrices for one product: said', says(p, /more than one new BasePrice/), p.warnings);

    // ── Cloth: read per metre, kept per centimetre ──
    const cloth = await prisma.product.update({ where: { id: (await prisma.productVariant.findFirst({ where: { clientId: C, sku: 'T-M' } }))!.productId }, data: { soldBy: 'METRE', basePrice: 5 } });
    await prisma.productVariant.updateMany({ where: { productId: cloth.id }, data: { sellingPrice: null } });
    p = await apply((await download()).map(r => ({ ...r, basePrice: 600 })));
    check('cloth: ₹500 to ₹600 a metre', says(p, /₹500 to ₹600/) && (await now()).base === 6 && (await now()).M === 6, { w: p.warnings, now: await now() });

    // ── A price nobody may set, and a name for a missing one ──
    p = await productImportService.plan(C, [old('T-M', 'M', 777)] as any, ['product:view', 'product:create']);
    check('no right to change prices: refused', !p.canApply, p);
    p = await plan([{ ...old('N-1', 'M', 0), productKey: 'new one', title: 'New One', basePrice: undefined }]);
    check('no price: said with the name as typed', says(p, /New product "New One" has no price/), p.errors);
  } finally { await shop.remove(); }
  console.log(`\n${good} passed, ${bad} failed`);
}
main().catch(e => { console.error(e); bad++; }).finally(() => process.exit(bad ? 1 : 0));

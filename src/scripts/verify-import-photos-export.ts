/**
 * Import with photos, the download to edit, and prices by the metre (2 Dec 2026). The import service itself, in a
 * throwaway LOCAL shop, every edge the owner asked for ("test each and every scenario, worst edge, tiny tiny things"):
 *
 * A. THE PHOTOS COLUMN: links, file names, both in one cell; ".JPG", ".jpeg", ".webp"; a name that is only ".jpg"; a
 *    ".gif"; a link that is http, not https; 10 on a row (allowed), 11 (refused); the same name twice in a set (kept
 *    once, any case); one name in two colours (both); 24 for one colour (20 kept, 4 counted); a colour with sizes
 *    (every size of it); no colour on a product without colours (every size); no colour on a product WITH colours
 *    (the whole piece); title, status, "has photos" handed back; the same sheet again: "already" named.
 * B. PRICES BY THE METRE: a cloth's price in a file is per metre (450 -> stored 4.50); 455.50 refused in words; the
 *    same per-metre price again = unchanged; a cost too; a piece is untouched by the rule; per kg: whole tens.
 * C. THE DOWNLOAD TO EDIT: one row per size and colour, ProductCode + SKU filled, cloth per metre, binned products
 *    out, a product with no sizes still one row, no stock column; IMPORTED BACK unchanged it changes NOTHING
 *    (0 new, 0 updated); one price changed in it -> exactly 1 updated.
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-import-photos-export.ts
 */
import { prisma } from '../lib/prisma';
import { makeThrowawayShop } from './lib/throwaway-shop';
import { productImportService, ImportRow } from '../services/product-import.service';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 500)}`}`);
};
const HELD = ['product:view', 'product:create', 'product:update', 'cost:manage', 'inventory:adjust', 'inventory:view', 'product:delete'];
let n = 0;
const R = (o: Partial<ImportRow>): ImportRow => ({ rowNumber: ++n + 1, ...o } as ImportRow);
const errorsOf = (plan: any) => (plan.errors ?? []).map((e: any) => e.message).join(' | ');

async function run() {
  const shop = await makeThrowawayShop('ImpPhotos');
  const C = shop.clientId;
  const plan = (rows: ImportRow[]) => productImportService.plan(C, rows, HELD);
  const apply = async (rows: ImportRow[]) => {
    const p: any = await plan(rows);
    if (!p.canApply) throw new Error(`cannot apply: ${errorsOf(p)}`);
    return productImportService.apply(C, rows, HELD, undefined, p.fingerprint) as any;
  };
  try {
    console.log('A. THE PHOTOS COLUMN');
    const base = { category: 'WOMEN', basePrice: 1000, dressType: 'Saree' } as const;
    const shape = async (photos: string[]) => errorsOf(await plan([R({ ...base, productKey: `k${n}`, title: `T${n}`, size: 'Free', photos })]));
    check('a link and file names in one cell are all accepted', (await shape(['https://example.com/a.jpg', 'front.jpg', 'IMG 2041.jpg'])) === '');
    check('".JPG", ".jpeg", ".webp", ".PNG" are photos', (await shape(['A.JPG', 'b.jpeg', 'c.webp', 'd.PNG'])) === '');
    check('a name that is only ".jpg" is refused in words', /is not a photo/.test(await shape(['.jpg'])));
    check('a ".gif" is refused in words', /is not a photo/.test(await shape(['spin.gif'])));
    check('an http (not https) link is refused', /is not a photo/.test(await shape(['http://example.com/a.jpg'])));
    check('a name with a folder in it ("photos/a.jpg") is refused (the screen keeps only the name)', /is not a photo/.test(await shape(['photos/a.jpg'])));
    check('10 photos on one row are allowed', (await shape(Array.from({ length: 10 }, (_, i) => `p${i}.jpg`))) === '');
    check('11 photos on one row are refused, saying how many', /11 photos on one row/.test(await shape(Array.from({ length: 11 }, (_, i) => `p${i}.jpg`))));

    // A real file: colours with sizes, a product without colours, a product with colours and no colour on the row.
    const rows: ImportRow[] = [
      R({ ...base, productKey: 'silk', title: 'Robot Silk', size: 'S', color: 'Maroon', photos: ['front.jpg', 'FRONT.JPG', 'pallu.jpg', 'https://example.com/zari.jpg'] }),
      R({ productKey: 'silk', size: 'M', color: 'Maroon' }),
      R({ productKey: 'silk', size: 'S', color: 'Green', photos: ['front.jpg'] }),
      R({ ...base, productKey: 'plain', title: 'Robot Plain', size: 'S', photos: ['plain-1.jpg'] }),
      R({ productKey: 'plain', size: 'M' }),
      R({ ...base, productKey: 'mix', title: 'Robot Mix', size: 'Free', color: 'Blue' }),
      R({ productKey: 'mix', size: 'Free', color: 'Red' }),
      // a row of "mix" with no colour, naming a photo: the whole piece
      R({ productKey: 'mix', size: 'L', photos: ['mix-drape.jpg'] }),
      R({ ...base, productKey: 'many', title: 'Robot Many', size: 'S', color: 'Gold', photos: Array.from({ length: 8 }, (_, i) => `g${i + 1}.jpg`) }),
      R({ productKey: 'many', size: 'M', color: 'Gold', photos: Array.from({ length: 8 }, (_, i) => `g${i + 9}.jpg`) }),
      R({ productKey: 'many', size: 'L', color: 'Gold', photos: Array.from({ length: 8 }, (_, i) => `g${i + 17}.jpg`) })
    ];
    const done = await apply(rows);
    const sets = done.photoLinks as any[];
    const prodId = async (title: string) => (await prisma.product.findFirst({ where: { clientId: C, title }, select: { id: true, variants: { select: { id: true, colorName: true, size: true } } } }))!;
    const silk = await prodId('Robot Silk'), plain = await prodId('Robot Plain'), mix = await prodId('Robot Mix'), many = await prodId('Robot Many');
    const setOf = (pid: string, colour: string | null) => sets.find(s => s.productId === pid && (s.colour ?? null) === colour);
    const maroon = setOf(silk.id, 'Maroon');
    check(`Maroon: "front.jpg" and "FRONT.JPG" are one photo (files ${JSON.stringify(maroon?.files)})`, JSON.stringify(maroon?.files) === JSON.stringify(['front.jpg', 'pallu.jpg']), maroon);
    check('...the link is kept apart, to be fetched', JSON.stringify(maroon?.urls) === JSON.stringify(['https://example.com/zari.jpg']), maroon?.urls);
    const maroonIds = silk.variants.filter(v => v.colorName === 'Maroon').map(v => v.id).sort();
    check('...on every size of Maroon (S and M), not Green', JSON.stringify([...maroon.variantIds].sort()) === JSON.stringify(maroonIds), { got: maroon.variantIds, want: maroonIds });
    check('...with its title, "DRAFT", and "no photos yet"', maroon.productTitle === 'Robot Silk' && maroon.productStatus === 'DRAFT' && maroon.hasPhotos === false, maroon);
    const green = setOf(silk.id, 'Green');
    check('the same name in another colour is that colour\'s own photo', JSON.stringify(green?.files) === '["front.jpg"]' && green.variantIds.length === 1, green);
    const pl = setOf(plain.id, null);
    check(`no colour, on a product WITHOUT colours: every size (${pl?.variantIds?.length} of ${plain.variants.length})`, pl?.variantIds?.length === plain.variants.length && plain.variants.length === 2, pl);
    const mx = setOf(mix.id, null);
    check('no colour, on a product WITH colours: the whole piece (no sizes named)', Array.isArray(mx?.variantIds) && mx.variantIds.length === 0, mx);
    const gold = setOf(many.id, 'Gold');
    check(`24 photos for one colour: 20 kept (${gold?.files?.length}), 4 counted as left out (${gold?.leftOut})`, gold?.files?.length === 20 && gold.leftOut === 4 && gold.files[0] === 'g1.jpg' && gold.files[19] === 'g20.jpg', gold);

    // The same sheet again, after one photo really is on the product.
    await prisma.productImage.create({ data: { productId: silk.id, variantId: maroonIds[0], url: 'https://x/front.webp', storagePath: `${C}/${silk.id}/front.webp`, fileName: 'front.webp', fileSize: 10, imageType: 'GALLERY', isPrimary: true } as any });
    const again = await apply(rows);
    const maroon2 = (again.photoLinks as any[]).find(s => s.productId === silk.id && s.colour === 'Maroon');
    check(`the same sheet again: "front.jpg" is named as already there (stored as front.webp), pallu is not (${JSON.stringify(maroon2?.already)})`, JSON.stringify(maroon2?.already) === '["front.jpg"]' && maroon2.hasPhotos === true, maroon2);
    check('...and nothing was created twice (still 4 products from this file)', (await prisma.product.count({ where: { clientId: C, title: { startsWith: 'Robot ' } } })) === 4);

    console.log('\nB. PRICES BY THE METRE');
    // A cloth sold by the metre (stored per cm): made by hand, then priced through a file.
    const cloth = await prisma.product.create({ data: { clientId: C, productCode: `CL-${Date.now()}`, slug: `cl-${Date.now()}`, title: 'Robot Cloth', category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 4.5, soldBy: 'METRE', status: 'ACTIVE' } as any });
    const cv = await prisma.productVariant.create({ data: { clientId: C, productId: cloth.id, variantCode: `CLV-${Date.now()}`, sku: `CLS-${Date.now()}`, colorName: 'Indigo', sellingPrice: 4.5, costPrice: 3 } as any });
    const clothRow = (o: Partial<ImportRow>) => R({ productCode: cloth.productCode, sku: cv.sku, ...o });
    const p1: any = await plan([clothRow({ sellingPrice: 450, costPrice: 300 })]);
    check(`the same per-metre prices (450, 300) as stored (4.50, 3.00 per cm) are UNCHANGED (${p1.summary.unchangedVariants} unchanged)`, p1.summary.unchangedVariants === 1 && p1.summary.updatedVariants === 0, p1.summary);
    await apply([clothRow({ sellingPrice: 520, costPrice: 310 })]);
    const v2 = await prisma.productVariant.findUnique({ where: { id: cv.id }, select: { sellingPrice: true, costPrice: true } });
    check(`a new price of Rs 520 a metre is stored as 5.20 a cm (${v2?.sellingPrice}), cost 310 -> 3.10 (${v2?.costPrice})`, Number(v2?.sellingPrice) === 5.2 && Number(v2?.costPrice) === 3.1, v2);
    const p2: any = await plan([clothRow({ sellingPrice: 455.5 })]);
    check(`Rs 455.50 a metre is refused in words, not rounded ("${errorsOf(p2).slice(0, 80)}")`, /must be a whole rupee amount/.test(errorsOf(p2)) && !p2.canApply, p2.errors);
    const p3: any = await plan([R({ productCode: (await prisma.product.findFirst({ where: { clientId: C, title: 'Robot Plain' }, select: { productCode: true } }))!.productCode, size: 'S', sellingPrice: 455.5 })]);
    check('a PIECE at Rs 455.50 is fine (the rule is for cloth only)', !/whole rupee/.test(errorsOf(p3)), p3.errors);
    await prisma.product.update({ where: { id: cloth.id }, data: { soldBy: 'KILOGRAM' } as any });
    const p4: any = await plan([clothRow({ sellingPrice: 455 })]);
    check('by the kg: Rs 455 refused (must be a multiple of 10)', /multiple of 10/.test(errorsOf(p4)), p4.errors);
    await prisma.product.update({ where: { id: cloth.id }, data: { soldBy: 'METRE' } as any });

    console.log('\nC. THE DOWNLOAD TO EDIT');
    // A binned product and a product with no sizes, too.
    const binned = await prisma.product.create({ data: { clientId: C, productCode: `BIN-${Date.now()}`, slug: `bin-${Date.now()}`, title: 'Robot Binned', category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 10, status: 'TRASHED', trashedAt: new Date() } as any });
    const bare = await prisma.product.create({ data: { clientId: C, productCode: `BARE-${Date.now()}`, slug: `bare-${Date.now()}`, title: 'Robot, "Bare" =1+1', category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 99, status: 'DRAFT' } as any });
    const ex: any = await productImportService.exportRows(C);
    const rowsOut = ex.rows as Record<string, string>[];
    const total = await prisma.productVariant.count({ where: { clientId: C, product: { trashedAt: null } } });
    check(`one row per size and colour (${rowsOut.length} = ${total}), every row with its SKU`, rowsOut.length === total && rowsOut.every(r => r.SKU), rowsOut.length);
    check('a product with no sizes yet is left out (its row imported back would add a blank size)', !rowsOut.some(r => r.ProductCode === bare.productCode));
    check('binned products are left out', !rowsOut.some(r => r.ProductCode === binned.productCode));
    const clothOut = rowsOut.find(r => r.SKU === cv.sku)!;
    check(`cloth shows its price per metre (${clothOut.SellingPrice}, cost ${clothOut.CostPrice}), not per cm`, clothOut.SellingPrice === '520' && clothOut.CostPrice === '310', clothOut);
    check('no stock column (an import never changes stock), every row has ProductCode', !('Quantity' in rowsOut[0]) && rowsOut.every(r => r.ProductCode), Object.keys(rowsOut[0]));
    check('nothing left out (a small shop)', ex.leftOut === 0, ex.leftOut);

    // Imported back exactly as downloaded, EVERY row: nothing changes.
    const back = rowsOut.map(r => R({
      productCode: r.ProductCode, sku: r.SKU, size: r.Size || undefined, color: r.Color || undefined,
      sellingPrice: r.SellingPrice ? Number(r.SellingPrice) : undefined, costPrice: r.CostPrice ? Number(r.CostPrice) : undefined,
      reorderLevel: r.ReorderLevel ? Number(r.ReorderLevel) : undefined, title: r.Title, category: r.Category, dressType: r.DressType || undefined, fabric: r.Fabric || undefined
    } as any));
    const pb: any = await plan(back);
    check(`the download imported back unchanged: 0 new, 0 updated, ${pb.summary.unchangedVariants} unchanged, no errors`, pb.canApply && pb.summary.newProducts === 0 && pb.summary.newVariants === 0 && pb.summary.updatedVariants === 0 && pb.summary.unchangedVariants === back.length, { s: pb.summary, e: errorsOf(pb) });
    const edited = back.map(r => (r.sku === cv.sku ? { ...r, sellingPrice: 600 } : r));
    const pe: any = await plan(edited);
    check(`one price edited in it: exactly 1 updated (${pe.summary.updatedVariants}), the rest unchanged`, pe.summary.updatedVariants === 1 && pe.summary.unchangedVariants === back.length - 1, pe.summary);
    await apply(edited);
    check('...applied: the cloth is Rs 600 a metre (6.00 a cm)', Number((await prisma.productVariant.findUnique({ where: { id: cv.id } }))?.sellingPrice) === 6);

    console.log('E. THE SAME SHEET AFTER ITS PRODUCT WAS BINNED (2 Dec 2026)');
    // It used to "update" the binned product: nothing appeared, and nothing said why.
    const binRows = () => [R({ productKey: 'bin-key', title: 'Binned Saree', category: 'WOMEN', basePrice: 2000, dressType: 'Saree', size: 'Free', color: 'Teal', quantity: 1, occasion: 'Wedding, Festival' } as any)];
    const first: any = await apply(binRows());
    const firstId = first.productIds[0];
    const occ = (await prisma.product.findUnique({ where: { id: firstId }, select: { occasions: true } }))?.occasions;
    check(`an Occasion cell ("Wedding, Festival") becomes the product's occasions (${JSON.stringify(occ)})`, JSON.stringify(occ) === '["Wedding","Festival"]', occ);
    check('the same sheet again (not binned): it is the same product, nothing new', (await plan(binRows()) as any).summary.newProducts === 0);
    await prisma.product.update({ where: { id: firstId }, data: { trashedAt: new Date(), status: 'TRASHED' as any } });
    const pBin: any = await plan(binRows());
    check(`after binning it, the same sheet makes a NEW product (${pBin.summary.newProducts} new)`, pBin.canApply && pBin.summary.newProducts === 1, { s: pBin.summary, e: errorsOf(pBin) });
    const binAgain: any = await apply(binRows());
    const newId = binAgain.productIds[0];
    const old = await prisma.product.findUnique({ where: { id: firstId }, select: { importKey: true, trashedAt: true } });
    check('...applied: a new product, live; the binned one stays in the bin and hands over the sheet key',
      newId && newId !== firstId && !!old?.trashedAt && old?.importKey === null
      && (await prisma.product.findUnique({ where: { id: newId }, select: { importKey: true, trashedAt: true } }))?.importKey === 'bin-key', { newId, firstId, old });
    check('and a third run updates the new one, never the binned one', (await plan(binRows()) as any).summary.newProducts === 0);
  } finally {
    await shop.remove();
  }
}

run().then(async () => {
  console.log(`\n${good} passed, ${bad} failed`);
  await prisma.$disconnect();
  process.exit(bad ? 1 : 0);
}).catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });

/**
 * Products brought in from another shop software (28 Dec 2026, owner): the sheet's SKU is what the shop's old stickers
 * hold. It is kept exactly, ScaleEzy adds its own barcode, and a scan of EITHER finds the piece. The Barcode column is
 * never brought in. Also: the photos of a shared Google Drive folder (a pretend Drive on this computer).
 * LOCAL DATABASE ONLY; its throwaway shop is removed at the end.
 *   npx tsx src/scripts/verify-import-old-software.ts
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { prisma } from '../lib/prisma';
import { productImportService } from '../services/product-import.service';
import { fillMissingBarcodes } from '../services/variant-barcodes';
import { makeThrowawayShop } from './lib/throwaway-shop';

let good = 0, bad = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? good++ : bad++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${n}${ok ? '' : ' -> ' + JSON.stringify(d)?.slice(0, 500)}`); };

async function main() {
  const shop = await makeThrowawayShop('OldSoft');
  const C = shop.clientId, P = ['*'];
  let n = 1;
  const row = (r: any) => ({ rowNumber: ++n, category: 'WOMEN', basePrice: 900, size: 'Free Size', autoKey: true, ...r });
  const plan = (rows: any[]) => productImportService.plan(C, rows, P);
  const apply = async (rows: any[]) => { const p = await plan(rows); if (!p.canApply) throw new Error(JSON.stringify(p.errors)); return productImportService.apply(C, rows, P, undefined as any, p.fingerprint); };
  const says = (p: any, re: RegExp) => [...p.errors, ...p.warnings].some((e: any) => re.test(e.message));
  const piece = (sku: string) => prisma.productVariant.findFirst({ where: { clientId: C, sku }, include: { product: true } });
  const stock = async (sku: string) => (await prisma.inventoryStock.aggregate({ where: { variant: { clientId: C, sku } } as any, _sum: { quantity: true } as any }) as any)._sum.quantity ?? 0;
  try {
    const first = [
      row({ productKey: 'Kanchi', title: 'Kanchi', sku: '890100200301', color: 'Maroon', quantity: 3 }),
      row({ productKey: 'Kanchi', title: 'Kanchi', sku: '890100200302', color: 'Green', quantity: 2 }),
      row({ productKey: 'KS/104', title: 'Soft silk', sku: 'KS/104', quantity: 4 })
    ];
    await apply(first);
    const a = (await piece('890100200301'))!, b = (await piece('890100200302'))!, c = (await piece('KS/104'))!;
    check('the SKU is kept exactly, "/" too', !!a && !!b && !!c);
    check('each piece got our own barcode, all different', [a, b, c].every(v => /^SVM-?[A-Z0-9]{8}$/.test(v.barcode ?? '')) && new Set([a.barcode, b.barcode, c.barcode]).size === 3, [a.barcode, b.barcode, c.barcode]);
    check('two colours of one name are one product', a.productId === b.productId && a.productId !== c.productId);
    check('stock arrived', Number(await stock('890100200301')) === 3, await stock('890100200301'));

    // Both stickers, through the search every scan box uses.
    const { searchService } = await import('../services/search.service');
    for (const [what, code, id] of [['old sticker (SKU)', '890100200301', a.id], ['our new barcode', a.barcode!, a.id], ['old sticker typed in small letters', 'ks/104', c.id]] as const) {
      const r = await searchService.performSearch(C, code);
      check(`scan: ${what} finds that piece only`, r.variants.length === 1 && r.variants[0].id === id, r.variants);
    }

    // The same export, brought in again with a new price: an update, never a second product.
    const again = first.map(r => ({ ...r, sku: r.sku.toLowerCase(), sellingPrice: 950 }));
    await apply(again);
    check('same sheet again: still 2 products and 3 pieces', await prisma.productVariant.count({ where: { clientId: C, sku: { in: ['890100200301', '890100200302', 'KS/104', 'ks/104'] } } }) === 3);
    check('same sheet again: stock not doubled', Number(await stock('890100200301')) === 3, await stock('890100200301'));
    check('same sheet again: new price in, barcode unchanged', Number((await piece('KS/104'))!.sellingPrice) === 950 && (await piece('KS/104'))!.barcode === c.barcode, await piece('KS/104'));
    // Renamed in the other software since: the SKU still says which product it is.
    await apply([row({ productKey: 'Kanchi pattu', title: 'Kanchi pattu', sku: '890100200301', color: 'Maroon' }), row({ productKey: 'Kanchi pattu', title: 'Kanchi pattu', sku: '890100200303', color: 'Blue', quantity: 1 })]);
    check('a new colour under a changed name joins the same product', (await piece('890100200303'))?.productId === a.productId, await piece('890100200303'));

    // Wrong sheets, each in words.
    let p = await plan([row({ productKey: 'x', title: 'X', sku: '8.90123E+12' })]);
    check('a SKU Excel cut short is refused, with the way out', !p.canApply && says(p, /Excel has cut this SKU short/), p.errors);
    p = await plan([row({ productKey: 'x', title: 'X', sku: 'D-1' }), row({ productKey: 'y', title: 'Y', sku: 'd-1' })]);
    check('the same SKU twice, in any case, is refused', !p.canApply, p.errors);
    p = await plan([row({ productKey: 'mine', title: 'X', sku: 'KS/104', autoKey: undefined })]);
    check('a SKU of another product, under a key the shop typed: refused by name', !p.canApply && says(p, /Soft silk/), p.errors);
    p = await plan([row({ productKey: 'z', title: 'Z', sku: a.barcode! })]);
    check('a SKU that is our barcode of another piece: warned', says(p, /also the barcode/), p);
    p = await plan([row({ productKey: 'q', title: 'Q', sku: 'Q1', quantity: 'twelve' })]);
    check('stock in words: refused', !p.canApply, p.errors);
    p = await plan([row({ productKey: 'q', title: 'Q', sku: 'Q1', quantity: 1, locationCode: 'Moon Branch' })]);
    check('a store that is not ours: refused by name', !p.canApply && says(p, /Moon Branch/), p.errors);
    p = await plan([row({ productKey: 'q', sku: 'Q1' })]);
    check('no name: refused', !p.canApply, p.errors);
    await prisma.product.update({ where: { id: c.productId }, data: { trashedAt: new Date() } });
    p = await plan([row({ productKey: 'KS/104', title: 'Soft silk', sku: 'KS/104' })]);
    check('its product is in the Recycle Bin: said, with the way out', !p.canApply && says(p, /Recycle Bin/), p.errors);

    // Pieces an earlier import left without a barcode.
    await prisma.productVariant.update({ where: { id: b.id }, data: { barcode: null } });
    await fillMissingBarcodes(5000, C);
    const filled = (await piece('890100200302'))!.barcode;
    check('a piece without a barcode gets one by itself', !!filled, filled);
    await fillMissingBarcodes(5000, C);
    check('and it never changes again', (await piece('890100200302'))!.barcode === filled);

    // A pretend Google Drive: a shared folder with a folder inside, a file that is not a photo, a private one.
    const jpg = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#803040' } }).jpeg().toBuffer();
    const entry = (id: string, name: string, folder = false) => `<div class="flip-entry" id="entry-${id}"><div><a href="https://drive.google.com/${folder ? `drive/folders/${id}` : `file/d/${id}/view?usp=drive_web`}"><div class="flip-entry-title">${name}</div></a></div></div>`;
    const ROOT = 'ROOTFOLDER0001', SUB = 'SUBFOLDER00001';
    const drive = http.createServer((q, s) => {
      const u = new URL(q.url!, 'http://x'), id = u.searchParams.get('id');
      if (u.pathname === '/embeddedfolderview' && id === ROOT) return void s.end(`<div class="flip-list">${entry('PHOTO00000001', '890100200301-1.jpg')}${entry('PHOTO00000002', 'Red &amp; gold.JPG')}${entry('NOTE000000001', 'list.xlsx')}${entry(SUB, '890100200302', true)}</div>`);
      if (u.pathname === '/embeddedfolderview' && id === SUB) return void s.end(`<div class="flip-list">${entry('PHOTO00000003', 'front.jpg')}${entry(ROOT, 'loop', true)}</div>`);
      if (u.pathname.startsWith('/file/d/PHOTO')) { s.setHeader('content-type', 'image/jpeg'); return void s.end(jpg); }
      s.statusCode = 404; s.end('not found');
    }).listen(0, '127.0.0.1'); await new Promise(r => drive.once('listening', r));
    process.env.DRIVE_TEST_ORIGIN = process.env.PHOTO_LINKS_TEST_ORIGIN = `http://127.0.0.1:${(drive.address() as AddressInfo).port}`;
    const { driveFolder, driveFolders } = await import('../services/product-photos');
    const link = (id: string) => `https://drive.google.com/drive/folders/${id}?usp=sharing`;
    const f = await driveFolder(link(ROOT));
    check('Drive: 3 photos with their folder, the sheet left out, a folder inside itself read once', f.files.length === 3 && f.notPhotos === 1 && f.files.some(x => x.folder === '890100200302' && x.name === 'front.jpg') && f.files.some(x => x.name === 'Red & gold.JPG'), f);
    const no = async (u: unknown) => { try { await driveFolder(u); return ''; } catch (e: any) { return `${e.statusCode} ${e.message}`; } };
    check('Drive: a private folder says how to share it', /^400 .*Anyone with the link/.test(await no(link('PRIVATE0000001'))));
    check('Drive: not a folder link', /^400 .*not a Google Drive folder link/.test(await no('https://example.com/a')));
    check('Drive: a link to one photo', /^400 .*link to one photo/.test(await no('https://drive.google.com/file/d/PHOTO00000001/view')));
    check('Drive: a look-alike address is refused', /^400/.test(await no(`https://drive.google.com.evil.example/drive/folders/${ROOT}`)));
    const many = await driveFolders([link(ROOT), link('PRIVATE0000001')]);
    check('Drive: several folders, each its own answer', many.folders[0].files?.length === 3 && /private/.test(many.folders[1].error ?? ''), many);
    drive.close();
  } finally { await shop.remove(); }
  console.log(`\n${good} passed, ${bad} failed`);
}
main().catch(e => { console.error(e); bad++; }).finally(() => process.exit(bad ? 1 : 0));

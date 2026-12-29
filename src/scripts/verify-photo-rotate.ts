/**
 * TURN A PHOTO (30 Nov 2026, owner: "own uploaded pics have no rotate option; if we rotate, it should turn here and in
 * the shop"), against a real local server whose storage is the stand-in (never the real bucket):
 *
 *   A  one turn: the FILE is turned right (a mark top-left ends top-right), portrait becomes landscape, a new address
 *      under this shop's own folder, the old file kept (a queued photo job may hold it), name and size kept
 *   B  two and three turns; a camera photo stored sideways with a "turn me" note (EXIF 6) turns from what the owner SAW
 *   C  every size of the colour that shares the photo turns with it; PNG stays PNG, WebP stays WebP
 *   D  the shop shows the turned photo (its new address). (Shopify: the same markProductForShopify every photo change
 *      calls; a mirror row needs a real installation, so it is not faked here.)
 *   E  refused: 0 or 4 turns, words; a studio (generated) photo; another shop's photo; a photo with no stored file
 *   F  two turns pressed together on two screens: never a half-turned mess -- the file ends as the turns that were saved
 *   G  the same camera file uploaded again is still recognised as this (turned) photo, not a second copy
 *
 *   Server: backend-localdb-4056-storage-standin (SUPABASE_URL=http://127.0.0.1:18200) + photo-standins.mjs on 18200.
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4056/api/v1 npx tsx src/scripts/verify-photo-rotate.ts
 */
import axios, { AxiosInstance } from 'axios';
import sharp from 'sharp';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import { publicProduct } from '../services/online-shop/shop.service';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4056/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};

/** A 300x400 portrait, white, with a red square in the TOP-LEFT corner: where it ends up says which way it turned. */
async function marked(format: 'jpeg' | 'png' | 'webp', exifOrientation?: number) {
  const red = await sharp({ create: { width: 60, height: 60, channels: 3, background: '#ff0000' } }).png().toBuffer();
  let img = sharp({ create: { width: 300, height: 400, channels: 3, background: '#ffffff' } }).composite([{ input: red, left: 0, top: 0 }]);
  if (format === 'png') return img.png().toBuffer();
  if (format === 'webp') return img.webp({ quality: 95 }).toBuffer();
  const out = img.jpeg({ quality: 95 });
  return exifOrientation ? out.withMetadata({ orientation: exifOrientation }).toBuffer() : out.toBuffer();
}
/** Which corner the red mark is in, and the size, of the file at this address. */
async function look(url: string) {
  const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
  const m = await sharp(buf).metadata();
  const { data, info } = await sharp(buf).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const px = (x: number, y: number) => { const i = (y * info.width + x) * 3; return data[i] > 200 && data[i + 1] < 80 && data[i + 2] < 80; };
  const w = info.width, h = info.height;
  const corner = px(10, 10) ? 'top-left' : px(w - 11, 10) ? 'top-right' : px(w - 11, h - 11) ? 'bottom-right' : px(10, h - 11) ? 'bottom-left' : 'none';
  return { w, h, corner, format: m.format, orientation: m.orientation ?? 1 };
}

async function main() {
  const st = await fetch('http://127.0.0.1:18200/storage/v1/object/public/inventory-images/none').then(r => r.status).catch(() => 0);
  if (st !== 404) { console.error('The storage stand-in on 18200 is not running (start photo-standins.mjs).'); process.exit(2); }
  const shop = await makeThrowawayShop('Rotate');
  const other = await makeThrowawayShop('RotateOther');
  const C = shop.clientId;
  const api = (s: typeof shop): AxiosInstance => axios.create({ baseURL: BASE, headers: { Authorization: `Bearer ${s.tokens.SUPER_ADMIN}`, 'x-location-id': s.locationId }, validateStatus: () => true, timeout: 120_000 });
  const own = api(shop), theirs = api(other);
  try {
    const made = await own.post('/products', { title: 'Kanchi saree', category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 4000, status: 'DRAFT', dressType: 'Saree', hsnCode: '5007', taxRateBps: 500 });
    const P = made.data?.data?.id;
    const vRed = await prisma.productVariant.create({ data: { clientId: C, productId: P, variantCode: `RV-${Date.now()}`, sku: `RS-${Date.now()}`, colorName: 'Red', size: 'S', sellingPrice: 4000 } as any });
    const vRed2 = await prisma.productVariant.create({ data: { clientId: C, productId: P, variantCode: `RV2-${Date.now()}`, sku: `RM-${Date.now()}`, colorName: 'Red', size: 'M', sellingPrice: 4000 } as any });
    const upload = async (name: string, bytes: Buffer, type: string, variantIds: (string | null)[], extra: any = {}) => {
      const prep = await own.post(`/products/${P}/images/upload-url`, { fileName: name });
      const { storagePath, signedUrl, publicUrl } = prep.data?.data ?? {};
      if (!/^http:\/\/127\.0\.0\.1:(18200\/|\d+\/api\/v1\/media\/upload)/.test(String(signedUrl))) throw new Error(`Not the stand-in: ${String(signedUrl).slice(0, 40)}`);
      await fetch(signedUrl, { method: 'PUT', body: bytes, headers: { 'content-type': type } });
      const rows = [];
      for (const variantId of variantIds) {
        const r = await own.post(`/products/${P}/images`, { url: publicUrl, storagePath, fileName: name, fileSize: bytes.length, isPrimary: rows.length === 0, imageType: 'GALLERY', orderIndex: 0, ...(variantId ? { variantId } : {}), ...extra });
        rows.push(r.data?.data);
      }
      return rows;
    };
    const turn = (id: string, turns: any, a = own) => a.post(`/products/images/${id}/rotate`, { turns });

    console.log('A. ONE TURN');
    const jpg = await marked('jpeg');
    const [a1, a2] = await upload('DSC3031.JPG', jpg, 'image/jpeg', [vRed.id, vRed2.id]);
    const before = await look(a1.url);
    check('the photo as uploaded: 300x400, mark top-left', before.w === 300 && before.h === 400 && before.corner === 'top-left', before);
    const r1 = await turn(a1.id, 1);
    const t1 = r1.data?.data;
    const after1 = t1?.url ? await look(t1.url) : null;
    check('turned once: 400x300, the mark now top-RIGHT (turned to the right)', r1.status === 200 && after1?.w === 400 && after1?.h === 300 && after1?.corner === 'top-right', { s: r1.status, m: r1.data?.message, after1 });
    check('...a new address, in this shop\'s own folder for this product', t1?.url !== a1.url && String(t1?.storagePath).startsWith(`${C}/${P}/`) && /-turned\.jpg$/.test(String(t1?.storagePath)), t1?.storagePath);
    check('...the name and size it was uploaded with are kept (how a re-upload is recognised)', t1?.fileName === 'DSC3031.JPG' && t1?.fileSize === jpg.length, [t1?.fileName, t1?.fileSize]);
    const oldStill = await fetch(a1.url).then(r => r.status);
    check('...the old file is kept (a photo job in the queue may hold its address)', oldStill === 200, oldStill);
    const shared = await prisma.productImage.findUnique({ where: { id: a2.id } });
    check('C. the same photo on Red / M turned with it (same file, same address)', shared?.url === t1?.url && shared?.storagePath === t1?.storagePath, shared);

    console.log('\nB. TWO, THREE, AND A CAMERA PHOTO STORED SIDEWAYS');
    const r2 = await turn(a1.id, 2);
    const after2 = await look(r2.data?.data?.url);
    check('two more turns (three in all): 400x300, mark bottom-LEFT', r2.status === 200 && after2.w === 400 && after2.corner === 'bottom-left', after2);
    const r3 = await turn(a1.id, 1);
    const after3 = await look(r3.data?.data?.url);
    check('one more (four in all): back as uploaded, 300x400, mark top-left', r3.status === 200 && after3.w === 300 && after3.h === 400 && after3.corner === 'top-left', after3);
    const [b1] = await upload('PHONE.JPG', await marked('jpeg', 6), 'image/jpeg', [null]);
    const seen = await look(b1.url);
    const rb = await turn(b1.id, 1);
    const afterB = await look(rb.data?.data?.url);
    check('a phone photo with a "turn me" note: turned from what the owner SAW, and the note is gone', rb.status === 200 && afterB.orientation === 1 && afterB.w === seen.h && afterB.h === seen.w, { seen, afterB });

    console.log('\nC. FORMATS');
    const [pngRow] = await upload('scan.png', await marked('png'), 'image/png', [null]);
    const rp = await turn(pngRow.id, 3);
    const afterP = await look(rp.data?.data?.url);
    check('a PNG stays a PNG; three turns = once to the LEFT: mark bottom-left', rp.status === 200 && afterP.format === 'png' && /\.png$/.test(rp.data?.data?.storagePath) && afterP.corner === 'bottom-left', afterP);
    const [webpRow] = await upload('small.webp', await marked('webp'), 'image/webp', [null]);
    const rw = await turn(webpRow.id, 1);
    const afterW = await look(rw.data?.data?.url);
    check('a WebP (the app shrinks big photos to WebP) stays WebP', rw.status === 200 && afterW.format === 'webp' && afterW.corner === 'top-right', afterW);

    console.log('\nD. THE SHOP AND SHOPIFY');
    await prisma.product.update({ where: { id: P }, data: { status: 'ACTIVE', publishedAt: new Date() } as any });
    await prisma.inventoryStock.create({ data: { clientId: C, variantId: vRed.id, locationId: shop.locationId, quantity: 5 } });
    const r4 = await turn(a1.id, 1);
    const url4 = r4.data?.data?.url;
    let shopUrls: string[] = [];
    try {
      const pp: any = await publicProduct({ clientId: C, locationIds: [shop.locationId], allPhotos: true }, made.data?.data?.productCode);
      shopUrls = JSON.stringify(pp).match(/http:\/\/127\.0\.0\.1:(?:18200|18251)[^"]+/g) ?? [];
    } catch (e: any) { shopUrls = [`error: ${e?.message}`]; }
    check('the online shop\'s product page shows the turned photo (its new address), not the old one', shopUrls.includes(url4) && !shopUrls.includes(a1.url), shopUrls);

    console.log('\nE. REFUSED');
    for (const [what, v] of [['0 turns', 0], ['4 turns', 4], ['"right"', 'right'], ['1.5 turns', 1.5]] as const) {
      const r = await turn(a1.id, v);
      check(`${what}: refused in words`, r.status === 400 && /1, 2 or 3/.test(r.data?.message ?? ''), r.data);
    }
    const gen = await prisma.productImage.create({ data: { productId: P, url: url4, storagePath: r4.data?.data?.storagePath, imageType: 'GALLERY', generated: true, view: 'front' } as any });
    const rg = await turn(gen.id, 1);
    check('a studio (generated) photo: refused, says they are upright', rg.status === 400 && /studio/.test(rg.data?.message ?? ''), rg.data);
    const ro = await turn(a1.id, 1, theirs);
    const still = await prisma.productImage.findUnique({ where: { id: a1.id } });
    check('another shop: not found, nothing turned', ro.status === 404 && still?.url === url4, { s: ro.status, url: still?.url });
    const bare = await prisma.productImage.create({ data: { productId: P, url: 'https://example.com/x.jpg', imageType: 'GALLERY' } as any });
    const rn = await turn(bare.id, 1);
    check('a photo with no stored file (an old link): refused, says to upload it again', rn.status === 400 && /upload it again/.test(rn.data?.message ?? ''), rn.data);
    const missing = await prisma.productImage.create({ data: { productId: P, url: 'http://127.0.0.1:18200/gone.jpg', storagePath: `${C}/${P}/gone.jpg`, imageType: 'GALLERY' } as any });
    const rm = await turn(missing.id, 1);
    check('a stored file that has gone: a plain "try again", no storage words', rm.status === 502 && /could not be turned just now/.test(rm.data?.message ?? '') && !/bucket|supabase|storage/i.test(rm.data?.message ?? ''), rm.data);

    console.log('\nF. TWO SCREENS AT ONCE');
    const [c1] = await upload('TWO.JPG', await marked('jpeg'), 'image/jpeg', [null]);
    const both = await Promise.all([turn(c1.id, 1), turn(c1.id, 1)]);
    const oks = both.filter(r => r.status === 200).length, clashes = both.filter(r => r.status === 409).length;
    const finalRow = await prisma.productImage.findUnique({ where: { id: c1.id } });
    const finalLook = await look(finalRow!.url);
    const want = oks === 2 ? 'bottom-right' : 'top-right';
    check('both saved one after the other, or one says "just changed": nothing lost or doubled', oks + clashes === 2 && oks >= 1 && finalLook.corner === want, { oks, clashes, finalLook, msg: both.map(r => r.data?.message) });
    if (clashes) check('...the one that clashed says so in words', both.some(r => r.status === 409 && /just changed/.test(r.data?.message ?? '')));

    console.log('\nH. A BIG CAMERA PHOTO (1 Dec: turning one crashed the live server, out of memory)');
    {
      // 4000x6000 (24 megapixels), busy like a real photo, red mark top-left.
      const W = 4000, H = 6000;
      const raw = Buffer.alloc(W * H * 3);
      for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
      for (let y = 0; y < 400; y++) for (let x = 0; x < 400; x++) { const i = (y * W + x) * 3; raw[i] = 255; raw[i + 1] = 0; raw[i + 2] = 0; }
      const big = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
      const [h1] = await upload('BIG.JPG', big, 'image/jpeg', [null]);
      const rh = await turn(h1.id, 1);
      const afterH = rh.data?.data?.url ? await look(rh.data.data.url) : null;
      check(`turned once: capped to 3000px on its long side, turned right (${afterH?.w}x${afterH?.h}, mark ${afterH?.corner})`,
        rh.status === 200 && afterH?.w === 3000 && afterH?.h === 2000 && afterH?.corner === 'top-right', { s: rh.status, m: rh.data?.message, afterH });
      // Pressed three times at once: one at a time inside, every one answers, the server stays up.
      const [h2] = await upload('BIG2.JPG', big, 'image/jpeg', [null]);
      const three = await Promise.all([turn(h2.id, 1), turn(h2.id, 1), turn(h2.id, 1)]);
      const codes = three.map(r => r.status);
      const health = await axios.get(BASE.replace(/\/api\/v1$/, '') + '/health', { validateStatus: () => true, timeout: 10_000 }).then(r => r.status).catch(() => 0);
      check(`three turns of a big photo pressed together: each answers (${codes.join(', ')}), the server is still up (${health})`,
        codes.every(c => c === 200 || c === 409) && codes.includes(200) && health === 200, { codes, health, msgs: three.map(r => r.data?.message) });
    }

    console.log('\nG. THE SAME CAMERA FILE AGAIN');
    const again = await upload('DSC3031.JPG', jpg, 'image/jpeg', [vRed.id]);
    check('uploading DSC3031.JPG again for Red / S: recognised as the turned photo, no second copy', again[0]?.id === a1.id && again[0]?.url === url4, again[0]);
  } finally {
    await removeShop(C).catch(e => console.error('cleanup failed', e));
    await removeShop(other.clientId).catch(e => console.error('cleanup failed', e));
  }
  console.log(`\n${good} passed, ${bad} failed`);
  await prisma.$disconnect();
  process.exit(bad ? 1 : 0);
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

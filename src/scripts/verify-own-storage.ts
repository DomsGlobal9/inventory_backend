/**
 * OUR OWN PHOTO STORAGE (30 Dec 2026): photos on Garage instead of Supabase, old and new ones side by side.
 *
 *   A  settings: garage with one setting missing does not start and names it
 *   B  upload link: works once, 15 minutes, for one file; a changed, old or foreign link, a non-picture and 21 MB refused
 *   C  small copies: three sizes, right way up, never larger than the photo; the shop asks for exactly those names
 *   D  a photo that must not stay (cacheControl no-store): no copies, never cached
 *   D2 a banner, the icon and the logo, through the app
 *   E  old photos: read, turned and deleted where they are; deleting removes both places
 *   F  boutique and review checks accept both addresses, refuse another shop's, ask the storage and not a cache
 *   G  Shopify is not sent every photo again because the address changed
 *   H  the move: only the named shops, not the bin, not other shops; missing files keep their address; can be run twice
 *
 *   Server: MEDIA_STORAGE_PROVIDER=garage + the suites env (port 4046) node src/scripts/support/suite-server.mjs
 *   Same env, VERIFY_API_URL=http://localhost:4046/api/v1  npx tsx src/scripts/verify-own-storage.ts
 */
import { spawnSync } from 'node:child_process';
import axios from 'axios';
import sharp from 'sharp';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
Object.assign(process.env, {
  SUPABASE_URL: 'http://127.0.0.1:18200', SUPABASE_SERVICE_ROLE_KEY: 'standin-key-local-only-0001', MEDIA_STORAGE_PROVIDER: 'garage',
  S3_ENDPOINT: 'http://127.0.0.1:18250', S3_REGION: 'garage', S3_BUCKET: 'inventory-images', S3_ACCESS_KEY_ID: 'standin-key', S3_SECRET_ACCESS_KEY: 'standin-secret',
  MEDIA_PUBLIC_URL: 'http://127.0.0.1:18251/inventory-images', MEDIA_UPLOAD_BASE_URL: 'http://127.0.0.1:4046', DISABLE_BACKGROUND_JOBS: 'true'
});
const API = process.env.VERIFY_API_URL || 'http://localhost:4046/api/v1';
const NEW = 'http://127.0.0.1:18251/inventory-images/', OLD = 'http://127.0.0.1:18200/storage/v1/object/public/inventory-images/';
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 400)}`}`); };
const photo = (w: number, h: number, colour = '#a03') => sharp({ create: { width: w, height: h, channels: 3, background: colour } }).jpeg();
const status = async (url: string) => (await fetch(url)).status;
const put = (url: string, body: Buffer, type = 'image/jpeg', more = {}) => axios.put(url, body, { headers: { 'Content-Type': type, ...more }, validateStatus: () => true, maxBodyLength: Infinity });
const until = async (f: () => Promise<boolean>) => { for (let i = 0; i < 60; i++) { if (await f()) return true; await new Promise(r => setTimeout(r, 150)); } return false; };

async function main() {
  const { mediaStorage, smallCopiesDone, sameWherever, pathOfUrl, putSmallCopies, SMALL_WIDTHS } = await import('../lib/mediaStorage');
  const { createUploadToken } = await import('../lib/uploadToken');
  const { supabase } = await import('../lib/supabase');
  const { sizeOfObject } = await import('../lib/garage');
  const { prisma } = await import('../lib/prisma');
  const { makeThrowawayShop } = await import('./lib/throwaway-shop');
  const old = supabase.storage.from('inventory-images'), store = mediaStorage.from('inventory-images');
  const [shop, other] = [await makeThrowawayShop('OwnStore'), await makeThrowawayShop('OwnOther')];
  const C = shop.clientId, D = other.clientId;
  const api = axios.create({ baseURL: API, headers: { Authorization: `Bearer ${shop.tokens.SUPER_ADMIN}`, 'x-location-id': shop.locationId }, validateStatus: () => true });
  try {
    const productId = (await prisma.productVariant.findUniqueOrThrow({ where: { id: shop.variantId } })).productId;

    console.log('A  SETTINGS');
    const start = (more: Record<string, string>) => spawnSync(process.execPath, [...process.execArgv, '-e', "require('./src/config/env');console.log('STARTED')"], { env: { ...process.env, ...more }, encoding: 'utf8' });
    const [half, full] = [start({ S3_BUCKET: '' }), start({})];
    check('garage without S3_BUCKET: does not start, and says S3_BUCKET', !/STARTED/.test(half.stdout) && /S3_BUCKET/.test(half.stdout + half.stderr), (half.stdout + half.stderr).slice(-300));
    check('with every setting it starts', /STARTED/.test(full.stdout), full.stderr.slice(-300));

    console.log('B  THE UPLOAD LINK');
    const link = (await api.post(`/products/${productId}/images/upload-url`, { fileName: 'red saree (1).jpg' })).data?.data;
    check('the app gets a link to this backend and an address on our storage', link?.signedUrl?.startsWith('http://127.0.0.1:4046/api/v1/media/upload?token=') && link.publicUrl.startsWith(`${NEW}${C}/${productId}/`), link);
    const big = await photo(2400, 3200).withMetadata({ orientation: 6 }).toBuffer();
    const pre = await fetch(link.signedUrl, { method: 'OPTIONS', headers: { Origin: 'https://inventory.scaleezy.com', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-type,x-upsert' } });
    check('a browser of any origin may ask, without cookies', pre.status < 300 && pre.headers.get('access-control-allow-origin') === '*' && !pre.headers.get('access-control-allow-credentials'), pre.status);
    const text = await put(link.signedUrl, Buffer.from('<html>hello</html>'));
    check('a file that is no picture: 415 in words, whatever it calls itself', text.status === 415 && /not a picture/.test(text.data?.message), [text.status, text.data]);
    check('an SVG (can hold a script): 415', (await put(link.signedUrl, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'), 'image/png')).status === 415);
    check('nothing was saved by those', await sizeOfObject(link.storagePath) === null);
    const ok = await put(link.signedUrl, big, 'image/png', { Origin: 'https://inventory.scaleezy.com' });
    check('the picture is saved', ok.status === 200 && ok.headers['access-control-allow-origin'] === '*', [ok.status, ok.data]);
    const seen = await fetch(link.publicUrl);
    check('its address gives the same bytes, as a JPEG', Buffer.from(await seen.arrayBuffer()).equals(big) && seen.headers.get('content-type') === 'image/jpeg');
    const again = await put(link.signedUrl, await photo(50, 50).toBuffer());
    check('the same link a second time: 409, and the photo stays', again.status === 409 && await sizeOfObject(link.storagePath) === big.length, again.status);
    const [body, sig] = link.token.split('.');
    const forged = Buffer.from(JSON.stringify({ path: `${D}/x/y.jpg`, until: Date.now() + 9e5 })).toString('base64url');
    const wrong = [`${forged}.${sig}`, `${body}.`, body, '', `${body}.${sig}.x`, createUploadToken(`${C}/z.jpg`, Date.now() - 16 * 60_000)];
    const said = await Promise.all(wrong.map(t => put(`http://127.0.0.1:4046/api/v1/media/upload?token=${t}`, big).then(r => r.status)));
    check('changed, cut, empty and 16-minute-old links: 403', said.every(s => s === 403), said);
    check('no token at all: 403; reading the address: not an upload', (await put('http://127.0.0.1:4046/api/v1/media/upload', big)).status === 403 && await status('http://127.0.0.1:4046/api/v1/media/upload') >= 400);
    const huge = await put(`http://127.0.0.1:4046/api/v1/media/upload?token=${createUploadToken(`${C}/${productId}/huge.jpg`)}`, Buffer.alloc(21 * 1024 * 1024, 7)).catch(e => ({ status: e.code }));
    check('21 MB: refused', huge.status === 413 || huge.status === 'ECONNRESET' || huge.status === 'EPIPE', huge.status);
    const saved = await api.post(`/products/${productId}/images`, { url: link.publicUrl, storagePath: link.storagePath, fileName: 'red.jpg', fileSize: big.length, imageType: 'GALLERY' });
    check('the photo is on the product', saved.status < 300, [saved.status, saved.data]);
    const imageId = saved.data?.data?.id;

    console.log('C  SMALL COPIES');
    const small = (w: number, p = link.storagePath) => `${NEW}small/${w}/${p}.webp`;
    check('three small copies appear by themselves', await until(async () => (await Promise.all(SMALL_WIDTHS.map(w => status(small(w))))).every(s => s === 200)));
    const sizes = await Promise.all(SMALL_WIDTHS.map(async w => { const m = await sharp(Buffer.from(await (await fetch(small(w))).arrayBuffer())).metadata(); return [m.width, m.height, m.format]; }));
    check('1080, 540 and 240 wide, turned the way the camera said', JSON.stringify(sizes) === JSON.stringify([[1080, 810, 'webp'], [540, 405, 'webp'], [240, 180, 'webp']]), sizes);
    await putSmallCopies('t/little.jpg', await photo(300, 400).toBuffer());
    const little = await sharp(Buffer.from(await (await fetch(small(1080, 't/little.jpg'))).arrayBuffer())).metadata();
    check('a 300 px photo is not blown up', little.width === 300, little.width);
    // @ts-expect-error the shop app is plain JavaScript
    const shopPhoto = await import('../../shop/src/photo.js');
    const own = `https://images.domsglobal.co/inventory-images/${link.storagePath}`;
    const asked = shopPhoto.widths(own, shopPhoto.TILE) as string;
    check('the shop asks for exactly those names', asked === SMALL_WIDTHS.slice().reverse().map(w => `${own.replace('inventory-images/', `inventory-images/small/${w}/`)}.webp ${w}w`).join(', '), asked);
    check('...one picture: the nearest that is large enough', shopPhoto.sized(own, 240).includes('/small/240/') && shopPhoto.sized(own, 360).includes('/small/540/') && shopPhoto.sized(own, 1600).includes('/small/1080/'));
    const banner = shopPhoto.widths('https://images.domsglobal.co/inventory-images/shop-banners/a.jpg', shopPhoto.BANNER);
    check('a banner on a large screen is the banner itself', / https:\/\/images\.domsglobal\.co\/inventory-images\/shop-banners\/a\.jpg 2000w$/.test(banner), banner);
    const sup = 'https://izrz.supabase.co/storage/v1/object/public/inventory-images/a/b.jpg';
    check('a photo still at Supabase is asked for as before', shopPhoto.sized(sup, 540) === 'https://izrz.supabase.co/storage/v1/render/image/public/inventory-images/a/b.jpg?width=540&quality=82&resize=contain' && shopPhoto.widths(sup, [240]).startsWith('https://izrz.supabase.co/storage/v1/render/'));
    check('any other address is left alone', shopPhoto.sized('https://cdn.example.com/a.jpg', 540) === 'https://cdn.example.com/a.jpg' && shopPhoto.widths('https://cdn.example.com/a.jpg', [240]) === undefined);

    console.log('D  A PHOTO THAT MUST NOT STAY');
    await store.upload('tryon/me.jpg', await photo(600, 800).toBuffer(), { contentType: 'image/jpeg', cacheControl: 'no-store' }); await smallCopiesDone();
    const me = await fetch(`${NEW}tryon/me.jpg`);
    check('saved as never to be cached, without small copies', me.headers.get('cache-control') === 'no-store' && await status(small(240, 'tryon/me.jpg')) === 404, me.headers.get('cache-control'));
    await store.remove(['tryon/me.jpg']);
    check('gone after deleting', await status(`${NEW}tryon/me.jpg`) === 404);

    console.log('D2 BANNER, ICON AND LOGO, THROUGH THE APP');
    const wide = (await photo(1920, 640).toBuffer()).toString('base64'), square = (await photo(600, 600).toBuffer()).toString('base64');
    const named = await api.post('/online-shop/address', { slug: `own${Date.now().toString(36)}` });
    const madeBanner = await api.post('/online-shop/banners', { base64: wide });
    const bannerRow = await prisma.onlineShopBanner.findFirst({ where: { clientId: C } });
    check('a banner is saved on our storage, with its small copies', named.status < 300 && madeBanner.status < 300 && !!bannerRow?.imageUrl.startsWith(NEW) && await status(bannerRow!.imageUrl) === 200
      && await until(async () => await status(small(1080, bannerRow!.imagePath!)) === 200), [named.data, madeBanner.data]);
    const icon = await api.post('/online-shop/icon', { base64: square });
    const iconRow = await prisma.onlineShop.findUnique({ where: { clientId: C }, select: { iconUrl: true } });
    check('the shop icon too', icon.status < 300 && !!iconRow?.iconUrl?.startsWith(NEW) && await status(iconRow!.iconUrl!) === 200, icon.data);
    const logoLink = (await api.post('/branding/logo/upload-url', { fileName: 'logo.png' })).data?.data;
    const logoPut = await put(logoLink?.signedUrl, await sharp(Buffer.from(square, 'base64')).png().toBuffer(), 'image/png');
    const logoSet = await api.put('/branding/logo', { storagePath: logoLink?.storagePath });
    const logoRow = await prisma.clientSettings.findUnique({ where: { clientId: C }, select: { logoUrl: true } });
    check('and the logo', logoPut.status === 200 && logoSet.status < 300 && logoRow?.logoUrl === logoLink.publicUrl && await status(logoRow!.logoUrl!) === 200, [logoPut.status, logoSet.data]);
    await api.delete(`/online-shop/banners/${bannerRow?.id}`); await api.delete('/online-shop/icon'); await api.delete('/branding/logo');
    check('taken off again: all three files are gone', await until(async () => (await Promise.all([bannerRow!.imageUrl, iconRow!.iconUrl!, logoRow!.logoUrl!, small(1080, bannerRow!.imagePath!)].map(status))).every(x => x === 404)));
    await prisma.onlineShop.deleteMany({ where: { clientId: C } });

    console.log('E  OLD PHOTOS, STILL AT SUPABASE');
    const oldPath = `${C}/${productId}/1_old.jpg`, oldPhoto = await photo(300, 400).toBuffer();
    await old.upload(oldPath, oldPhoto, { contentType: 'image/jpeg' });
    const row = await prisma.productImage.create({ data: { productId, url: OLD + oldPath, storagePath: oldPath, imageType: 'GALLERY', orderIndex: 5, fileName: 'old.jpg' } as any });
    const turned = await api.post(`/products/images/${row.id}/rotate`, { turns: 1 });
    const after = await prisma.productImage.findUniqueOrThrow({ where: { id: row.id } });
    const t = after.url.startsWith(NEW) ? await sharp(Buffer.from(await (await fetch(after.url)).arrayBuffer())).metadata() : null;
    check('an old photo can be turned; the turned one is on our storage', turned.status < 300 && t?.width === 400 && t?.height === 300, [turned.status, turned.data, after.url]);
    await old.upload(`${C}/both.jpg`, oldPhoto, { contentType: 'image/jpeg' }); await store.upload(`${C}/both.jpg`, oldPhoto, { contentType: 'image/jpeg' }); await smallCopiesDone();
    const gone = await store.remove([`${C}/both.jpg`, `${C}/never-there.jpg`]);
    check('deleting removes both places and the small copies; a missing file is no error', !gone.error && await status(`${NEW}${C}/both.jpg`) === 404 && await status(`${OLD}${C}/both.jpg`) === 404 && await status(small(540, `${C}/both.jpg`)) === 404, gone);
    const del = await api.delete(`/products/images/${imageId}`);
    check('deleting in the app removes the photo and its small copies', del.status < 300 && await status(link.publicUrl) === 404 && await status(small(1080)) === 404, [del.status, del.data]);

    console.log('F  BOUTIQUE AND REVIEW PHOTOS');
    const { photoUploads, checkOwnPhotos } = await import('../services/boutique/more');
    const why = (urls: string[], c = C) => checkOwnPhotos(c, urls).then(() => 'passed', (e: any) => `${e.statusCode} ${e.message}`);
    const two = (await photoUploads({ clientId: C, name: 'T', can: ['products:write'] } as any, { files: [{ name: 'a', contentType: 'image/jpeg', size: 9 }, { name: 'b', contentType: 'image/jpeg', size: 9 }] })).files;
    check('asked for but not uploaded: refused in words', /was not uploaded/.test(await why([two[0].publicUrl])));
    check('uploaded at its link, then accepted at once', (await put(two[0].uploadUrl, oldPhoto)).status === 200 && await why([two[0].publicUrl]) === 'passed');
    await old.upload(`${C}/boutique/2026-12/x.jpg`, oldPhoto, { contentType: 'image/jpeg' });
    check('an old address is accepted too', await why([`${OLD}${C}/boutique/2026-12/x.jpg`]) === 'passed');
    check('another shop\'s photo, or a way round the folder: 403 at both places', (await Promise.all([[NEW, `${C}/a.jpg`], [OLD, `${C}/a.jpg`], [NEW, `${D}/../${C}/a.jpg`], [NEW, `${D}/%2e%2e/${C}/a.jpg`]].map(([b, p]) => why([b + p], D)))).every(w => w.startsWith('403')));
    check('a boutique\'s own website is left alone', await why(['https://cdn.example.com/a.jpg']) === 'passed');
    const noisy = await sharp({ create: { width: 2600, height: 2600, channels: 3, background: '#000', noise: { type: 'gaussian', mean: 128, sigma: 60 } } as any }).png().toBuffer();
    const over = await put(two[1].uploadUrl, noisy);
    check('over 10 MB: refused and removed', noisy.length > 10485760 && over.status === 200 && /over 10 MB/.test(await why([two[1].publicUrl])) && await status(two[1].publicUrl) === 404, [noisy.length, over.status]);

    console.log('G  THE SAME PHOTO AT ANOTHER ADDRESS');
    check('one spelling for both places; other addresses untouched', sameWherever(`${NEW}a/b.jpg`) === `${OLD}a/b.jpg` && sameWherever(`${OLD}a/b.jpg`) === `${OLD}a/b.jpg` && sameWherever('https://x.y/a.jpg') === 'https://x.y/a.jpg' && pathOfUrl('https://evil.example/inventory-images/a.jpg') === null);

    console.log('H  THE MOVE');
    const S = Date.now().toString(36);
    const mk = async (client: string, code: string, more = {}) => prisma.product.create({ data: { clientId: client, productCode: `${code}-${S}`, slug: `${code}-${S}`.toLowerCase(), title: code, category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 1, status: 'ACTIVE', ...more } as any });
    const [inUse, inBin, others] = [await mk(C, 'MV1'), await mk(C, 'MV2', { status: 'TRASHED', trashedAt: new Date() }), await mk(D, 'MV3')];
    const files = { shared: `${C}/${inUse.id}/1.jpg`, bin: `${C}/${inBin.id}/1.jpg`, other: `${D}/${others.id}/1.jpg`, missing: `${C}/${inUse.id}/gone.jpg`, ref: `${C}/${inUse.id}/ref.jpg`, extra: `${C}/${inUse.id}/extra.jpg`, logo: `${C}/branding/l.png`, banner: `shop-banners/${S}.jpg`, broken: `${C}/${inUse.id}/broken.jpg` };
    for (const [k, p] of Object.entries(files)) if (k !== 'missing') await old.upload(p, k === 'broken' ? Buffer.from('not a picture') : k === 'logo' ? await photo(500, 500).png().toBuffer() : await photo(700, 900).toBuffer(), { contentType: k === 'logo' ? 'image/png' : 'image/jpeg' });
    const img = (pid: string, p: string) => prisma.productImage.create({ data: { productId: pid, url: OLD + p, storagePath: p, imageType: 'GALLERY', orderIndex: 0 } as any });
    const rows = { a: await img(inUse.id, files.shared), sharedInBin: await img(inBin.id, files.shared), bin: await img(inBin.id, files.bin), other: await img(others.id, files.other), missing: await img(inUse.id, files.missing), broken: await img(inUse.id, files.broken) };
    await prisma.clientSettings.upsert({ where: { clientId: C }, create: { clientId: C, logoUrl: OLD + files.logo }, update: { logoUrl: OLD + files.logo } });
    await prisma.onlineShopBanner.create({ data: { clientId: C, imageUrl: OLD + files.banner, imagePath: files.banner, width: 1200, height: 400 } as any });
    const cols = await prisma.$queryRawUnsafe<{ column_name: string; udt_name: string }[]>(`SELECT column_name, udt_name FROM information_schema.columns WHERE table_name = 'photo_jobs' AND is_nullable = 'NO' AND column_default IS NULL`);
    const job: any = { id: `job-${S}`, client_id: C, product_id: inUse.id, source_image_url: OLD + files.shared, updated_at: new Date() };
    for (const c of cols) if (!(c.column_name in job)) job[c.column_name] = /int/.test(c.udt_name) ? 0 : /timestamp/.test(c.udt_name) ? new Date() : c.udt_name === 'jsonb' ? '[]' : c.udt_name === '_text' ? [] : 'x';
    job.status = 'DONE'; job.reference_urls = JSON.stringify([{ url: OLD + files.ref, role: "border's" }, { url: OLD + files.missing }]); job.extra_source_urls = [OLD + files.extra, 'https://cdn.example.com/x.jpg'];
    const names = Object.keys(job), types: Record<string, string> = Object.fromEntries((await prisma.$queryRawUnsafe<any[]>(`SELECT column_name, udt_name FROM information_schema.columns WHERE table_name = 'photo_jobs'`)).map(c => [c.column_name, c.udt_name]));
    await prisma.$executeRawUnsafe(`INSERT INTO photo_jobs (${names.join(',')}) VALUES (${names.map((n, i) => `$${i + 1}::${types[n]}`).join(',')})`, ...names.map(n => job[n])).catch(async e => { if (!/enum|invalid input/.test(String(e))) throw e; job.status = 'COMPLETED'; await prisma.$executeRawUnsafe(`INSERT INTO photo_jobs (${names.join(',')}) VALUES (${names.map((n, i) => `$${i + 1}::${types[n]}`).join(',')})`, ...names.map(n => job[n])); });
    const move = (...a: string[]) => { const r = spawnSync(process.execPath, [...process.execArgv, 'src/tools/moveMedia.ts', ...a], { env: { ...process.env, MEDIA_STORAGE_PROVIDER: 'supabase' }, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
    const url = async (r: { id: string }) => (await prisma.productImage.findUniqueOrThrow({ where: { id: r.id } })).url;
    check('a shop that does not exist: stops', move(`${C},nobody-here`).code === 1);
    const dry = move(C);
    check('counting: 7 photos, nothing copied', dry.code === 0 && /Would copy: 7 photos/.test(dry.out) && await sizeOfObject(files.shared) === null, dry.out.slice(-500));
    const cp = move(C, '--copy');
    check('--copy: files there, addresses unchanged', cp.code === 0 && /Copied: 6 photos\. There before: 0\. Missing at Supabase: 1\. Failed: 0/.test(cp.out) && await url(rows.a) === OLD + files.shared && await status(small(540, files.shared)) === 200, cp.out.slice(-600));
    const ap = move(C, '--apply');
    check('--apply: nothing copied twice (the unreadable file again), addresses changed', ap.code === 0 && /There before: 5/.test(ap.out) && await url(rows.a) === NEW + files.shared, ap.out.slice(-600));
    check('the same photo on a product in the bin changes with it', await url(rows.sharedInBin) === NEW + files.shared);
    check('a photo only in the bin, and another shop\'s, stay where they are', await url(rows.bin) === OLD + files.bin && await url(rows.other) === OLD + files.other && await sizeOfObject(files.bin) === null && await sizeOfObject(files.other) === null);
    check('a photo missing at Supabase keeps its address', await url(rows.missing) === OLD + files.missing);
    check('an unreadable file still moves, whole', await url(rows.broken) === NEW + files.broken && await status(NEW + files.broken) === 200);
    const [j] = await prisma.$queryRawUnsafe<any[]>('SELECT source_image_url s, reference_urls r, extra_source_urls e FROM photo_jobs WHERE id = $1', job.id);
    check('photo-studio jobs: source, list and references, each only where moved', j.s === NEW + files.shared && j.r[0].url === NEW + files.ref && j.r[0].role === "border's" && j.r[1].url === OLD + files.missing && j.e[0] === NEW + files.extra && j.e[1] === 'https://cdn.example.com/x.jpg', j);
    const settings = await prisma.clientSettings.findUniqueOrThrow({ where: { clientId: C } }), ban = await prisma.onlineShopBanner.findFirstOrThrow({ where: { clientId: C } });
    check('logo and banner', settings.logoUrl === NEW + files.logo && ban.imageUrl === NEW + files.banner);
    check('nothing was deleted at Supabase', await status(OLD + files.shared) === 200 && await status(OLD + files.logo) === 200);
    const twice = move(C, '--apply');
    check('run again: nothing left but the missing one', twice.code === 0 && /Copied: 0 photos\. There before: 0\. Missing at Supabase: 1/.test(twice.out) && /Changed: 0/.test(twice.out), twice.out.slice(-400));
  } finally { await shop.remove(); await other.remove(); await prisma.$disconnect(); }
  console.log(`\n${good} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

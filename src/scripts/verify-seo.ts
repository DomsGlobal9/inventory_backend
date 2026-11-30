/**
 * FOUND ON GOOGLE (PLAN-seo.md part 1, 30 Nov 2026), against the pure rules AND the real local shop pages
 * (http://shop.localhost:4036/<shop>):
 *
 *   A  the rules: titles (colour first, details the name does not say, the shop and city, never over 70 letters),
 *      descriptions (the shop's own when real; else from the details; never over 160), address words, the city from
 *      an address, photo descriptions, Google's product information (one price / a range / sold out), escaping
 *   B  a product page: title, description, canonical address with words, Google's product information (price, in
 *      stock), price tags, the page's own words before the app; the address with words opens the same page; sold out
 *      says so; a product taken off sale is "gone" (404, not listed); a title with markup cannot break the page
 *   C  the shop's front page: what it sells and where, Google's "Store"; robots.txt; the sitemap index; the shop's
 *      sitemap lists the product at exactly its canonical address; a closed shop has no sitemap
 *   D  Shopify's shape of a product (stock under stock.sellable) reads as in stock
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> SHOP_URL=http://shop.localhost:4036 npx tsx src/scripts/verify-seo.ts
 */
import http from 'node:http';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import * as seo from '../services/online-shop/seo';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
const SHOP = process.env.SHOP_URL || 'http://shop.localhost:4036';
let bad = 0, good = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};
// Node cannot look up *.localhost as a browser does: ask 127.0.0.1 and name the shop's host, as a browser would.
const get = (path: string) => new Promise<{ status: number; text: string; type: string }>((resolve, reject) => {
  const u = new URL(`${SHOP}${path}`);
  const req = http.request({ host: '127.0.0.1', port: Number(u.port || 80), path: u.pathname + u.search, headers: { Host: u.host } }, res => {
    let text = ''; res.setEncoding('utf8'); res.on('data', c => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode ?? 0, text, type: String(res.headers['content-type'] ?? '') }));
  });
  req.on('error', reject); req.end();
});
const tag = (html: string, re: RegExp) => html.match(re)?.[1] ?? null;
const titleOf = (h: string) => tag(h, /<title>([^<]*)<\/title>/);
const descOf = (h: string) => tag(h, /<meta name="description" content="([^"]*)"/);
const canonOf = (h: string) => tag(h, /<link rel="canonical" href="([^"]*)"/);
const ldOf = (h: string) => { const m = h.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/); try { return m ? JSON.parse(m[1]) : null; } catch { return 'BROKEN'; } };
const unesc = (s: string | null) => (s ?? '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const base: seo.SeoFacts = {
  productCode: 'PRD-000123', title: 'Kanchi silk saree', description: null, dressType: 'Saree', fabric: 'Pure Silk', craft: 'Zari Work',
  brand: null, occasions: ['Wedding', 'Festive'], weave: 'Kanchipuram', pattern: 'Temple motifs', border: 'Temple border', blouse: 'Blouse piece included',
  colours: ['Maroon'], prices: [12500], inStock: true, images: [{ url: 'https://x.test/a.jpg' }], shopName: 'Lakshmi Silks', city: 'Hyderabad'
};

async function main() {
  console.log('A. THE RULES');
  const t = seo.seoTitle(base);
  check(`title: "${t}"`, t.startsWith('Maroon Kanchi silk saree') && /Pure Silk/.test(t) && t.endsWith('| Lakshmi Silks, Hyderabad') && t.length <= 70, t);
  check('...does not repeat what the name says ("Kanchipuram" is in "Kanchi")', !/Kanchipuram/.test(t), t);
  const long = seo.seoTitle({ ...base, title: 'Bridal Kanchipuram pure silk saree with heavy zari and contrast pallu for the wedding day' });
  check(`a long name: cut at a word, never over 70 (${long.length})`, long.length <= 70 && !/\s\S{1,2}…$/.test(long), long);
  const d = seo.seoDescription(base);
  check(`description from the details: "${d}"`, /in pure silk with zari work/.test(d) && /blouse piece included/.test(d) && /For weddings and festivals/.test(d) && /₹12,500/.test(d) && /Lakshmi Silks, Hyderabad/.test(d) && d.length <= 160, d);
  const roomy = seo.seoDescription({ ...base, occasions: [], blouse: null });
  check(`...with room, the border is said too: "${roomy}"`, /and a temple border/.test(roomy) && roomy.length <= 160, roomy);
  const emb = seo.seoDescription({ ...base, title: 'Anarkali kurti', colours: ['Black'], fabric: 'Georgette', craft: 'Embroidered', weave: null, border: null, blouse: null, occasions: ['Party wear'] });
  check(`a craft that describes goes before the name: "${emb}"`, emb.startsWith('Black embroidered Anarkali kurti in georgette.') && !/with embroidered/.test(emb), emb);
  const metre = seo.seoDescription({ ...base, title: 'Mangalagiri cotton fabric', colours: ['Off white'], fabric: 'Cotton', craft: null, weave: null, border: null, blouse: null, occasions: [], prices: [280], soldBy: 'METRE' });
  check(`cloth by the metre: "₹280 a metre": "${metre}"`, /₹280 a metre\./.test(metre), metre);
  check('a name keeps its capitals after the colour ("Maroon Kanchi...")', seo.seoTitle(base).startsWith('Maroon Kanchi silk saree'));
  const own = 'A rich maroon Kanchipuram silk saree woven by hand in Kanchipuram, with a wide gold zari border and a temple pallu.';
  check('the shop\'s own description (a real one) is used as written', seo.seoDescription({ ...base, description: own }) === own);
  check('...a one-word description is not "a real one"', seo.seoDescription({ ...base, description: 'Nice' }) !== 'Nice');
  check('several prices: "From ₹…"', /From ₹9,000/.test(seo.seoDescription({ ...base, prices: [9000, 12500] })));
  check('sold out: said', /Sold out for now/.test(seo.seoDescription({ ...base, inStock: false })));
  const many = { ...base, colours: ['Maroon', 'Green', 'Gold'], occasions: [], blouse: null };
  check('several colours, with room: listed', /In maroon, green and gold/.test(seo.seoDescription(many)), seo.seoDescription(many));
  const tight = seo.seoDescription({ ...base, colours: ['Maroon', 'Green', 'Gold'] });
  check('...without room, the colour list goes first; what it is for, the price and the shop stay', !/In maroon/.test(tight) && /For weddings/.test(tight) && /₹12,500/.test(tight) && /Lakshmi Silks/.test(tight), tight);
  check('never over 160 letters, however much there is', seo.seoDescription({ ...base, title: 'x'.repeat(40), colours: ['a', 'b', 'c', 'd', 'e'], occasions: ['Wedding', 'Bridal', 'Festive'] }).length <= 160);
  check('address words: "maroon-kanchi-silk-saree"', seo.urlWords(base) === 'maroon-kanchi-silk-saree', seo.urlWords(base));
  check('...letters and digits only, never over 70', /^[a-z0-9-]+$/.test(seo.urlWords({ title: 'Saree <script> & "quotes" — Rs.5,000/- '.repeat(5), colours: [] })) && seo.urlWords({ title: 'a b '.repeat(60), colours: [] }).length <= 70);
  check('...a title with nothing usable: "product"', seo.urlWords({ title: '!!!', colours: [] }) === 'product');
  for (const [addr, want] of [['12 MG Road, Banjara Hills, Hyderabad 500034', 'Hyderabad'], ['Shop 4, Main Bazar, Warangal, Telangana', 'Warangal'], ['Plot 9, 500001', null], ['', null], [null, null]] as const) {
    check(`city from "${addr}": ${want}`, seo.cityFrom(addr as any) === want, seo.cityFrom(addr as any));
  }
  check('photo description: "Maroon Kanchi silk saree", then ", photo 2"', seo.photoAlt(base, {}, 0) === 'Maroon Kanchi silk saree' && seo.photoAlt(base, {}, 1) === 'Maroon Kanchi silk saree, photo 2', [seo.photoAlt(base, {}, 0), seo.photoAlt(base, {}, 1)]);
  const one = seo.productJsonLd(base, 'https://s/p', d) as any;
  check('Google information: Product, one price ₹12,500.00 INR, in stock, colour, fabric, the shop as brand', one['@type'] === 'Product' && one.offers['@type'] === 'Offer' && one.offers.price === '12500.00' && one.offers.priceCurrency === 'INR' && /InStock/.test(one.offers.availability) && one.color === 'Maroon' && one.material === 'Pure Silk' && one.brand.name === 'Lakshmi Silks', one);
  const range = seo.productJsonLd({ ...base, prices: [9000, 12500] }, 'u', d) as any;
  check('...a range of prices: AggregateOffer low 9000, high 12500', range.offers['@type'] === 'AggregateOffer' && range.offers.lowPrice === '9000.00' && range.offers.highPrice === '12500.00', range.offers);
  check('...sold out: OutOfStock', /OutOfStock/.test((seo.productJsonLd({ ...base, inStock: false }, 'u', d) as any).offers.availability));
  const evil = seo.ldScript({ name: '</script><script>alert(1)</script>' });
  check('a name with markup cannot close the script early', !/<\/script><script>/i.test(evil.slice(0, -9)) && JSON.parse(evil.replace(/^<script[^>]*>|<\/script>$/g, '')).name.includes('</script>'), evil);

  console.log('\nB. A PRODUCT PAGE (the real server)');
  const shop = await makeThrowawayShop('Seo');
  const C = shop.clientId;
  try {
    const S = Date.now().toString(36);
    const slug = `seo-${S}`;
    await prisma.stockLocation.update({ where: { id: shop.locationId }, data: { address: '12 MG Road, Banjara Hills, Hyderabad 500034', phone: '9848012345' } as any });
    await prisma.clientSettings.update({ where: { clientId: C }, data: { businessAddress: '12 MG Road, Banjara Hills, Hyderabad 500034' } as any }).catch(() => undefined);
    await prisma.onlineShop.upsert({ where: { clientId: C }, create: { clientId: C, slug, locationIds: [shop.locationId], isLive: true, acceptsOrders: true, payOnDelivery: true, displayName: 'Lakshmi Silks', grievanceName: 'Owner', grievancePhone: '9848012345', grievanceEmail: 'o@example.invalid' } as any, update: { slug, isLive: true, acceptsOrders: true, displayName: 'Lakshmi Silks' } as any });
    const code = `SEO-${S}`;
    const p = await prisma.product.create({ data: { clientId: C, productCode: code, slug: code.toLowerCase(), title: 'Kanchi silk saree', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Saree', fabric: 'Pure Silk', craft: 'Zari Work', basePrice: 12500, status: 'ACTIVE' as any, occasions: ['Wedding', 'Festive'], weave: 'Kanchipuram', border: 'Temple border', blouse: 'Blouse piece included' } as any });
    const v = await prisma.productVariant.create({ data: { clientId: C, productId: p.id, colorName: 'Maroon', size: 'Free', variantCode: `SEOV-${S}`, sku: `SEOS-${S}`, sellingPrice: 12500 } as any });
    await prisma.inventoryStock.create({ data: { clientId: C, variantId: v.id, locationId: shop.locationId, quantity: 3 } as any });
    await prisma.productImage.create({ data: { productId: p.id, variantId: v.id, url: 'https://izrzvdejtfhpzrxzkasu.supabase.co/storage/v1/object/public/inventory-images/sphl/0d0e9231-1517-4ed2-8094-e5d82230cac4/1792656390633_front.jpg', imageType: 'GALLERY', isPrimary: true } as any });

    const pg = await get(`/${slug}/p/${code}`);
    const T = unesc(titleOf(pg.text)), D = unesc(descOf(pg.text)), canon = canonOf(pg.text), ld = ldOf(pg.text);
    check(`title: "${T}"`, pg.status === 200 && T.startsWith('Maroon Kanchi silk saree') && T.includes('Lakshmi Silks, Hyderabad'), T);
    check(`description from the details: "${D}"`, /pure silk with zari work/.test(D) && /₹12,500/.test(D) && /For weddings and festivals/.test(D), D);
    check('canonical: the address with words', canon === `${SHOP}/${slug}/p/${code}/maroon-kanchi-silk-saree`, canon);
    check('Google information: ₹12,500, in stock, Maroon, Pure Silk, the photo', ld?.['@type'] === 'Product' && ld.offers?.price === '12500.00' && /InStock/.test(ld.offers?.availability) && ld.color === 'Maroon' && ld.material === 'Pure Silk' && ld.image?.length === 1, ld);
    check('price tags for previews (product:price:amount 12500.00 INR)', /property="product:price:amount" content="12500.00"/.test(pg.text) && /property="product:price:currency" content="INR"/.test(pg.text));
    check('the page\'s own words are in the HTML, before the app starts', /<div id="root"><main[^>]*><h1[^>]*>Maroon Kanchi silk saree/.test(pg.text), pg.text.match(/<div id="root">.{0,120}/)?.[0]);
    check('...and "index, follow"', /name="robots" content="index, follow"/.test(pg.text));
    const withWords = await get(`/${slug}/p/${code}/maroon-kanchi-silk-saree`);
    check('the address with words opens the same page (200, same canonical)', withWords.status === 200 && canonOf(withWords.text) === canon);
    const oldWords = await get(`/${slug}/p/${code}/some-old-words`);
    check('old or wrong words still open it, and point Google to the right address', oldWords.status === 200 && canonOf(oldWords.text) === canon);

    await prisma.inventoryStock.updateMany({ where: { variantId: v.id }, data: { quantity: 0 } });
    const sold = await get(`/${slug}/p/${code}`);
    check('sold out: Google is told OutOfStock, the description says so', /OutOfStock/.test(JSON.stringify(ldOf(sold.text))) && /Sold out for now/.test(unesc(descOf(sold.text))) && /product:availability" content="out of stock"/.test(sold.text), unesc(descOf(sold.text)));
    await prisma.inventoryStock.updateMany({ where: { variantId: v.id }, data: { quantity: 3 } });

    await prisma.product.update({ where: { id: p.id }, data: { title: 'Saree </script><script>alert(1)</script> "x"' } });
    const evilPage = await get(`/${slug}/p/${code}`);
    check('a name with markup: the page is not broken (no live script, the information still reads)', !/<script>alert\(1\)<\/script>/i.test(evilPage.text) && ldOf(evilPage.text) !== 'BROKEN' && ldOf(evilPage.text) !== null);
    await prisma.product.update({ where: { id: p.id }, data: { title: 'Kanchi silk saree' } });

    // Cloth by the metre: stored per centimetre (₹2.80), read and told as ₹280 a metre.
    const mcode = `SEOM-${S}`;
    const mp = await prisma.product.create({ data: { clientId: C, productCode: mcode, slug: mcode.toLowerCase(), title: 'Mangalagiri cotton fabric', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Fabric', fabric: 'Cotton', basePrice: 2.8, status: 'ACTIVE' as any, soldBy: 'METRE' } as any });
    const mv = await prisma.productVariant.create({ data: { clientId: C, productId: mp.id, colorName: 'Off white', size: 'Free', variantCode: `SEOMV-${S}`, sku: `SEOMS-${S}`, sellingPrice: 2.8 } as any });
    await prisma.inventoryStock.create({ data: { clientId: C, variantId: mv.id, locationId: shop.locationId, quantity: 4000 } as any });
    const mpage = await get(`/${slug}/p/${mcode}`);
    const mld = ldOf(mpage.text);
    check(`cloth by the metre: "₹280 a metre" (stored ₹2.80 a cm), Google told ₹280.00 for 1 MTR`, /₹280 a metre/.test(unesc(descOf(mpage.text))) && mld?.offers?.price === '280.00' && mld?.offers?.priceSpecification?.referenceQuantity?.unitCode === 'MTR', [unesc(descOf(mpage.text)), mld?.offers]);

    const goneCode = `SEOX-${S}`;
    const gone = await get(`/${slug}/p/${goneCode}`);
    check('a product that is not there (deleted, off sale): 404 and "noindex", the app still loads', gone.status === 404 && /name="robots" content="noindex"/.test(gone.text) && /<div id="root">/.test(gone.text), gone.status);

    console.log('\nC. THE SHOP, ROBOTS AND SITEMAPS');
    const home = await get(`/${slug}`);
    const HD = unesc(descOf(home.text)), hld = ldOf(home.text);
    check(`front page description: "${HD}"`, /Shop fabrics and sarees online from Lakshmi Silks, Hyderabad/.test(HD), HD);
    check('...title "Lakshmi Silks, Hyderabad | Shop online", canonical the shop\'s address', unesc(titleOf(home.text)) === 'Lakshmi Silks, Hyderabad | Shop online' && canonOf(home.text) === `${SHOP}/${slug}`, [titleOf(home.text), canonOf(home.text)]);
    check('...Google\'s "Store" with the address in Hyderabad', hld?.['@type'] === 'Store' && hld.address?.addressLocality === 'Hyderabad', hld);
    const robots = await get('/robots.txt');
    check('robots.txt: allows the shops, keeps out /_api/, names the sitemap', robots.status === 200 && /Disallow: \/_api\//.test(robots.text) && robots.text.includes(`Sitemap: ${SHOP}/sitemap.xml`), robots.text);
    const index = await get('/sitemap.xml');
    check('sitemap index: lists this shop\'s sitemap', index.status === 200 && /xml/.test(index.type) && index.text.includes(`${SHOP}/${slug}/sitemap.xml`), index.text.slice(0, 300));
    const sm = await get(`/${slug}/sitemap.xml`);
    check('the shop\'s sitemap: the front page and the product at exactly its canonical address, with a date', sm.status === 200 && sm.text.includes(`<loc>${SHOP}/${slug}</loc>`) && sm.text.includes(`<loc>${canon}</loc><lastmod>`), sm.text.slice(0, 600));
    await prisma.onlineShop.update({ where: { clientId: C }, data: { isLive: false } as any });
    const closed = await get(`/${slug}/sitemap.xml`);
    check('a closed shop: no sitemap (404), and gone from the index', closed.status === 404 && !(await get('/sitemap.xml')).text.includes(`/${slug}/sitemap.xml`), closed.status);

    console.log('\nD. SHOPIFY\'S SHAPE OF A PRODUCT');
    const f = await seo.seoFactsFor(C, { name: 'Lakshmi Silks', locationIds: [shop.locationId] }, { productCode: code, title: 'Kanchi silk saree', fabric: 'Pure Silk', variants: [{ colour: 'Maroon', price: 12500, stock: { sellable: true } }] });
    check('stock under stock.sellable reads as in stock, with the details from the database (Kanchipuram, occasions)', f.inStock === true && f.weave === 'Kanchipuram' && f.occasions.length === 2 && f.city === 'Hyderabad', f);
    check('...its Shopify title and description', seo.seoTitle(f).includes('Lakshmi Silks') && seo.seoDescription(f, 320).length <= 320);

    console.log('\nE. THE OWNER\'S OWN WORDS (part 2, the app\'s API)');
    await prisma.onlineShop.update({ where: { clientId: C }, data: { isLive: true } as any });
    const API = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
    const call = async (method: string, path: string, body?: unknown, token = shop.tokens.SUPER_ADMIN) => {
      const r = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'x-location-id': shop.locationId, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      const j: any = await r.json().catch(() => null);
      return { status: r.status, data: j?.data, message: j?.message as string | undefined };
    };
    const g0 = await call('GET', `/products/${p.id}/google`);
    check('GET /products/{id}/google: the title and description made from the details, the address, ₹12,500, in stock, nothing of the owner\'s', g0.status === 200 && g0.data?.title === g0.data?.auto.title && g0.data?.title.startsWith('Maroon Kanchi silk saree') && g0.data?.address?.endsWith(`/p/${code}/maroon-kanchi-silk-saree`) && g0.data?.price === 12500 && g0.data?.inStock === true && g0.data?.own.title === null, g0);
    const tooLong = await call('PATCH', `/products/${p.id}`, { seoTitle: 'x'.repeat(71) });
    check('a Google title over 70 letters: refused in words', tooLong.status === 400 && /70 letters/.test(JSON.stringify(tooLong)), tooLong);
    const tooMany = await call('PATCH', `/products/${p.id}`, { searchWords: Array.from({ length: 11 }, (_, i) => `word ${i}`) });
    check('11 search words: refused in words', tooMany.status === 400 && /Up to 10/.test(JSON.stringify(tooMany)), tooMany);
    const own = await call('PATCH', `/products/${p.id}`, { seoTitle: 'Bridal Kanchipuram Pattu Saree | Lakshmi Silks', seoDescription: 'Handwoven bridal pattu saree from Kanchipuram with a gold zari border. Order online from Lakshmi Silks, Hyderabad.', searchWords: ['pattu saree', 'Pattu Saree', 'bridal saree Hyderabad'] });
    const ownRow = await prisma.product.findUnique({ where: { id: p.id }, select: { seoTitle: true, seoDescription: true, searchWords: true } as any }) as any;
    check('the owner\'s title, description and search words saved; the same word twice kept once', own.status === 200 && ownRow.seoTitle === 'Bridal Kanchipuram Pattu Saree | Lakshmi Silks' && JSON.stringify(ownRow.searchWords) === '["pattu saree","bridal saree Hyderabad"]', ownRow);
    const ownPage = await get(`/${slug}/p/${code}`);
    check('the shop page uses them: title, description, and the search words in Google\'s information', unesc(titleOf(ownPage.text)) === 'Bridal Kanchipuram Pattu Saree | Lakshmi Silks' && /Handwoven bridal pattu saree/.test(unesc(descOf(ownPage.text))) && ldOf(ownPage.text)?.keywords === 'pattu saree, bridal saree Hyderabad', [titleOf(ownPage.text), ldOf(ownPage.text)?.keywords]);
    const g1 = await call('GET', `/products/${p.id}/google`);
    check('...the preview says so, and still offers the version from the details (for "Fill it for me")', g1.data?.own.title === 'Bridal Kanchipuram Pattu Saree | Lakshmi Silks' && g1.data?.auto.title.startsWith('Maroon Kanchi silk saree') && g1.data?.title === g1.data?.own.title, g1.data);
    // Room for them: no occasions or blouse on it for this check.
    await prisma.product.update({ where: { id: p.id }, data: { occasions: [], blouse: null } as any });
    const wordsOnly = await call('PATCH', `/products/${p.id}`, { seoTitle: null, seoDescription: null });
    const g2 = await call('GET', `/products/${p.id}/google`);
    check('with only search words kept, the made description says them: "Also: pattu saree, bridal saree Hyderabad."', wordsOnly.status === 200 && /Also: pattu saree, bridal saree Hyderabad\./.test(g2.data?.description ?? '') && (g2.data?.description ?? '').length <= 160, g2.data?.description);
    await prisma.product.update({ where: { id: p.id }, data: { occasions: ['Wedding', 'Festive'], blouse: 'Blouse piece included' } as any });
    const reset = await call('PATCH', `/products/${p.id}`, { seoTitle: null, seoDescription: null, searchWords: [] });
    const g3 = await call('GET', `/products/${p.id}/google`);
    check('"Fill it for me": everything back to the words made from the details', reset.status === 200 && g3.data?.title === g3.data?.auto.title && g3.data?.own.searchWords.length === 0, g3.data);
    // Another product with the same name, no photo on it: the warnings say so, in words.
    const twin = await prisma.product.create({ data: { clientId: C, productCode: `SEOT-${S}`, slug: `seot-${S}`, title: 'Kanchi silk saree', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Saree', basePrice: 9000, status: 'ACTIVE' as any } as any });
    const gt = await call('GET', `/products/${twin.id}/google`);
    check('warnings, in words: the same name as another product, no photo, a short description', gt.data?.ready === false && gt.data?.warnings.some((w: string) => /same name/.test(w)) && gt.data?.warnings.some((w: string) => /No photo/.test(w)) && gt.data?.warnings.some((w: string) => /short/.test(w)), gt.data?.warnings);
    const other = await makeThrowawayShop('SeoOther');
    try {
      const foreign = await call('GET', `/products/${p.id}/google`, undefined, other.tokens.SUPER_ADMIN);
      check('another shop cannot read it (404)', foreign.status === 404, foreign.status);

      console.log('\nF. WORST CASES');
      // Markup and quotes in the owner's own words: escaped in the page, safe in Google's information.
      await call('PATCH', `/products/${p.id}`, { seoTitle: 'Saree "special" <b>offer</b> & more', seoDescription: 'It\'s <script>x</script> & "quoted".', searchWords: ['</script><b>x', 'pattu & silk'] });
      const marked = await get(`/${slug}/p/${code}`);
      check('owner words with quotes and markup: escaped in the title and description, no live markup', /<title>Saree &quot;special&quot; &lt;b&gt;offer&lt;\/b&gt; &amp; more<\/title>/.test(marked.text) && !/<b>offer<\/b>/.test(marked.text) && !/<script>x<\/script>/.test(marked.text), marked.text.match(/<title>[^<]*<\/title>/)?.[0]);
      check('...and Google\'s information still reads, with the search words as written', ldOf(marked.text)?.keywords === '</script><b>x, pattu & silk', ldOf(marked.text));
      // A change to the name only keeps the owner's Google words.
      await call('PATCH', `/products/${p.id}`, { title: 'Kanchi silk saree (new)' });
      const kept = await prisma.product.findUnique({ where: { id: p.id }, select: { seoTitle: true, searchWords: true } as any }) as any;
      check('changing only the name keeps the owner\'s Google words', kept.seoTitle === 'Saree "special" <b>offer</b> & more' && kept.searchWords.length === 2, kept);
      await call('PATCH', `/products/${p.id}`, { title: 'Kanchi silk saree', seoTitle: null, seoDescription: null, searchWords: [] });
      // No price at all, and a price of 0: no price told to Google, nothing breaks.
      const np = await prisma.product.create({ data: { clientId: C, productCode: `SEON-${S}`, slug: `seon-${S}`, title: 'Plain dupatta', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Dupatta', basePrice: 0, status: 'ACTIVE' as any } as any });
      const npv = await prisma.productVariant.create({ data: { clientId: C, productId: np.id, colorName: 'White', size: 'Free', variantCode: `SEONV-${S}`, sku: `SEONS-${S}`, sellingPrice: 0 } as any });
      await prisma.inventoryStock.create({ data: { clientId: C, variantId: npv.id, locationId: shop.locationId, quantity: 2 } as any });
      const npPage = await get(`/${slug}/p/SEON-${S}`);
      const npld = ldOf(npPage.text);
      check('a price of 0: no price told to Google (no offers), no "₹0" in the description, the page works', [200, 404].includes(npPage.status) && (npPage.status === 404 || (!npld?.offers && !/₹0\b/.test(unesc(descOf(npPage.text))))), [npPage.status, npld?.offers, unesc(descOf(npPage.text))]);
      // A name in Telugu only: the address still has words ("product"), the title keeps the name.
      check('a name in Telugu only: address words "product", title keeps the name', seo.urlWords({ title: 'పట్టు చీర', colours: [] }) === 'product' && seo.seoTitle({ ...base, title: 'పట్టు చీర', colours: [] }).startsWith('పట్టు చీర'));
      check('a name of only emoji: still a title and an address', seo.urlWords({ title: '🌸✨', colours: [] }) === 'product' && seo.seoTitle({ ...base, title: '🌸✨', colours: [] }).length > 3);
      // Archived: gone from the sitemap, and its page says gone.
      await prisma.product.update({ where: { id: np.id }, data: { status: 'ARCHIVED' as any } });
      const smA = await get(`/${slug}/sitemap.xml`);
      const archived = await get(`/${slug}/p/SEON-${S}`);
      check('an archived product: gone from the sitemap, its page 404 + noindex', !smA.text.includes(`SEON-${S}`) && archived.status === 404 && /noindex/.test(archived.text), [smA.text.includes(`SEON-${S}`), archived.status]);
      // More than one page of products (48 a page): every one in the sitemap.
      const many = Array.from({ length: 55 }, (_, i) => i);
      for (const i of many) {
        const mp2 = await prisma.product.create({ data: { clientId: C, productCode: `SEOB-${i}-${S}`, slug: `seob-${i}-${S}`, title: `Cotton saree ${i}`, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Saree', basePrice: 900, status: 'ACTIVE' as any } as any });
        const mv2 = await prisma.productVariant.create({ data: { clientId: C, productId: mp2.id, colorName: 'Blue', size: 'Free', variantCode: `SEOBV-${i}-${S}`, sku: `SEOBS-${i}-${S}`, sellingPrice: 900 } as any });
        await prisma.inventoryStock.create({ data: { clientId: C, variantId: mv2.id, locationId: shop.locationId, quantity: 1 } as any });
      }
      const smBig = await get(`/${slug}/sitemap.xml`);
      const listed = many.filter(i => smBig.text.includes(`/p/SEOB-${i}-${S}/`)).length;
      check(`55 more products (two pages of 48): all 55 in the sitemap (found ${listed})`, listed === 55, listed);
      // Two open shops: both in the index.
      await prisma.onlineShop.upsert({ where: { clientId: other.clientId }, create: { clientId: other.clientId, slug: `seo2-${S}`, locationIds: [other.locationId], isLive: true, acceptsOrders: true, payOnDelivery: true, displayName: 'Second Shop', grievanceName: 'O', grievancePhone: '9848012345', grievanceEmail: 'o@example.invalid' } as any, update: { slug: `seo2-${S}`, isLive: true } as any });
      await prisma.stockLocation.update({ where: { id: other.locationId }, data: { address: '1 Road, Warangal', phone: '9848012345' } as any }).catch(() => undefined);
      const idx2 = await get('/sitemap.xml');
      check('two open shops: both sitemaps in the index', idx2.text.includes(`/${slug}/sitemap.xml`) && idx2.text.includes(`/seo2-${S}/sitemap.xml`), idx2.text.slice(0, 400));
    } finally { await removeShop(other.clientId).catch(() => undefined); }
  } finally {
    await removeShop(C).catch(e => console.error('cleanup failed', e));
  }
  console.log(`\n${good} passed, ${bad} failed`);
  await prisma.$disconnect();
  process.exit(bad ? 1 : 0);
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

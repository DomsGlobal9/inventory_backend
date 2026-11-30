import { prisma } from '../../lib/prisma';
import { factorOf } from '../../lib/units';

/**
 * Found on Google (PLAN-seo.md part 1, 30 Nov 2026; owner: "clients add products, they go to the online shop -- these
 * products also need SEO keywords and all that").
 *
 * Google ignores a hidden "keywords" box: what makes a product show up is the words it can SEE -- the page title, the
 * description, the address, the photo descriptions and the product information. The shop already gives us the best
 * of those words when it adds a product (dress type, fabric, craft, colour, occasion, saree type, border, blouse,
 * price), so everything here is BUILT from them, by rules, with no work for the shop and no AI (that waits for its
 * own service). The same words go to the shop's page, Google's product information and Shopify.
 *
 * Pure functions, except seoFactsFor() which reads the database once.
 */

export type SeoFacts = {
  productCode: string;
  title: string;
  description: string | null;
  dressType: string | null;
  fabric: string | null;
  craft: string | null;
  brand: string | null;
  occasions: string[];
  weave: string | null;      // shown as "Saree type"
  pattern: string | null;
  border: string | null;
  blouse: string | null;
  colours: string[];
  /** Selling prices of the colours and sizes a shopper can see. */
  prices: number[];
  /** true: something can be bought now; false: sold out; null: not known. */
  inStock: boolean | null;
  soldBy?: string | null;
  images: { url: string; colour?: string | null; kind?: string | null }[];
  shopName: string;
  city: string | null;
  /** The owner's own words (part 2, "On Google" on the product page). Empty: made from the details. */
  seoTitle?: string | null;
  seoDescription?: string | null;
  searchWords?: string[];
};

const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const has = (hay: string, word: string) => {
  const h = hay.toLowerCase(), w = word.toLowerCase();
  if (!w) return true;
  if (h.includes(w)) return true;
  // "Kanchi silk saree" already says "Kanchipuram"; "Pure silk" is said by "silk" when the title has it.
  return h.split(/[^a-z0-9]+/).some(t => t.length >= 5 && (w.includes(t) || t.includes(w)));
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

/** Cut at a word, never mid-word, and never leave a dangling comma or dash. */
export function fit(s: string, max: number): string {
  const t = clean(s);
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(' ');
  return (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:–-]+$/, '') + '…';
}

/** "Lakshmi Silks, Hyderabad" -- the shop, and its city when we know it. */
const shopLine = (f: SeoFacts) => (f.city ? `${f.shopName}, ${f.city}` : f.shopName);

/**
 * The page title Google shows as the blue link (about 60-70 letters seen). The product's own name first, with the
 * one colour in front; then the details the name does not already say, most searched first; then the shop.
 *   "Maroon Kanchi silk saree – Pure Silk, Zari Work | Lakshmi Silks, Hyderabad"
 */
export function seoTitle(f: SeoFacts, max = 70): string {
  if (clean(f.seoTitle)) return fit(clean(f.seoTitle), max);
  const name = clean(f.title) || clean(f.dressType) || 'Product';
  const colour = f.colours.length === 1 && !has(name, f.colours[0]) ? `${cap(clean(f.colours[0]))} ` : '';
  const head = `${colour}${cap(name)}`;
  const tail = ` | ${shopLine(f)}`;
  const extras = [f.weave, f.fabric, f.craft, f.border].map(clean).filter(Boolean).filter((x, i, a) => !has(head, x) && a.indexOf(x) === i);
  let out = head;
  for (const x of extras) {
    const next = out === head ? `${head} – ${x}` : `${out}, ${x}`;
    if ((next + tail).length > max) break;
    out = next;
  }
  if ((out + tail).length <= max) return out + tail;
  if ((out + ` | ${f.shopName}`).length <= max) return out + ` | ${f.shopName}`;
  return fit(out, max);
}

/**
 * The two lines under the link (about 150-160 letters). The shop's own description when it wrote a real one;
 * otherwise said from the details:
 *   "Maroon kanchi silk saree in pure silk with zari work, blouse piece included. For weddings and festivals. ₹12,500.
 *    Order online from Lakshmi Silks, Hyderabad."
 */
export function seoDescription(f: SeoFacts, max = 160): string {
  if (clean(f.seoDescription)) return fit(clean(f.seoDescription), max);
  const own = clean(f.description);
  if (own.length >= 60) return fit(own, max);
  const name = clean(f.title) || clean(f.dressType) || 'This piece';
  const colourWord = f.colours.length === 1 && !has(name, f.colours[0]) ? `${cap(clean(f.colours[0]))} ` : '';
  // A craft that DESCRIBES ("Embroidered", "Block Printed", "Woven") goes before the name; a thing ("Zari Work",
  // "Ikat") comes after it with "with" -- "with embroidered" is not English (30 Nov 2026, seen on a demo shop).
  const craftWord = clean(f.craft);
  const describes = !!craftWord && isDescribing(craftWord) && !has(name, craftWord);
  const what = `${colourWord}${describes ? `${colourWord ? craftWord.toLowerCase() : cap(craftWord.toLowerCase())} ` : ''}${cap(name)}`;
  const fabric = f.fabric && !has(what, f.fabric) ? `in ${clean(f.fabric).toLowerCase()}` : '';
  const craft = f.craft && !describes && !has(what, f.craft) ? `with ${clean(f.craft).toLowerCase()}` : '';
  const border = f.border && !/^no /i.test(clean(f.border)) ? `${craft ? 'and' : 'with'} a ${clean(f.border).toLowerCase()}` : '';
  const blouse = f.blouse && !/^no /i.test(clean(f.blouse)) ? `, ${clean(f.blouse).toLowerCase()}` : '';
  const colours = f.colours.length > 1 ? `In ${listOf(f.colours.slice(0, 4).map(c => clean(c).toLowerCase()))}${f.colours.length > 4 ? ' and more' : ''}.` : '';
  const occ = f.occasions.length ? `For ${listOf(f.occasions.slice(0, 3).map(o => occasionWord(o)))}.` : '';
  const price = priceWords(f.prices, f.soldBy);
  const stock = f.inStock === false ? 'Sold out for now.' : '';
  // Everything, then the least important left out one at a time until it fits (owner: price, what it is, what it is
  // for and whose shop always stay; sold out is never left out).
  // Left out only when the WHOLE phrase is already said ("pattu saree" is not said by "silk saree").
  const words = (f.searchWords ?? []).map(clean).filter(w => w && !what.toLowerCase().includes(w.toLowerCase()));
  const also = words.length ? `Also: ${words.slice(0, 4).join(', ')}.` : '';
  const say = (o: { colours: boolean; border: boolean; blouse: boolean; city: boolean; occ: boolean; order: boolean; also: boolean }) => [
    `${what}${[fabric, craft, o.border ? border : ''].filter(Boolean).map(x => ` ${x}`).join('')}${o.blouse ? blouse : ''}.`,
    o.colours ? colours : '', o.occ ? occ : '', price ? `${price}.` : '', stock, o.also ? also : '',
    `${o.order ? 'Order online from' : 'From'} ${o.city ? shopLine(f) : f.shopName}.`
  ].filter(Boolean).join(' ');
  const all = { colours: true, border: true, blouse: true, city: true, occ: true, order: true, also: true };
  // The owner's own search words outrank the made-up extras (colour list, border, "Order online"): they chose them.
  const drops: (keyof typeof all)[] = ['colours', 'border', 'order', 'also', 'blouse', 'city', 'occ'];
  let o = { ...all };
  let out = say(o);
  for (const d of drops) {
    if (out.length <= max) break;
    o = { ...o, [d]: false };
    out = say(o);
  }
  return out.length <= max ? out : fit(out, max);
}

const listOf = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
/** "Wedding" -> "weddings", "Festive" -> "festivals", "Party wear" -> "parties": read as a sentence. */
function occasionWord(o: string): string {
  const w = clean(o).toLowerCase();
  const said: Record<string, string> = { wedding: 'weddings', bridal: 'brides', festive: 'festivals', 'party wear': 'parties', 'daily wear': 'daily wear', 'office wear': 'the office', casual: 'casual wear' };
  return said[w] ?? w;
}
function priceWords(prices: number[], soldBy?: string | null): string {
  const ok = prices.filter(p => Number.isFinite(p) && p > 0);
  if (!ok.length) return '';
  const lo = Math.min(...ok), hi = Math.max(...ok);
  // Cloth by the metre: the price is a metre's, never the piece's.
  const per = soldBy === 'METRE' ? ' a metre' : soldBy && soldBy !== 'PIECE' ? ` a ${String(soldBy).toLowerCase()}` : '';
  return lo === hi ? `${inr(lo)}${per}` : `From ${inr(lo)}${per}`;
}

/** "Embroidered", "Block Printed", "Woven", "Plain", "Sequined": words that describe, so they go before the name. */
function isDescribing(craft: string): boolean {
  const last = craft.trim().split(/\s+/).pop()!.toLowerCase();
  return /ed$/.test(last) || ['plain', 'woven', 'handloom', 'handwoven', 'printed', 'embroidered'].includes(last);
}

/** What a photo shows, for Google Images and for people who cannot see it: "Maroon Kanchi silk saree, front view". */
export function photoAlt(f: SeoFacts, img: { colour?: string | null; kind?: string | null; view?: string | null }, n: number): string {
  const name = clean(f.title) || clean(f.dressType) || 'Product';
  const colour = clean(img.colour) || (f.colours.length === 1 ? clean(f.colours[0]) : '');
  const base = colour && !has(name, colour) ? `${cap(colour)} ${name}` : cap(name);
  const view = clean(img.view);
  return `${base}${view ? `, ${view} view` : n > 0 ? `, photo ${n + 1}` : ''}`;
}

/** The words in the address after the product code: "maroon-kanchi-silk-saree". Letters and digits only. */
export function urlWords(f: Pick<SeoFacts, 'title' | 'colours'>): string {
  const colour = f.colours.length === 1 && !has(f.title, f.colours[0]) ? `${f.colours[0]} ` : '';
  const words = `${colour}${f.title}`
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  // At most 70 letters, cut between words.
  const short = words.length <= 70 ? words : words.slice(0, 70).replace(/-[^-]*$/, '');
  return short || 'product';
}

/** "12 MG Road, Banjara Hills, Hyderabad 500034" -> "Hyderabad". Null when unsure. */
export function cityFrom(address: string | null | undefined): string | null {
  const parts = String(address ?? '').split(/[,\n]/).map(s => s.replace(/\b\d{6}\b/g, '').replace(/[-–]+\s*$/, '').trim()).filter(Boolean);
  const last = parts[parts.length - 1] ?? '';
  if (!last || last.length > 25 || /\d/.test(last) || !/^[A-Za-z][A-Za-z .]+$/.test(last)) return null;
  if (/^(india|telangana|andhra pradesh|karnataka|tamil nadu|kerala|maharashtra|gujarat|delhi|west bengal|odisha|rajasthan|punjab|uttar pradesh|madhya pradesh|bihar|goa)$/i.test(last)) {
    const before = parts[parts.length - 2] ?? '';
    return before && before.length <= 25 && /^[A-Za-z][A-Za-z .]+$/.test(before) ? before : null;
  }
  return last;
}

/**
 * Google's product information (schema.org Product, as JSON-LD): name, photos, price, in stock or not, colour,
 * fabric, the shop. With it Google can show the price and "In stock" beside the photo in its results.
 */
export function productJsonLd(f: SeoFacts, url: string, description: string) {
  const prices = f.prices.filter(p => Number.isFinite(p) && p > 0);
  const availability = f.inStock === false ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock';
  // Cloth by the metre: the price is for ONE metre, and Google is told so.
  const perMetre = f.soldBy === 'METRE' ? (price: number) => ({ priceSpecification: { '@type': 'UnitPriceSpecification', price: price.toFixed(2), priceCurrency: 'INR', referenceQuantity: { '@type': 'QuantitativeValue', value: 1, unitCode: 'MTR' } } }) : () => ({});
  const seller = { '@type': 'Organization', name: f.shopName };
  const offers = !prices.length ? undefined
    : prices.length === 1 || Math.min(...prices) === Math.max(...prices)
      ? { '@type': 'Offer', url, priceCurrency: 'INR', price: Math.min(...prices).toFixed(2), availability, itemCondition: 'https://schema.org/NewCondition', seller, ...perMetre(Math.min(...prices)) }
      : { '@type': 'AggregateOffer', url, priceCurrency: 'INR', lowPrice: Math.min(...prices).toFixed(2), highPrice: Math.max(...prices).toFixed(2), offerCount: prices.length, availability, seller };
  const ld: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: clean(f.title),
    description,
    sku: f.productCode,
    image: f.images.filter(i => /^https?:\/\//.test(i.url)).slice(0, 8).map(i => i.url),
    brand: { '@type': 'Brand', name: clean(f.brand) || f.shopName },
    ...(f.colours.length === 1 ? { color: clean(f.colours[0]) } : f.colours.length > 1 ? { color: f.colours.slice(0, 6).map(clean).join(', ') } : {}),
    ...(f.fabric ? { material: clean(f.fabric) } : {}),
    ...(f.dressType ? { category: clean(f.dressType) } : {}),
    ...((f.searchWords ?? []).length ? { keywords: (f.searchWords ?? []).map(clean).filter(Boolean).join(', ') } : {}),
    ...(offers ? { offers } : {})
  };
  return ld;
}

/** The shop itself, on its front page (schema.org Store). */
export function shopJsonLd(shop: { name: string; url: string; logoUrl?: string | null; city?: string | null; address?: string | null; phone?: string | null; description: string }) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Store',
    name: shop.name,
    url: shop.url,
    description: shop.description,
    ...(shop.logoUrl && /^https:\/\//.test(shop.logoUrl) ? { logo: shop.logoUrl, image: shop.logoUrl } : {}),
    ...(shop.phone ? { telephone: shop.phone } : {}),
    ...(shop.address ? { address: { '@type': 'PostalAddress', streetAddress: shop.address, ...(shop.city ? { addressLocality: shop.city } : {}), addressCountry: 'IN' } } : {})
  };
}

/** A `<script type="application/ld+json">` that cannot be broken out of by anything a shop typed. */
export function ldScript(data: unknown): string {
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<script type="application/ld+json">${json}</script>`;
}

/**
 * The shop's name and city, and the product's details that the shopper-facing answer does not carry (occasion,
 * saree type, pattern, border, blouse). One read.
 */
export async function seoFactsFor(
  clientId: string,
  shop: { name: string; locationIds?: string[]; address?: string | null },
  product: { productCode: string; title: string; description?: string | null; dressType?: string | null; fabric?: string | null; craft?: string | null; brand?: string | null; soldBy?: string | null; images?: any[]; variants?: any[] }
): Promise<SeoFacts> {
  const [row, store] = await Promise.all([
    prisma.product.findFirst({ where: { clientId, productCode: product.productCode }, select: { occasions: true, weave: true, pattern: true, border: true, blouse: true, seoTitle: true, seoDescription: true, searchWords: true } }).catch(() => null),
    shop.locationIds?.length ? prisma.stockLocation.findFirst({ where: { clientId, id: { in: shop.locationIds } }, select: { address: true } }).catch(() => null) : Promise.resolve(null)
  ]);
  const variants = product.variants ?? [];
  const colours = [...new Set(variants.map((v: any) => clean(v.colour ?? v.colorName)).filter(Boolean))] as string[];
  // The shop's answer says `sellable`; the catalogue (Shopify's push) says `stock.sellable`.
  const canSell = (v: any) => (typeof v.sellable === 'boolean' ? v.sellable : v.stock?.sellable);
  const sellable = variants.filter((v: any) => canSell(v) !== false);
  return {
    productCode: product.productCode,
    title: clean(product.title),
    description: product.description ?? null,
    dressType: product.dressType ?? null,
    fabric: product.fabric ?? null,
    craft: product.craft ?? null,
    brand: product.brand ?? null,
    occasions: (row as any)?.occasions ?? [],
    weave: (row as any)?.weave ?? null,
    pattern: (row as any)?.pattern ?? null,
    border: (row as any)?.border ?? null,
    blouse: (row as any)?.blouse ?? null,
    colours,
    // Cloth is priced per centimetre in ScaleEzy: the price a shopper reads (and Google is told) is a metre's (x100),
    // as the shop app shows it (shop/src/units.js shownPrice). A piece is x1.
    prices: (sellable.length ? sellable : variants).map((v: any) => Math.round(Number(v.price ?? v.sellingPrice) * factorOf(product.soldBy) * 100) / 100).filter((n: number) => Number.isFinite(n)),
    inStock: variants.length ? variants.some((v: any) => canSell(v) === true) : null,
    soldBy: product.soldBy ?? null,
    images: (product.images ?? []).map((i: any) => ({ url: i.url, colour: variants.find((v: any) => v.variantCode && v.variantCode === i.variantCode)?.colour ?? null, kind: i.kind ?? null })),
    shopName: shop.name,
    // The shop's own seller address first (what it prints on bills), else the store's.
    city: cityFrom(shop.address) ?? cityFrom(store?.address),
    seoTitle: (row as any)?.seoTitle ?? null,
    seoDescription: (row as any)?.seoDescription ?? null,
    searchWords: (row as any)?.searchWords ?? []
  };
}

/**
 * "On Google" on the product page (part 2): how the product looks on Google now, what would be made from its details
 * (for "Fill it for me"), and what to fix. Read from the database, whether or not the shop has an online shop yet.
 */
export async function googlePreview(clientId: string, productId: string) {
  const p = await prisma.product.findFirst({
    where: { clientId, id: productId },
    select: {
      productCode: true, title: true, description: true, dressType: true, fabric: true, craft: true, brand: true, soldBy: true,
      variants: { select: { id: true, colorName: true, sellingPrice: true, variantCode: true } },
      images: { select: { url: true, imageType: true } }
    }
  } as any) as any;
  if (!p) return null;
  const [shop, settings, stock, variantPhotos] = await Promise.all([
    prisma.onlineShop.findUnique({ where: { clientId }, select: { slug: true, displayName: true, locationIds: true } }).catch(() => null),
    prisma.clientSettings.findUnique({ where: { clientId }, select: { businessName: true, businessAddress: true } }).catch(() => null),
    prisma.inventoryStock.groupBy({ by: ['variantId'], where: { clientId, variantId: { in: p.variants.map((v: any) => v.id) } }, _sum: { quantity: true } }).catch(() => [] as any[]),
    prisma.productImage.count({ where: { variant: { productId } } }).catch(() => 0)
  ]);
  const qty = new Map((stock as any[]).map(r => [r.variantId, Number(r._sum.quantity ?? 0)]));
  const variants = p.variants.map((v: any) => ({ colour: v.colorName, price: Number(v.sellingPrice), variantCode: v.variantCode, sellable: (qty.get(v.id) ?? 0) > 0 }));
  const name = String(shop?.displayName ?? settings?.businessName ?? '').trim() || 'Your shop';
  const f = await seoFactsFor(clientId, { name, locationIds: shop?.locationIds ?? [], address: settings?.businessAddress ?? null },
    { ...p, images: p.images.filter((i: any) => i.imageType !== 'RAW_UPLOAD'), variants });
  const auto: SeoFacts = { ...f, seoTitle: null, seoDescription: null };
  const base = process.env.SHOP_BASE_URL ? String(process.env.SHOP_BASE_URL).replace(/\/+$/, '') : '';
  const address = shop?.slug && base ? `${base}/${shop.slug}/p/${encodeURIComponent(p.productCode)}/${urlWords(f)}` : null;

  // What to fix, in the shop's words.
  const warnings: string[] = [];
  const title = seoTitle(f);
  const description = seoDescription(f);
  if (!shop) warnings.push('Your shop has no online shop yet, so Google cannot find this product. Set it up in Settings → Online shop.');
  if (!p.images.length && !variantPhotos) warnings.push('No photo: Google shows products with a photo first. Add one.');
  if (description.length < 70) warnings.push('The description is short. Fill in the fabric, work and occasion, or write your own.');
  const same = await prisma.product.findMany({ where: { clientId, id: { not: productId }, status: 'ACTIVE' as any, title: { equals: p.title, mode: 'insensitive' } }, select: { productCode: true, seoTitle: true }, take: 3 }).catch(() => [] as any[]);
  if (!clean(f.seoTitle) && same.some((s: any) => !clean(s.seoTitle))) {
    warnings.push(`Another product has the same name ("${clean(p.title)}"). Google may show only one: give this one its own title, or add what makes it different.`);
  }
  return {
    title, description, address,
    price: f.prices.length ? Math.min(...f.prices) : null,
    perMetre: f.soldBy === 'METRE',
    inStock: f.inStock,
    own: { title: f.seoTitle ?? null, description: f.seoDescription ?? null, searchWords: f.searchWords ?? [] },
    auto: { title: seoTitle(auto), description: seoDescription(auto) },
    warnings,
    ready: warnings.length === 0
  };
}


import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { onlineShop } from '../services/online-shop';
import shopPublicRoutes from './shop-public.routes';
import * as reelLinks from '../services/reel-links';
import * as seo from '../services/online-shop/seo';
import { prisma } from '../lib/prisma';

/**
 * Serving the shop a customer sees, at `shop.scaleezy.com/<slug>`.
 *
 * Why the backend and not a static host: a shop's whole way of selling in Phase 1 is to send its
 * link on WhatsApp. WhatsApp fetches that page to draw its preview card -- the shop's name and a
 * photo -- and a single-page app hands it an empty shell, so the message arrives as a bare link
 * that looks like spam and nobody taps. The tags have to be in the HTML, per shop, which means
 * whatever serves the page needs the data.
 *
 * The app itself is a plain static bundle (`shop/dist`), so putting a CDN in front of this later
 * changes nothing in the app.
 */

const router = Router();

/*
 * The shopper-facing app, built from `shop/` in this repo (its own module, like whatsapp-service).
 * It has to live inside this service because this service serves it: a shop link opened in
 * WhatsApp needs the page's OG tags filled in for THAT shop before any JavaScript runs, which a
 * static host cannot do.
 *
 * `../../shop/dist` lands in the same place either way: from `src/routes` while developing, and
 * from `dist/routes` once compiled.
 */
const SHOP_DIST = path.resolve(__dirname, '../../shop/dist');
const INDEX = path.join(SHOP_DIST, 'index.html');

/** Nothing a shop types may become markup in its own page, or anyone else's. */
const esc = (s: string) =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * The bundle's own tags, replaced with this shop's.
 *
 * Read fresh in development so an edit shows without a restart, and once in production because it
 * never changes between deploys and a shopper should not wait on a disk read.
 */
let cached: string | null = null;
function shell(): string | null {
  if (process.env.NODE_ENV === 'production' && cached) return cached;
  if (!existsSync(INDEX)) return null;
  const html = readFileSync(INDEX, 'utf8');
  if (process.env.NODE_ENV === 'production') cached = html;
  return html;
}

/**
 * The shop's own logo as the page's icon.
 *
 * Without this the tab, the bookmark and the phone's home screen all show the browser's blank
 * default -- and a shopper who keeps three shops open has no way to tell which tab is which. The
 * logo is already uploaded and already shown at the top of the page, so this costs the shop
 * nothing and is theirs rather than ours: putting a ScaleEzy mark on a client's shop would be
 * claiming their page, which it is not.
 *
 * Only https, and only from the picture storage's shape of URL as far as the browser is concerned
 * -- the page's own Content-Security-Policy governs it as an image (`img-src`), which is why this
 * works at all with a logo hosted on another host.
 *
 * No `type` attribute on purpose: the logos are PNG, JPEG or WebP depending on what the shop
 * uploaded, and a wrong type is worse than none -- browsers sniff the file anyway, and a declared
 * type that disagrees makes some of them drop the icon entirely.
 */
function iconTags(logoUrl?: string | null): string[] {
  const url = String(logoUrl ?? '').trim();
  if (!/^https:\/\//i.test(url)) return [];
  return [
    `<link rel="icon" href="${esc(url)}" />`,
    // What iOS uses when a shopper adds the shop to their home screen.
    `<link rel="apple-touch-icon" href="${esc(url)}" />`
  ];
}

function withTags(
  html: string,
  tags: Record<string, string>,
  title: string,
  description: string,
  logoUrl?: string | null,
  /**
   * Found on Google (PLAN-seo.md, 30 Nov 2026): `head` -- the canonical address and Google's product information,
   * already safe markup; `body` -- the page's own words (escaped by the caller) inside #root, so Google reads them
   * before any JavaScript runs. The app replaces them the moment it starts.
   */
  more: { head?: string[]; body?: string } = {}
) {
  const meta = [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}" />`,
    ...iconTags(logoUrl),
    ...Object.entries(tags).map(([k, v]) =>
      (k.startsWith('og:') || k.startsWith('article:') || k.startsWith('product:')
        ? `<meta property="${esc(k)}" content="${esc(v)}" />`
        : `<meta name="${esc(k)}" content="${esc(v)}" />`)),
    ...(more.head ?? [])
  ].join('\n    ');

  const out = html
    .replace(/<title>[\s\S]*?<\/title>/i, '')
    .replace(/<meta\s+name="description"[^>]*>/i, '')
    .replace(/<link\s+rel="(?:icon|apple-touch-icon)"[^>]*>/gi, '')
    .replace('</head>', `  ${meta}\n  </head>`);
  return more.body ? out.replace('<div id="root"></div>', `<div id="root">${more.body}</div>`) : out;
}

/** The page's own words for Google, plain: a heading and a line, shown for the moment before the app starts. */
const firstWords = (heading: string, line: string) =>
  `<main style="max-width:720px;margin:40px auto;padding:0 16px;font-family:system-ui,sans-serif;color:#333"><h1 style="font-size:22px">${esc(heading)}</h1><p>${esc(line)}</p></main>`;

/**
 * A shop's page, or one of its products.
 *
 * A closed or unknown shop still gets the app -- it has its own words for both, and they are
 * kinder than a bare error page -- but the preview tags say nothing about a shop that is not
 * open, so a stale link shared onwards does not advertise a shut shop.
 */
async function page(req: Request, res: Response) {
  const html = shell();
  if (!html) {
    return res.status(503).type('text/plain').send('The shop is not built yet. Run `npm run build` in shop/.');
  }

  const slug = String(req.params.slug ?? '');
  const shop = await onlineShop.publicShop(slug).catch(() => ({ state: 'UNKNOWN' as const }));

  res.set('Cache-Control', 'no-store');

  if (shop.state !== 'OPEN') {
    // No preview worth drawing, and deliberately nothing that names a shop which is not open.
    return res.type('html').send(withTags(html, { robots: 'noindex' }, 'Shop', 'This shop is not open.'));
  }

  const origin = `${req.protocol}://${req.get('host')}`;
  let url = `${origin}${req.originalUrl}`;
  const code = String(req.params.productCode ?? '');
  let title = shop.name;
  let description = `Shop online with ${shop.name}.`;
  // Found on Google (PLAN-seo.md): one address per page (canonical), Google's information, the page's own words.
  let canonical = `${origin}/${encodeURIComponent(slug)}`;
  const head: string[] = [];
  const extraTags: Record<string, string> = {};
  let body = '';
  let gone = false;
  const city = seo.cityFrom(shop.seller?.address);
  /*
   * The picture WhatsApp shows beside the link. The shop's first banner is the shop's own choice
   * of what it looks like, so it comes before the old single banner picture and before the logo --
   * a logo on its own makes a rather flat preview next to a photograph of a saree.
   */
  let image = shop.banners?.[0]?.imageUrl ?? shop.bannerUrl ?? shop.logoUrl ?? '';

  // A reel link (PLAN-reel-links.md): its title, and the first photographed piece, which is what the reel showed.
  const lookCode = String(req.params.lookCode ?? '');
  if (lookCode) {
    const look = await reelLinks.forShopper(shop.clientId, lookCode).catch(() => null);
    if (look?.available) {
      // The first piece that HAS a photograph (17 Nov 2026): a reel opening with an unphotographed piece previewed as the banner.
      const first = (await onlineShop.publicPieces(shop, look.pieces.map(p => p.productCode)).catch(() => [] as any[]))
        .find((p: any) => p.images?.length) as any;
      title = `${look.title} · ${shop.name}`;
      description = `${look.pieces.length} ${look.pieces.length === 1 ? 'piece' : 'pieces'} from our reel. Shop them at ${shop.name}.`;
      image = first?.images?.find((i: { isPrimary?: boolean }) => i.isPrimary)?.url ?? first?.images?.[0]?.url ?? image;
    }
  } else if (req.params.reels) {
    title = `Shop our reels · ${shop.name}`;
    description = `Every piece from ${shop.name}'s reels, reel by reel.`;
    canonical = `${origin}/${encodeURIComponent(slug)}/reels`;
  }

  if (code) {
    const product = await onlineShop.publicProduct(shop, code).catch(() => null);
    if (product) {
      // Title, description and Google's product information, built from the product's details (seo.ts).
      const f = await seo.seoFactsFor(shop.clientId, { name: shop.name, locationIds: shop.locationIds, address: shop.seller?.address }, product as any);
      title = seo.seoTitle(f);
      description = seo.seoDescription(f);
      canonical = `${origin}/${encodeURIComponent(slug)}/p/${encodeURIComponent(product.productCode)}/${seo.urlWords(f)}`;
      url = canonical;
      image = product.images?.find((i: { isPrimary?: boolean; url?: string }) => i.isPrimary)?.url ?? product.images?.[0]?.url ?? image;
      head.push(seo.ldScript(seo.productJsonLd(f, canonical, description)));
      const lo = f.prices.length ? Math.min(...f.prices) : null;
      if (lo) { extraTags['product:price:amount'] = lo.toFixed(2); extraTags['product:price:currency'] = 'INR'; }
      extraTags['product:availability'] = f.inStock === false ? 'out of stock' : 'in stock';
      body = firstWords(title.split(' | ')[0], description);
    } else {
      // Taken off sale, deleted, or never there: Google is told it is gone (the app still says so kindly).
      gone = true;
    }
  } else if (!lookCode && !req.params.reels) {
    // The shop's front page: what it sells, where, and the shop itself as Google's "Store".
    const kinds = await prisma.product.groupBy({ by: ['dressType'], where: { clientId: shop.clientId, status: 'ACTIVE' as any, dressType: { not: null } }, _count: { _all: true }, orderBy: { _count: { dressType: 'desc' } }, take: 4 }).catch(() => [] as any[]);
    const sells = kinds.map((k: any) => String(k.dressType ?? '').trim()).filter(Boolean).map((k: string) => (/s$/i.test(k) ? k : `${k}s`).toLowerCase());
    const where = city ? `${shop.name}, ${city}` : shop.name;
    description = sells.length
      ? seo.fit(`Shop ${sells.length > 1 ? `${sells.slice(0, -1).join(', ')} and ${sells[sells.length - 1]}` : sells[0]} online from ${where}. New pieces, prices and stock as in the shop.`, 160)
      : `Shop online with ${where}.`;
    title = city ? `${shop.name}, ${city} | Shop online` : `${shop.name} | Shop online`;
    head.push(seo.ldScript(seo.shopJsonLd({ name: shop.name, url: canonical, logoUrl: shop.logoUrl, city, address: shop.seller?.address ?? null, description })));
    body = firstWords(shop.name, description);
  }
  head.unshift(`<link rel="canonical" href="${esc(canonical)}" />`);
  if (gone) {
    res.status(404);
    return res.type('html').send(withTags(html, { robots: 'noindex' }, `Not available · ${shop.name}`, `This piece is no longer at ${shop.name}.`, shop.iconUrl));
  }

  res.type('html').send(withTags(html, {
    'og:type': code ? 'product' : 'website',
    'og:site_name': shop.name,
    'og:title': title,
    'og:description': description,
    'og:url': url,
    ...(image ? { 'og:image': image } : {}),
    'twitter:card': image ? 'summary_large_image' : 'summary',
    ...extraTags,
    // A shop's own pages are its own to index; ScaleEzy does not claim them.
    robots: 'index, follow'
  }, title, description, shop.iconUrl, { head, body }));
}

/**
 * Found on Google (PLAN-seo.md, 30 Nov 2026): a sitemap per shop -- every product page a shopper can open, at its
 * address with words -- and the index of every open shop's sitemap, named in robots.txt so search engines find them
 * without anybody submitting anything.
 */
const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function shopSitemap(req: Request, res: Response) {
  const slug = String(req.params.slug ?? '');
  const shop = await onlineShop.publicShop(slug).catch(() => ({ state: 'UNKNOWN' as const }));
  if (shop.state !== 'OPEN') return res.status(404).type('text/plain').send('No such shop.');
  const origin = `${req.protocol}://${req.get('host')}`;
  const base = `${origin}/${encodeURIComponent(slug)}`;
  const urls: { loc: string; lastmod?: string }[] = [{ loc: base }];
  for (let page = 1; page <= 60; page++) {
    const r: any = await onlineShop.publicProducts(shop as any, { page, limit: 48 } as any).catch(() => null);
    for (const p of r?.products ?? []) {
      const colours = [...new Set((p.variants ?? []).map((v: any) => String(v.colour ?? '').trim()).filter(Boolean))] as string[];
      const at = p.updatedAt ? new Date(p.updatedAt) : null;
      urls.push({ loc: `${base}/p/${encodeURIComponent(p.productCode)}/${seo.urlWords({ title: String(p.title ?? ''), colours })}`, ...(at && !isNaN(at.getTime()) ? { lastmod: at.toISOString().slice(0, 10) } : {}) });
    }
    if (!r?.hasMore) break;
  }
  res.set('Cache-Control', 'public, max-age=3600').type('application/xml').send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u => `  <url><loc>${xmlEsc(u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`).join('\n')}\n</urlset>\n`
  );
}

/**
 * The catalogue, on the shop's OWN address.
 *
 * The app could call the backend's address instead, but then every shopper pays for a cross-origin
 * request and the page needs permission to reach another host. Same origin is simpler, faster on a
 * phone, and means the shop page needs no permission to talk to anything but itself.
 */
router.use('/_api/shop', shopPublicRoutes);

/**
 * What a shop page is allowed to load.
 *
 * Helmet's default for this server is `default-src 'self'`, which is right for the app and wrong
 * here: a shop's photos live in ScaleEzy's picture storage, on another host, so with that default
 * every product would show an empty square. This is the narrowest set that lets a shop page work:
 * pictures from anywhere over https (they are the shop's own, wherever they are hosted), and
 * everything else from here.
 */
router.use((_req, res, next) => {
  res.set('Content-Security-Policy', [
    "default-src 'self'",
    // https: covers live storage. The local storage stand-in is plain http, and only ever on this address.
    `img-src 'self' data: https:${/^http:\/\/127\.0\.0\.1:\d+/.test(process.env.SUPABASE_URL ?? '') ? ` ${process.env.SUPABASE_URL}` : ''}`,
    // The app styles components inline, as the rest of this codebase does.
    "style-src 'self' 'unsafe-inline'",
    /*
     * Razorpay's checkout, and nothing wider. Its script comes from checkout.razorpay.com and the
     * payment form itself runs in a frame from api.razorpay.com -- which is the point: card numbers
     * and UPI PINs are typed into Razorpay's page, never ours (rule P3). Without these the Pay
     * button loaded nothing and did nothing. lumberjack is Razorpay's own error reporting.
     */
    "script-src 'self' https://checkout.razorpay.com",
    "frame-src https://api.razorpay.com https://checkout.razorpay.com",
    "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'"
  ].join('; '));
  next();
});

/** The built app's files. Long-lived because Vite fingerprints every name it emits. */
router.use('/assets', express.static(path.join(SHOP_DIST, 'assets'), {
  immutable: true,
  maxAge: '1y',
  fallthrough: true
}));

router.get('/', (_req, res) => {
  const html = shell();
  if (!html) return res.status(503).type('text/plain').send('The shop is not built yet.');
  res.set('Cache-Control', 'no-store').type('html').send(
    withTags(html, { robots: 'noindex' }, 'ScaleEzy shops', 'Shops on this address are run by their own owners.')
  );
});

/*
 * A reel's short link lands here (PLAN-reel-links.md). The reel link knows its shop, not the shop's address, so this
 * sends the shopper -- and WhatsApp's or Instagram's preview robot, which follows redirects -- to wherever the shop
 * lives now. An unknown code still gets the app, which says the link is not available.
 */
router.get('/_look/:code', async (req: Request, res: Response) => {
  const slug = await reelLinks.slugForCode(req.params.code).catch(() => null);
  if (!slug) return page(req, res);
  // ?sz= (which short link was tapped) travels on: it is how an order is later put down to the reel.
  const sz = typeof req.query.sz === 'string' && /^[A-Za-z0-9]{7}$/.test(req.query.sz) ? `?sz=${req.query.sz}` : '';
  res.set('Cache-Control', 'no-store').redirect(302, `/${slug}/look/${encodeURIComponent(String(req.params.code))}${sz}`);
});

// Before '/:slug', or "robots.txt" and "sitemap.xml" would be read as shop addresses.
router.get('/robots.txt', (req: Request, res: Response) => {
  const origin = `${req.protocol}://${req.get('host')}`;
  res.set('Cache-Control', 'public, max-age=3600').type('text/plain').send(
    `User-agent: *\nAllow: /\nDisallow: /_api/\nDisallow: /_look/\n\nSitemap: ${origin}/sitemap.xml\n`
  );
});
router.get('/sitemap.xml', async (req: Request, res: Response) => {
  const origin = `${req.protocol}://${req.get('host')}`;
  const shops = await prisma.onlineShop.findMany({ where: { isLive: true } as any, select: { slug: true } }).catch(() => [] as { slug: string }[]);
  const open: string[] = [];
  for (const s of shops) if ((await onlineShop.publicShop(s.slug).catch(() => null))?.state === 'OPEN') open.push(s.slug);
  res.set('Cache-Control', 'public, max-age=3600').type('application/xml').send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${open.map(sl => `  <sitemap><loc>${xmlEsc(`${origin}/${encodeURIComponent(sl)}/sitemap.xml`)}</loc></sitemap>`).join('\n')}\n</sitemapindex>\n`
  );
});
/*
 * Our tracking page for an order made in the shop's app (18 Dec 2026, services/shipping/track-link): the token alone finds
 * the order, so there is no shop here to name. Never indexed: it is one customer's order.
 */
router.get('/t/:token', (_req: Request, res: Response) => {
  const html = shell();
  if (!html) return res.status(503).type('text/plain').send('The shop is not built yet. Run `npm run build` in shop/.');
  res.set('Cache-Control', 'no-store').type('html').send(withTags(html, { robots: 'noindex' }, 'Your order', 'Where your order has got to.'));
});
router.get('/:slug/sitemap.xml', shopSitemap);
router.get('/:slug', page);
router.get('/:slug/p/:productCode', page);
// The same product with its words after the code (PLAN-seo.md): /lakshmi-silks/p/PRD-000123/maroon-kanchi-silk-saree.
router.get('/:slug/p/:productCode/:words', page);
router.get('/:slug/look/:lookCode', page);
router.get('/:slug/:reels(reels)', page);
/*
 * Any other path inside a shop is still that shop's app -- the bag, the checkout, a customer's own
 * order -- and the app decides what to show.
 *
 * `'/:slug/*'`, not `'/:slug/*splat'`. This server runs Express 4, where the wildcard is a bare
 * `*`; the named form belongs to Express 5. Written the other way it matched nothing, and every
 * page but the front page and a product answered "Cannot GET".
 */
router.get('/:slug/*', page);

/**
 * On shop.scaleezy.com, this server is the shop and nothing else.
 *
 * The same shape as the short-link host gate, for the same reason: an address thousands of
 * customers open should not also answer for the API or the console. Everything here is a GET of a
 * page or of the bundle's own files; anything else is simply not this host's business.
 */
export function shopHostGate(req: Request, res: Response, next: NextFunction) {
  const host = onlineShop.shopHost();
  if (!host || req.hostname?.toLowerCase() !== host) return next();

  /*
   * Everything a shopper LOOKS at is a GET. The one thing they SEND is a purchase -- pricing the
   * bag and placing the order -- and that is a POST to this host's own little API. Without this
   * the gate refused every checkout on shop.scaleezy.com with a bare 405, while the same calls
   * worked on the API host: the shop would have looked perfect and sold nothing.
   *
   * Nothing else on this host takes anything but a GET.
   */
  const buying = req.method === 'POST' && req.path.startsWith('/_api/shop/');
  /*
   * The one other POST: Razorpay confirming a payment. The shop's domain is the stable, branded
   * address a shop can paste into Razorpay once (PUBLIC_API_URL points here), where the bare
   * hosting address would have to be re-pasted by every shop if the API ever moved. It is the
   * API's business, not the shop's, so it goes on down the stack -- and it is safe to open here:
   * every call is checked against the shop's webhook secret, and a payment counts only once
   * Razorpay's own API confirms it.
   */
  if (req.method === 'POST' && req.path.startsWith('/api/v1/payments/webhooks/')) return next();
  if (!buying && req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).type('text/plain').send('Not allowed here.');
  }
  return router(req, res, next);
}

export default router;

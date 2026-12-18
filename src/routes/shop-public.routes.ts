import * as shopReviews from '../services/shop-reviews';
import express, { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { onlineShop, shopCheckout, shopOtp, shopTryOn, shopAddresses, shopInterest, shopAccount, OnlineShopRuleError } from '../services/online-shop';
import * as onlinePayments from '../services/payments/online-payment.service';
import { prisma } from '../lib/prisma';
import { ELIGIBLE_PRODUCT } from '../services/storefront-catalogue.service';
import * as shopViews from '../services/shop-views';
import { NumberNeededError } from '../services/shopper-tryon/who.service';
import * as reelLinks from '../services/reel-links';
import * as payLinks from '../services/pay-links';
import { chosenFrom } from '../services/online-shop/filters';
import * as savedBag from '../services/online-shop/saved-bag';

/**
 * What a shopper's browser asks for at `shop.scaleezy.com/<slug>`.
 *
 * Public: no session, no credential, nobody signed in. So everything here is read-only, answers
 * only from what the shop chose to publish, and is addressed by slug -- a caller cannot name a
 * client id, which is why one shop's address can never reach another shop's stock.
 *
 * Mounted before the signed-in gate, like the storefront and short-link routes.
 */

const router = Router();

/**
 * A shopper browsing taps quickly -- a category, a filter, the next page -- so this is generous.
 * It is here to stop a scraper pulling a whole catalogue in a loop, not to slow a person down.
 */
/*
 * Settable, the same way the app's own limiter is (middleware/rate-limiter.middleware.ts), so a
 * test server can run a whole shop's worth of traffic in a few seconds without tripping it.
 */
const relaxed = Number(process.env.RATE_LIMIT_MAX) > 0;

const browseLimiter = rateLimit({
  windowMs: 60_000,
  max: relaxed ? 2000 : 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests just now. Please wait a moment.' }
});

router.use(browseLimiter);

/*
 * The body parser belongs to this router, not to whoever mounts it.
 *
 * These routes are mounted twice -- at /shop on the API host and at /_api/shop on the shop host --
 * and both are ahead of the app's own express.json(). Put here, neither mount can forget it and
 * leave a checkout quietly reading an empty body.
 *
 * TWO SIZES, because there are two kinds of thing a shopper sends.
 *
 * A try-on carries a photograph of them, which off a phone camera is megabytes; everything else is
 * twenty lines and an address, and a checkout open to the whole internet has no business accepting
 * a megabyte of it. Mounting the small one alone -- which is what this did at first -- meant the
 * try-on worked on a made-up test image and would have failed on the first real photograph.
 *
 * The larger parser is mounted on its own path first; body-parser marks the body as read, so the
 * small one below simply passes it through rather than parsing twice.
 */
router.use('/:slug/products/:productCode/tryon', express.json({ limit: '21mb' }),
  (err: any, _req: Request, res: Response, next: NextFunction) =>
    err?.type === 'entity.too.large'
      ? res.status(413).json({ success: false, message: 'That photograph is too large. Take another one.' })
      : next(err));

// A review's photograph, already made small by the page: well under a try-on's, well over everything else.
router.use('/:slug/products/:productCode/reviews/photo', express.json({ limit: '12mb' }),
  (err: any, _req: Request, res: Response, next: NextFunction) =>
    err?.type === 'entity.too.large'
      ? res.status(413).json({ success: false, message: 'That photo is too large. Choose a smaller one.' })
      : next(err));

router.use(express.json({ limit: '32kb' }));

/** Nothing here may be cached by a shared cache with another shop's answer. */
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

/**
 * Ordering is not browsing.
 *
 * Pricing a bag runs the whole offers engine over the shop's catalogue, and placing an order holds
 * real stock. So these are counted separately and much more tightly than looking at pages -- a
 * person buying does this a handful of times, and anything doing it hundreds of times a minute is
 * not a person buying.
 *
 * PRICING AND ORDERING ARE COUNTED SEPARATELY, and that is not tidiness. They shared one count of
 * twenty a minute, and pricing is what every "+" and every "-" on the bag does: taking one line
 * from one to ten is nine of them, and a second line finishes the twenty. An ordinary shopper
 * adjusting their own bag was locked out of it -- and, because the count was shared, locked out of
 * PLACING the order too. The two have nothing in common. Pricing is read-only and changes nothing;
 * placing an order holds a shop's stock, and twenty of those a minute from one address is already
 * far more than a person.
 */
const priceLimiter = rateLimit({
  windowMs: 60_000,
  max: relaxed ? 2000 : 90,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'That is a lot of changes at once. Wait a moment and try again.' }
});

const buyLimiter = rateLimit({
  windowMs: 60_000,
  max: relaxed ? 2000 : 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many attempts just now. Please wait a moment and try again.' }
});

/** A rule the shopper can do something about reads as a sentence, not as a crash. */
const buying = (fn: (req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e) {
      // needsNumber: the shopper must prove their WhatsApp number first; the page shows that step.
      if (e instanceof OnlineShopRuleError) return res.status(400).json({ success: false, message: e.message, ...(e instanceof NumberNeededError ? { needsNumber: true } : {}) });
      console.error('[shop] something went wrong while buying:', e);
      res.status(500).json({ success: false, message: 'Something went wrong at the shop. Please try again.' });
    }
  };

const notOpen = (res: Response, state: 'UNKNOWN' | 'CLOSED', name?: string) =>
  state === 'CLOSED'
    ? res.status(503).json({ success: false, state, message: `${name ?? 'This shop'} is not open just now.` })
    : res.status(404).json({ success: false, state, message: 'There is no shop at this address.' });

/*
 * ── Reel links (PLAN-reel-links.md) ───────────────────────────────────────────────────────
 *
 * A short link goes to /_look/<code>, which does not know the shop's address -- a shop may change it while closed, and
 * every reel it ever posted must keep working. This answers where the reel lives now; the page server sends the
 * shopper there (and the app does the same while developing).
 */
/*
 * ── Pay links (20 Nov 2026): what is due on one order, paid online (services/pay-links) ──────────────────────────
 * /_pay/<token> is not a shop's address: the token alone finds the order (and its shop). The page is
 * shop.scaleezy.com/pay/<token>; nothing private is shown, and paid is always asked of Razorpay.
 */
const paying = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await fn(req) }); }
  catch (e: any) {
    if (e?.statusCode && e.statusCode < 500) return res.status(e.statusCode).json({ success: false, message: e.message });
    console.error('[pay link] failed:', e?.message);
    res.status(500).json({ success: false, message: 'Something went wrong. Please try again in a minute.' });
  }
};
router.get('/_pay/:token', priceLimiter, paying(req => payLinks.view(req.params.token)));
router.post('/_pay/:token/checkout', buyLimiter, paying(req => payLinks.checkout(req.params.token)));
router.post('/_pay/:token/confirm', buyLimiter, paying(req => payLinks.confirm(req.params.token)));

/*
 * Our tracking page for an order made in the app (18 Dec 2026, services/shipping/track-link): shop.scaleezy.com/t/<token>.
 * Not a shop's address: the token alone finds the order and its shop. Read whether or not the shop sells online.
 */
router.get('/_track/:token', priceLimiter, buying(req => shopCheckout.trackView(req.params.token)));

router.get('/_look/:code', async (req: Request, res: Response) => {
  const slug = await reelLinks.slugForCode(req.params.code).catch(() => null);
  if (!slug) return res.status(404).json({ success: false, message: 'This link is not available.' });
  res.json({ success: true, data: { slug } });
});

/**
 * The order a shopper meets a reel's pieces in: what can be bought first, sold out last (the reel showed them, so they
 * stay on the page), and inside each half a piece with a photograph before one without (17 Nov 2026: a reel whose
 * first piece had no photograph opened on an empty screen). Otherwise the shop's own order is kept.
 */
const soldOutLast = (pieces: any[]) => {
  const rank = (p: any) => ((p.variants ?? []).some((v: any) => v.sellable) ? 0 : 2) + ((p.images ?? []).length ? 0 : 1);
  return pieces.map((p, i) => ({ p, i })).sort((x, y) => rank(x.p) - rank(y.p) || x.i - y.i).map(x => x.p);
};

/** New arrivals, for a reel link that is no longer available: never a dead end. */
const newArrivals = async (shop: Parameters<typeof onlineShop.publicProducts>[0]) =>
  (await onlineShop.publicProducts(shop, { sort: 'NEW', limit: 8 }).catch(() => ({ products: [] as any[] })))
    .products.filter((p: any) => (p.variants ?? []).some((v: any) => v.sellable)).slice(0, 6);

/** One reel link's page: its title and pieces, each with the colour worn in the reel. */
router.get('/:slug/looks/:code', async (req: Request, res: Response) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') return notOpen(res, shop.state, (shop as { name?: string }).name);
  const look = await reelLinks.forShopper(shop.clientId, req.params.code);
  if (!look) return res.status(404).json({ success: false, message: 'This link is not one of this shop\'s reels.' });
  if (look.available) {
    // An "everything of one kind" link can hold up to 60 pieces (reel-links KIND_MAX); the loader's own default is 24.
    const products = await onlineShop.publicPieces(shop, look.pieces.map(p => p.productCode), Math.max(24, Math.min(look.pieces.length, reelLinks.KIND_MAX)));
    const colourOf = new Map(look.pieces.map(p => [p.productCode, p.colour]));
    // The reel's colour only while the piece still comes in it (in its own spelling); otherwise the piece's own first.
    const reelColour = (p: any) => {
      const want = colourOf.get(p.productCode);
      return want ? (p.variants ?? []).find((v: any) => (v.colour ?? '').toLowerCase() === want.toLowerCase())?.colour ?? null : null;
    };
    const pieces = soldOutLast(products.map((p: any) => ({ ...p, reelColour: reelColour(p) })));
    // Every piece gone from the shop since (deleted, unpublished): the same kind page as a switched-off link.
    // reel: Instagram's own player for the reel, when the shop typed one (null otherwise).
    if (pieces.length) return res.json({ success: true, data: { available: true, title: look.title, reel: look.reel ?? null, pieces } });
  }
  res.json({ success: true, data: { available: false, title: null, pieces: [], newArrivals: await newArrivals(shop) } });
});

const sameColour = (a?: string | null, b?: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

/**
 * One piece as a small tile in its reel's strip (the bio page, 17 Nov 2026): the photograph of the colour worn in the
 * reel, the name, and the price its own page shows (per metre for cloth). Nothing else of the product goes out.
 */
const stripPiece = (p: any, want: string | null) => {
  const variants: any[] = p.variants ?? [];
  // The reel's colour only while the piece still comes in it, as on the reel's own page.
  const colour = want ? variants.find(v => sameColour(v.colour, want))?.colour ?? null : null;
  const shown = colour ? variants.filter(v => sameColour(v.colour, colour)) : variants;
  const prices = shown.map(v => Number(v.price)).filter(Number.isFinite);
  const per = p.soldBy === 'METRE' ? 100 : p.soldBy === 'KILOGRAM' ? 1000 : 1;
  const ofColour = new Set(shown.map(v => v.variantCode));
  const images: any[] = p.images ?? [];
  // This colour's photograph, else one of the piece as a whole, else the shop's first.
  const photo = (colour ? images.find(i => i.variantCode && ofColour.has(i.variantCode)) ?? images.find(i => !i.variantCode) : null)
    ?? images[0] ?? null;
  return {
    productCode: p.productCode as string,
    title: p.title as string,
    photo: (photo?.url ?? null) as string | null,
    price: prices.length ? Math.round(Math.min(...prices) * per * 100) / 100 : null,
    from: prices.length > 1 && Math.min(...prices) !== Math.max(...prices),
    unit: p.soldBy === 'METRE' ? 'm' : p.soldBy === 'KILOGRAM' ? 'kg' : null,
    currency: (variants[0]?.currency ?? 'INR') as string,
    soldOut: !variants.some(v => v.sellable)
  };
};

/** How many pieces one strip carries; the rest are a tap away on the reel's own page. */
const STRIP_PIECES = 10;
/** Pieces read for the whole page at once. Far above any real shop; a ceiling, so the page stays one cheap read. */
const BIO_PIECES = 600;

/**
 * The bio page: every switched-on reel link of the shop, newest first, each with its pieces (17 Nov 2026: the page
 * shows them straight away, as a strip per reel). `cover` is the first piece that HAS a photograph: it used to be the
 * first piece's, and a reel that opened with an unphotographed piece showed an empty grey box.
 */
router.get('/:slug/reels', async (req: Request, res: Response) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') return notOpen(res, shop.state, (shop as { name?: string }).name);
  const reels = await reelLinks.bioForShopper(shop.clientId);
  const products = await onlineShop.publicPieces(shop, reels.flatMap(r => r.pieces.map(p => p.productCode)), BIO_PIECES);
  const byCode = new Map(products.map((p: any) => [p.productCode, p]));
  res.json({
    success: true,
    data: {
      reels: reels.map(r => {
        // The same order as the reel's own page (soldOutLast).
        const pieces = soldOutLast(r.pieces.filter(p => byCode.has(p.productCode)).map(p => ({ ...byCode.get(p.productCode), want: p.colour })))
          .map(p => stripPiece(p, p.want));
        return {
          code: r.code, title: r.title,
          cover: pieces.find(p => p.photo)?.photo ?? null,
          count: pieces.length,
          pieces: pieces.slice(0, STRIP_PIECES)
        };
      })
    }
  });
});

/** The shop itself: who it is, what it looks like, and the seller details the law requires. */
router.get('/:slug', async (req: Request, res: Response) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') return notOpen(res, shop.state, (shop as { name?: string }).name);
  // clientId is how this module finds the stock; it is not a shopper's business.
  const { clientId, locationIds, ...visible } = shop;
  res.json({ success: true, data: visible });
});

/**
 * "Do you deliver to me?" -- answered before anything else is asked for.
 *
 * Rate limited with the same bucket the pricing uses, because this reads the shop's delivery
 * area one PIN code at a time and an unlimited version could be walked through all of them.
 */
router.get('/:slug/delivers/:pincode', priceLimiter, async (req: Request, res: Response) => {
  const answer = await onlineShop.deliversTo(req.params.slug, req.params.pincode);
  if (!answer.ok) {
    return res.status(400).json({ success: false, message: 'That PIN code does not look right. It is six digits.' });
  }
  res.json({ success: true, data: { delivers: answer.delivers, everywhere: answer.everywhere } });
});

/** The catalogue, a page at a time. */
router.get('/:slug/products', async (req: Request, res: Response) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') return notOpen(res, shop.state, (shop as { name?: string }).name);
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : undefined; };
  const pageNo = num(req.query.page);
  const page = await onlineShop.publicProducts(shop, {
    q: str(req.query.q),
    category: str(req.query.category),
    // Comma lists, several choices per group (services/online-shop/filters.ts); one value is a list of one.
    chosen: chosenFrom(req.query as Record<string, unknown>),
    // With the first page, the live counts beside every choice.
    withCounts: !pageNo || pageNo === 1,
    minPrice: num(req.query.minPrice),
    maxPrice: num(req.query.maxPrice),
    sort: str(req.query.sort),
    page: pageNo,
    limit: num(req.query.limit)
  });
  res.json({ success: true, data: page });
});

/** One product's page. */
/*
 * Which of these pieces are still in the shop (1 Dec 2026). "Recently viewed" lives on the shopper's phone; a piece
 * binned, archived or taken off the shop since kept showing there and led to "no longer here". The phone asks with its
 * list and keeps only what comes back. Up to 24 codes, the shop's own selling rule, nothing but codes in the answer.
 */
router.get('/:slug/still-here', async (req: Request, res: Response) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') return notOpen(res, shop.state, (shop as { name?: string }).name);
  const codes = (typeof req.query.codes === 'string' ? req.query.codes : '').split(',').map(c => c.trim()).filter(Boolean).slice(0, 24);
  if (!codes.length) return res.json({ success: true, data: { codes: [] } });
  const found = await prisma.product.findMany({
    where: { ...ELIGIBLE_PRODUCT, clientId: (shop as { clientId: string }).clientId, productCode: { in: codes } },
    select: { productCode: true }
  });
  res.json({ success: true, data: { codes: found.map(f => f.productCode) } });
});

router.get('/:slug/products/:productCode', async (req: Request, res: Response) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') return notOpen(res, shop.state, (shop as { name?: string }).name);
  const product = await onlineShop.publicProduct(shop, req.params.productCode);
  if (!product) return res.status(404).json({ success: false, message: 'That item is no longer in this shop.' });
  res.json({ success: true, data: product });
});

/** "Customers who bought this also bought": empty until two different people bought both. */
router.get('/:slug/products/:productCode/also-bought', async (req: Request, res: Response) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') return notOpen(res, shop.state, (shop as { name?: string }).name);
  try {
    res.json({ success: true, data: await onlineShop.publicAlsoBought(shop, req.params.productCode) });
  } catch (e) {
    // A row of suggestions is never worth an error on a product page: no row instead.
    console.error('[shop] also-bought failed:', (e as Error)?.message);
    res.json({ success: true, data: { products: [] } });
  }
});

/**
 * "This shopper looked at this piece." Recorded only for a browser that proved its number (the
 * token it earned), so the shop can greet them knowing it; anonymous visits are not recorded at all.
 * Always answers OK: a page view never fails, and nobody learns from the answer whose token is live.
 */
router.post('/:slug/products/:productCode/seen', priceLimiter, async (req: Request, res: Response) => {
  try {
    const shop = await onlineShop.publicShop(req.params.slug);
    if (shop.state === 'OPEN') await shopViews.seen(shop.clientId, req.body?.token, req.params.productCode, 'VIEW', req.body?.variantCode);
  } catch (e) {
    console.error('[shop] a view was not recorded:', (e as Error)?.message);
  }
  res.json({ success: true });
});

/*
 * ── Buying ────────────────────────────────────────────────────────────────────────────────
 *
 * The bag itself lives in the shopper's own browser, not here. There is no account to attach it
 * to, and a basket saved on a server for everyone who ever looked at a shop is a table that only
 * ever grows. What the server does is price it -- with the shop's own prices and the shop's own
 * offers -- and, when the customer says so, turn it into a real order.
 */

/** Price what is in the bag. Kept nowhere: the price an order is written against is made below. */
router.post('/:slug/bag', priceLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  return shopCheckout.priceBag(shop.clientId, req.body?.lines, req.body?.couponCodes);
}));

/** Place an order to be paid on delivery. */
router.post('/:slug/orders', buyLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  /*
   * The same bag may have had an online payment started and abandoned: settle that first. If it was
   * in fact paid, that IS the order; otherwise its stock hold is let go so this order can have it.
   */
  const paid = await onlinePayments.beforeOrderingOnDelivery(shop.clientId, req.body?.placementKey);
  if (paid) return shopCheckout.summary(shop.clientId, paid);
  // fromApp only from the checked app key (Shop API v1), never from the body: a shopper cannot silence our messages.
  return shopCheckout.place(shop.clientId, { ...(req.body ?? {}), fromApp: (req as any).shopApp?.name ?? null });
}));

/*
 * ── Paying online ──────────────────────────────────────────────────────────────────────────
 *
 * Pay: the checkout is checked and priced exactly as an order on delivery is, the pieces are set
 * aside, and Razorpay's checkout is opened for OUR figure. No order exists yet.
 * Confirm: the browser's "paid" handback -- only ever the cue for us to ask Razorpay ourselves.
 * Status: what the customer's page shows while it waits. Addressed by a 24-byte token.
 */
router.post('/:slug/pay', buyLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  const visible = shop as { name?: string; accent?: string | null };
  return onlinePayments.start(shop.clientId, visible.name ?? 'the shop', visible.accent ?? null, { ...(req.body ?? {}), fromApp: (req as any).shopApp?.name ?? null });
}));

router.post('/:slug/pay/:token/confirm', buyLimiter, buying(async (req) => {
  /*
   * NOT refused when the shop has closed since. The customer has already paid: a shop that goes
   * offline while they were on Razorpay's page must still be told about their money, or the order
   * waits on the webhook and the customer stares at "not confirmed" for something they paid for.
   * Only an unknown shop is refused -- and the payment's own token is the real key anyway.
   */
  const clientId = await clientIdForSlug(req.params.slug);
  if (!clientId) throw new OnlineShopRuleError('That payment could not be found.');
  return onlinePayments.confirm(clientId, req.params.token, req.body ?? {});
}));

/**
 * The shop behind a slug, open or closed. For the two payment routes that must answer a customer
 * who has already paid, whatever state the shop has got into since.
 */
async function clientIdForSlug(slugRaw: unknown): Promise<string | null> {
  const slug = typeof slugRaw === 'string' ? slugRaw.trim().toLowerCase() : '';
  if (!slug || slug.length > 40) return null;
  const row = await prisma.onlineShop.findUnique({ where: { slug }, select: { clientId: true } });
  return row?.clientId ?? null;
}

router.get('/:slug/pay/:token', priceLimiter, buying(async (req) => {
  /*
   * Answered even while the shop is closed: a customer who has just paid must be able to see so.
   *
   * It said that before and did not do it. publicShop answers a closed shop with its name only --
   * no clientId -- so this passed undefined along and every payment on a closed shop came back
   * "could not be found", to a customer who had just been charged.
   */
  const clientId = await clientIdForSlug(req.params.slug);
  if (!clientId) throw new OnlineShopRuleError('That payment could not be found.');
  return onlinePayments.status(clientId, req.params.token);
}));

/**
 * One order, for the customer holding its link.
 *
 * The token is the whole of the permission, which is why it is 24 random bytes rather than an
 * order number somebody could count upwards from.
 */
// Read whether or not the shop is open now (18 Dec 2026): a customer whose order is on its way must still see where it is
// after the shop stops selling online -- the link in their WhatsApp is the shop's promise. Like the UPI page above.
router.get('/:slug/orders/:token', priceLimiter, buying(async (req) => {
  return shopCheckout.summary(await upiShop(String(req.params.slug)), req.params.token);
}));

/** Pay by UPI straight to the shop (26 Nov 2026): the page's QR, amount and state, and "I have paid" with the reference. */
// By the shop's address whether or not it is open now: a shopper who already ordered and paid must still be able to say so.
const upiShop = async (slug: string) => {
  const row = await prisma.onlineShop.findUnique({ where: { slug: String(slug || '').toLowerCase() }, select: { clientId: true } });
  if (!row) throw new OnlineShopRuleError('That shop could not be found.');
  return row.clientId;
};
router.get('/:slug/upi/:token', priceLimiter, buying(async (req) => {
  return (await import('../services/online-shop/upi')).forShopper(await upiShop(String(req.params.slug)), String(req.params.token));
}));
router.post('/:slug/upi/:token/paid', buyLimiter, buying(async (req) => {
  return (await import('../services/online-shop/upi')).iHavePaid(await upiShop(String(req.params.slug)), String(req.params.token), req.body?.utr);
}));
/** "Pay another way": the QR page's back button, before any reference is given. Lets the order go, quietly. */
router.post('/:slug/upi/:token/change', buyLimiter, buying(async (req) => {
  return (await import('../services/online-shop/upi')).payAnotherWay(await upiShop(String(req.params.slug)), String(req.params.token));
}));

/** The customer calling their own order off, while it is still sitting at the shop. */
router.post('/:slug/orders/:token/cancel', buyLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  const summary = await shopCheckout.cancel(shop.clientId, req.params.token);
  // Paid online: the money goes back now, before the customer's page says "cancelled". Never throws.
  await onlinePayments.afterCancelledByToken(shop.clientId, req.params.token);
  return summary;
}));

/*
 * ── Seeing it on you ───────────────────────────────────────────────────────────────────
 *
 * A try-on is GPU time that the SHOP pays for, so this is counted far more tightly than anything
 * else here -- enough for somebody to try a few photographs and change their mind, nowhere near
 * enough for one address to spend a shop's month in an afternoon. The same sizing the in-shop
 * try-on uses, for the same reason.
 */
const tryOnLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: relaxed ? 2000 : 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'That is a lot of try-ons in a short time. Please wait a few minutes.' }
});

router.post('/:slug/products/:productCode/tryon', tryOnLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  // variantCode says which colour the shopper is looking at, so the right one is tried on them.
  // Optional: an older shop page that does not send it still works, on the product's lead photo.
  const result = await shopTryOn.seeItOn(shop.clientId, req.params.productCode, req.body?.photo, req.body?.variantCode, req.body?.token);
  // A known shopper (proved number) trying it on is worth the shop knowing; never fails the try-on.
  await shopViews.seen(shop.clientId, req.body?.token, req.params.productCode, 'TRYON', req.body?.variantCode)
    .catch(e => console.error('[shop] a try-on was not recorded:', (e as Error)?.message));
  return result;
}));

/*
 * ── Proving a phone number ─────────────────────────────────────────────────────────────
 *
 * Counted far more tightly than anything else here, and per number as well as per caller: a code
 * goes to somebody else's phone, so this must never become a way to ring a stranger. The per-number
 * cap lives in the service, which is the only place that knows how many have already gone.
 */
const codeLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: relaxed ? 2000 : 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many attempts just now. Wait a few minutes and try again.' }
});

router.post('/:slug/verify/send', codeLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  // purpose TRYON: the number asked before a try-on; SIGNIN: signing in to the shop. Each its own words.
  const purpose = req.body?.purpose === 'TRYON' ? 'TRYON' : req.body?.purpose === 'SIGNIN' ? 'SIGNIN' : 'ORDER';
  if (purpose === 'SIGNIN' && !shop.accounts) throw new OnlineShopRuleError(NO_ACCOUNTS);
  // The browser's own pass, so a number it already proved is not sent another code (and only then).
  return shopOtp.sendCode(shop.clientId, req.body?.phone, purpose, req.body?.token);
}));

router.post('/:slug/verify/check', codeLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  return shopOtp.checkCode(shop.clientId, req.body?.phone, req.body?.code);
}));

/*
 * ── Addresses a shopper has saved ─────────────────────────────────────────────────────
 *
 * ALL POST, including the one that only reads. The token that says who this is would otherwise sit
 * in a URL -- in history, in logs, in a Referer header on the way to somebody else's site -- and
 * it is the key to a person's home address. Bodies are not written down like that.
 *
 * Counted with pricing rather than with ordering: picking an address is part of filling a form,
 * not a thing that holds a shop's stock.
 */
/**
 * "Tell the shop I want this", on a piece that is sold out.
 *
 * Counted with ordering rather than pricing: it writes a row, and it is reachable by anybody
 * with no account at all.
 *
 * It promises nothing about being messaged later -- see the note in interest.ts. The shop is
 * shown who is waiting and rings them.
 */
router.post('/:slug/interest', buyLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  return shopInterest.wantThis(shop.clientId, req.body ?? {});
}));

router.post('/:slug/addresses', priceLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  return shopAddresses.mine(shop.clientId, req.body?.token);
}));

router.post('/:slug/addresses/save', priceLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  return shopAddresses.save(shop.clientId, req.body?.token, req.body?.address ?? {});
}));

router.post('/:slug/addresses/remove', priceLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  return shopAddresses.remove(shop.clientId, req.body?.token, req.body?.id);
}));

/** Said when the shop has switched customer accounts off (Settings → Online shop). */
const NO_ACCOUNTS = 'This shop does not offer signing in. You can still order and track your order from its link.';

/*
 * The shopper's account (29 Oct): "Sign in with WhatsApp". start turns this browser's proof into a
 * 90-day sign-in; the account and sign-out are read with that secret and nothing else.
 */
router.post('/:slug/account/start', codeLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  if (!shop.accounts) throw new OnlineShopRuleError(NO_ACCOUNTS);
  return shopAccount.start(shop.clientId, req.body?.token, req.get('user-agent'));
}));

router.post('/:slug/account', priceLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  return shopAccount.me(shop, req.body?.token);
}));

router.post('/:slug/account/signout', buyLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  return shopAccount.signOut(shop.clientId, req.body?.token, req.body?.everywhere === true, req.body?.others === true);
}));

/*
 * The signed-in shopper's bag, kept on our side too (services/online-shop/saved-bag, 4 Dec 2026): it follows them to
 * another phone, and with their tick ScaleEzy CRM may send one reminder. Read and written with the sign-in secret only.
 */
const keepingShop = async (req: Request) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  if (!shop.accounts) throw new OnlineShopRuleError(NO_ACCOUNTS);
  return shop;
};
router.post('/:slug/bag/saved', priceLimiter, buying(async (req) => savedBag.mine((await keepingShop(req)).clientId, req.body?.token)));
router.post('/:slug/bag/save', priceLimiter, buying(async (req) => savedBag.save((await keepingShop(req)).clientId, req.body?.token, { lines: req.body?.lines, remind: req.body?.remind })));
router.post('/:slug/bag/forget', buyLimiter, buying(async (req) => savedBag.clear((await keepingShop(req)).clientId, req.body?.token)));

/*
 * Reviews and private feedback (services/shop-reviews). Reading is open; every write proves the number, or holds
 * the order's own link. Off where the shop has switched reviews off, or has no accounts to prove a buyer with.
 */
const reviewLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: relaxed ? 2000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'That is a lot of changes in a short time. Please wait a few minutes.' }
});
const reviewingShop = async (req: Request) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  if (shop.reviews === false) throw new OnlineShopRuleError('This shop does not take reviews.');
  return shop;
};
router.get('/:slug/products/:productCode/reviews', priceLimiter, buying(async (req) => {
  const shop = await reviewingShop(req);
  return shopReviews.listPublic(shop.clientId, req.params.productCode, { page: req.query.page, sort: req.query.sort, rating: req.query.rating });
}));
router.post('/:slug/products/:productCode/reviews/mine', priceLimiter, buying(async (req) => {
  const shop = await reviewingShop(req);
  return shopReviews.mine(shop.clientId, req.body?.token, req.params.productCode);
}));
router.post('/:slug/products/:productCode/reviews/photo', reviewLimiter, buying(async (req) => {
  const shop = await reviewingShop(req);
  return shopReviews.addPhoto(shop.clientId, req.body?.token, req.params.productCode, req.body?.photo);
}));
router.post('/:slug/products/:productCode/reviews/remove', reviewLimiter, buying(async (req) => {
  const shop = await reviewingShop(req);
  return shopReviews.removeOwn(shop.clientId, req.body?.token, req.params.productCode);
}));
router.post('/:slug/products/:productCode/reviews', reviewLimiter, buying(async (req) => {
  const shop = await reviewingShop(req);
  return shopReviews.save(shop.clientId, req.body?.token, req.params.productCode, req.body ?? {});
}));
router.post('/:slug/reviews/order', priceLimiter, buying(async (req) => {
  const shop = await reviewingShop(req);
  return shopReviews.forOrder(shop.clientId, req.body?.orderToken);
}));
router.post('/:slug/reviews/feedback', reviewLimiter, buying(async (req) => {
  const shop = await reviewingShop(req);
  return shopReviews.saveFeedback(shop.clientId, req.body?.orderToken, req.body?.body);
}));

/** A heart on a piece: saved for a proved or signed-in number only (shop-views like), never for a stranger. */
router.post('/:slug/products/:productCode/like', priceLimiter, buying(async (req) => {
  const shop = await onlineShop.publicShop(req.params.slug);
  if (shop.state !== 'OPEN') throw new OnlineShopRuleError('This shop is not open just now.');
  if (!shop.wishlist) throw new OnlineShopRuleError('This shop does not keep wishlists.');
  const saved = await shopViews.like(shop.clientId, req.body?.token, String(req.params.productCode), req.body?.liked !== false, req.body?.variantCode);
  if (!saved) throw new OnlineShopRuleError('Sign in to save pieces you like.');
  return { saved, liked: req.body?.liked !== false };
}));

export default router;

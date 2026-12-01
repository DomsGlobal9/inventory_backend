/**
 * A shop's own online shop: its settings, and the public answers a shopper's browser gets.
 *
 * Two audiences, deliberately kept apart in this file:
 *
 *   - the OWNER, signed in, setting the shop up (`settingsFor`, `save`, `goLive`);
 *   - the SHOPPER, nobody, opening `shop.scaleezy.com/<slug>` (`publicShop`, `publicProducts`).
 *
 * The public half never reads a row the owner half wrote without filtering it. Rule O6: nothing
 * about the shop leaks beyond what it chose to publish -- no cost price, no supplier, no stock of a
 * location that does not sell online, and never another shop. The catalogue itself comes from the
 * storefront catalogue service, which already answers scoped by client and locations and already
 * leaves cost prices out; this module does not read products directly.
 */
import { prisma } from '../../lib/prisma';
import { getShopSettings } from '../../lib/clientSettings';
import { env } from '../../config/env';
import { storefrontCatalogueService, type CatalogueScope } from '../storefront-catalogue.service';
import { checkSlug, readyToGoLive, shopUrl, OnlineShopRuleError } from './rules';
import * as banners from './banners';
import * as announcement from './announcement';
// The shop window's own offer badges. One matcher, shared with third-party storefronts.
import {
  pricingQuoteService, windowOfferFor, windowOfferForProduct,
  type PublicOffer, type ShopPiece
} from '../pricing';
import { facetsFor, type Facets } from './facets';
import { canVerify } from './otp';
import { paymentAccounts } from '../payments/account.service';
import { alsoBoughtCodes } from '../also-bought';
import { fabricSettings } from '../fabrics';
import { countsFor, type Chosen } from './filters';

export { OnlineShopRuleError };

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** Where shops live. Unset in development, which simply means no address is shown yet. */
export const shopBaseUrl = (): string | null => env.SHOP_BASE_URL ?? null;

/**
 * The host shops are served on (shop.scaleezy.com), or null.
 *
 * Null when SHOP_BASE_URL is unset, and also when it points at a path rather than a whole host --
 * the gate that uses this must never half-apply, the same care taken for the short-link host.
 */
export function shopHost(): string | null {
  if (!env.SHOP_BASE_URL) return null;
  try {
    const u = new URL(env.SHOP_BASE_URL);
    if (u.pathname !== '/' && u.pathname !== '') return null;
    const host = u.hostname.toLowerCase();

    // Pointed at this service's own public name by mistake, the gate would answer every API call
    // with a shop page and take the whole backend down -- the app, the till, every shop at once.
    // Render tells each service its own name, so that mistake can be caught rather than suffered.
    const ours = (process.env.RENDER_EXTERNAL_HOSTNAME ?? '').toLowerCase();
    if (ours && host === ours) {
      console.error(
        `[online-shop] SHOP_BASE_URL points at this service's own address (${host}), which would ` +
        'hide the API behind shop pages. Shops are switched off until it points at its own host.'
      );
      return null;
    }
    return host;
  } catch { return null; }
}

/**
 * The shop's own details for the public page: logo, address, GSTIN.
 *
 * Read straight from the settings row rather than widening `getShopSettings`, which is cached and
 * sits on the till's hot path -- a shopper opening a catalogue is not a reason to make every sale
 * carry three more columns.
 */
async function sellerDetails(clientId: string) {
  return prisma.clientSettings.findUnique({
    where: { clientId },
    select: { logoUrl: true, businessAddress: true, gstNumber: true, businessPhone: true }
  }).catch(() => null);
}

// ── The owner's side ──────────────────────────────────────────────────────────────────────

/**
 * The shop's settings, making the row on first look so the screen has something to edit. Nothing
 * is live until the owner says so, so creating a row here cannot put a shop online by accident.
 */
export async function settingsFor(clientId: string) {
  const [row, settings, seller] = await Promise.all([
    prisma.onlineShop.findUnique({ where: { clientId } }),
    getShopSettings(clientId).catch(() => null),
    sellerDetails(clientId)
  ]);
  const shop = row ?? null;
  const fallbackName = settings?.businessName ?? null;
  return {
    slug: shop?.slug ?? null,
    url: shop ? shopUrl(shopBaseUrl(), shop.slug) : null,
    isLive: shop?.isLive ?? false,
    displayName: shop?.displayName ?? fallbackName,
    logoUrl: shop?.logoUrl ?? seller?.logoUrl ?? null,
    /** The square one for the browser tab. Null means the page falls back to the logo. */
    iconUrl: shop?.iconUrl ?? null,
    bannerUrl: shop?.bannerUrl ?? null,
    accent: shop?.accent ?? null,
    locationIds: shop?.locationIds ?? [],
    hideOutOfStock: shop?.hideOutOfStock ?? false,
    showFewLeft: shop?.showFewLeft ?? true,
    acceptsOrders: shop?.acceptsOrders ?? false,
    payOnDelivery: shop?.payOnDelivery ?? true,
    payOnline: shop?.payOnline ?? false,
    // Pay by UPI: the tick here; how (DIRECT / RAZORPAY) and whether it can take money, from Settings -> Payments.
    payByUpi: shop?.payByUpi ?? false,
    upiWay: shop?.upiWay ?? 'DIRECT',
    upiReady: shop ? (shop.upiWay === 'RAZORPAY' ? (await paymentAccounts.readiness(clientId).catch(() => ({ ready: false }))).ready : !!shop.upiId) : false,
    deliveryFee: Number(shop?.deliveryFee ?? 0),
    freeDeliveryAbove: shop?.freeDeliveryAbove == null ? null : Number(shop.freeDeliveryAbove),
    minOrderValue: shop?.minOrderValue == null ? null : Number(shop.minOrderValue),
    deliverPincodes: shop?.deliverPincodes ?? [],
    tryOn: shop?.tryOn ?? false,
    showAllPhotos: shop?.showAllPhotos ?? true,
    accounts: shop?.accounts ?? true,
    wishlist: shop?.wishlist ?? true,
    reviews: shop?.reviews ?? true,
    showBalances: shop?.showBalances ?? true,
    /** Whether the platform can do try-on at all, so the screen can say why the switch is off. */
    tryOnAvailable: Boolean(env.SHOPPER_TRYON_GATEWAY_URL),
    returnPolicy: shop?.returnPolicy ?? null,
    grievanceName: shop?.grievanceName ?? null,
    grievancePhone: shop?.grievancePhone ?? null,
    grievanceEmail: shop?.grievanceEmail ?? null,
    /** What is still missing before it can be opened, in the owner's words. */
    missingBeforeLive: readyToGoLive(shop ?? {}, fallbackName)
  };
}

/**
 * Claim an address, or change one that has never been live.
 *
 * A slug is taken for good once a shop has been live on it, because by then it is on QR codes and
 * in messages nobody can edit. Before that it is just a choice, and changing your mind should be
 * allowed -- so the history row is written when the shop goes LIVE, not when the slug is picked.
 */
export async function chooseSlug(clientId: string, raw: unknown) {
  const slug = checkSlug(raw);

  const taken = await prisma.onlineShopSlugHistory.findUnique({ where: { slug } });
  if (taken && taken.clientId !== clientId) {
    throw new OnlineShopRuleError('Another shop has used that web address. Choose a different one.');
  }
  const inUse = await prisma.onlineShop.findUnique({ where: { slug }, select: { clientId: true } });
  if (inUse && inUse.clientId !== clientId) {
    throw new OnlineShopRuleError('Another shop already has that web address. Choose a different one.');
  }

  const existing = await prisma.onlineShop.findUnique({ where: { clientId }, select: { slug: true, isLive: true } });
  if (existing?.isLive && existing.slug !== slug) {
    throw new OnlineShopRuleError(
      'Your shop is already open at its current address, which customers may have saved or scanned. ' +
      'Close the shop first if you really want to change it.'
    );
  }

  await prisma.onlineShop.upsert({
    where: { clientId },
    create: { clientId, slug, locationIds: [] },
    update: { slug }
  });
  return settingsFor(clientId);
}

/** Everything except the address, which has its own rules. */
export async function save(clientId: string, input: {
  displayName?: unknown; accent?: unknown; locationIds?: unknown; hideOutOfStock?: unknown; showFewLeft?: unknown;
  returnPolicy?: unknown; grievanceName?: unknown; grievancePhone?: unknown; grievanceEmail?: unknown;
  acceptsOrders?: unknown; payOnDelivery?: unknown; payOnline?: unknown; payByUpi?: unknown;
  deliveryFee?: unknown; freeDeliveryAbove?: unknown; minOrderValue?: unknown;
  deliverPincodes?: unknown; tryOn?: unknown; showAllPhotos?: unknown;
  accounts?: unknown; wishlist?: unknown; reviews?: unknown; showBalances?: unknown;
}) {
  const shop = await prisma.onlineShop.findUnique({ where: { clientId } });
  if (!shop) throw new OnlineShopRuleError('Choose a web address for your shop first.');

  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) || null : undefined);

  /*
   * Money the owner typed. Blank means "no figure", which is a real answer for "free delivery
   * above" and for "smallest order" -- not zero, which would mean free delivery on everything and
   * a minimum of nothing. Anything that is not a number at all is left alone rather than saved as
   * a zero the shop never meant.
   */
  const money = (v: unknown, { nullable }: { nullable: boolean }) => {
    if (v === undefined) return undefined;
    if (v === null || v === '') return nullable ? null : undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return undefined;
    return Math.round(n * 100) / 100;
  };

  /*
   * A shop cannot take orders with no way to pay: the customer would reach the last step of a
   * checkout and find nothing to press. Said here rather than discovered there.
   */
  /*
   * PAYING ONLINE CANNOT BE SWITCHED ON, because nothing takes the money yet.
   *
   * The flag, the pay way, the radio button on the checkout and the "Card, UPI or net banking"
   * under it were all built ahead of the gateway -- see PLAN-online-shop-payments.md, which says
   * plainly that Phase 4 is a plan and nothing is built. A shop that turned this on offered its
   * customers "Pay now", took the order, wrote it `paid: false`, and never asked for a rupee. That
   * is not a missing feature; it is a switch that promises what the code cannot do.
   *
   * Refused here rather than hidden in the screen, because the screen is not the only way in.
   */
  /*
   * Paying online is switched on only when it can actually take money: the shop's own Razorpay
   * account, keys that work, and LIVE keys. It was refused outright while nothing took the money;
   * now the refusal says exactly what is missing. Turning it OFF is always allowed.
   */
  if (input.payOnline === true && !shop.payOnline) {
    const ready = await paymentAccounts.readiness(clientId);
    if (!ready.ready) {
      throw new OnlineShopRuleError(`Paying online cannot be switched on yet. ${ready.why}`);
    }
  }

  // Pay by UPI is switched on only once its way can take money (a UPI ID, or working Razorpay keys). Off is always allowed.
  if (input.payByUpi === true && !shop.payByUpi) {
    const ok = shop.upiWay === 'RAZORPAY' ? (await paymentAccounts.readiness(clientId)).ready : !!shop.upiId;
    if (!ok) {
      throw new OnlineShopRuleError(shop.upiWay === 'RAZORPAY'
        ? 'Pay by UPI cannot be switched on yet: your Razorpay keys are not working. Check them in Settings → Payments.'
        : 'Pay by UPI cannot be switched on yet. Add your UPI ID in Settings → Payments first.');
    }
  }

  const wantsOrders = input.acceptsOrders === true;
  if (wantsOrders) {
    const onDelivery = input.payOnDelivery === undefined ? shop.payOnDelivery : input.payOnDelivery === true;
    const online = input.payOnline === undefined ? shop.payOnline : input.payOnline === true;
    const upi = input.payByUpi === undefined ? shop.payByUpi : input.payByUpi === true;
    if (!onDelivery && !online && !upi) {
      throw new OnlineShopRuleError('Choose at least one way customers can pay before you take orders.');
    }
    if (!shop.locationIds.length && input.locationIds === undefined) {
      throw new OnlineShopRuleError('Choose which store sells online before you take orders.');
    }
  }

  // Only locations this shop actually has, and only ones that can sell: a godown quietly added by
  // hand must not put its stock in front of customers.
  let locationIds: string[] | undefined;
  if (input.locationIds !== undefined) {
    const asked = Array.isArray(input.locationIds) ? input.locationIds.filter((x): x is string => typeof x === 'string') : [];
    const real = await prisma.stockLocation.findMany({
      where: { clientId, id: { in: asked }, active: true },
      select: { id: true }
    });
    if (asked.length && real.length !== asked.length) {
      throw new OnlineShopRuleError('One of those stores is not yours, or is switched off.');
    }
    locationIds = real.map(l => l.id);
  }

  /*
   * Where the shop will deliver. Empty means everywhere, which is what most shops mean when they
   * have not thought about it -- so a list that is typed and then emptied goes back to everywhere
   * rather than to nowhere. Only six-digit PIN codes, because a list with "Hyd" in it would refuse
   * every real customer silently.
   */
  let deliverPincodes: string[] | undefined;
  if (input.deliverPincodes !== undefined) {
    const asked = Array.isArray(input.deliverPincodes) ? input.deliverPincodes : [];
    const good = [...new Set(asked
      .map(v => String(v ?? '').replace(/\D/g, ''))
      .filter(v => /^[1-9][0-9]{5}$/.test(v)))].slice(0, 500);
    if (asked.length && !good.length) {
      throw new OnlineShopRuleError('Those do not look like PIN codes. A PIN code is six digits.');
    }
    deliverPincodes = good;
  }

  const fee = money(input.deliveryFee, { nullable: false });
  const freeAbove = money(input.freeDeliveryAbove, { nullable: true });
  const minOrder = money(input.minOrderValue, { nullable: true });

  await prisma.onlineShop.update({
    where: { clientId },
    data: {
      displayName: text(input.displayName, 60),
      accent: typeof input.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(input.accent.trim()) ? input.accent.trim() : undefined,
      ...(locationIds !== undefined ? { locationIds } : {}),
      ...(input.hideOutOfStock !== undefined ? { hideOutOfStock: input.hideOutOfStock === true } : {}),
      ...(input.showFewLeft !== undefined ? { showFewLeft: input.showFewLeft === true } : {}),
      ...(input.acceptsOrders !== undefined ? { acceptsOrders: input.acceptsOrders === true } : {}),
      ...(input.payOnDelivery !== undefined ? { payOnDelivery: input.payOnDelivery === true } : {}),
      ...(input.payOnline !== undefined ? { payOnline: input.payOnline === true } : {}),
      ...(input.payByUpi !== undefined ? { payByUpi: input.payByUpi === true } : {}),
      ...(fee !== undefined && fee !== null ? { deliveryFee: fee } : {}),
      ...(freeAbove !== undefined ? { freeDeliveryAbove: freeAbove } : {}),
      ...(minOrder !== undefined ? { minOrderValue: minOrder } : {}),
      ...(deliverPincodes !== undefined ? { deliverPincodes } : {}),
      ...(input.tryOn !== undefined ? { tryOn: input.tryOn === true } : {}),
      ...(input.showAllPhotos !== undefined ? { showAllPhotos: input.showAllPhotos === true } : {}),
      // Customer accounts: true or false only; anything else leaves the setting as it was.
      ...(typeof input.accounts === 'boolean' ? { accounts: input.accounts } : {}),
      ...(typeof input.wishlist === 'boolean' ? { wishlist: input.wishlist } : {}),
      ...(typeof input.reviews === 'boolean' ? { reviews: input.reviews } : {}),
      ...(typeof input.showBalances === 'boolean' ? { showBalances: input.showBalances } : {}),
      returnPolicy: text(input.returnPolicy, 4000),
      grievanceName: text(input.grievanceName, 80),
      grievancePhone: text(input.grievancePhone, 20),
      grievanceEmail: text(input.grievanceEmail, 120)
    }
  });
  return settingsFor(clientId);
}

/**
 * Open or close the shop.
 *
 * Opening writes the slug into the history in the same transaction, which is the moment it stops
 * being a choice and becomes an address somebody may scan off a poster. Closing leaves the history
 * behind on purpose.
 */
export async function setLive(clientId: string, live: boolean) {
  const shop = await prisma.onlineShop.findUnique({ where: { clientId } });
  if (!shop) throw new OnlineShopRuleError('Choose a web address for your shop first.');

  if (live) {
    const settings = await getShopSettings(clientId).catch(() => null);
    const missing = readyToGoLive(shop, settings?.businessName);
    if (missing.length) {
      throw new OnlineShopRuleError(`Before your shop can open, it needs ${missing.join(', and ')}.`);
    }
    await prisma.$transaction([
      prisma.onlineShopSlugHistory.upsert({
        where: { slug: shop.slug },
        create: { slug: shop.slug, clientId },
        update: { releasedAt: null }
      }),
      prisma.onlineShop.update({ where: { clientId }, data: { isLive: true } })
    ]);
  } else {
    await prisma.onlineShop.update({ where: { clientId }, data: { isLive: false } });
  }
  return settingsFor(clientId);
}

// ── The shopper's side: public, nobody signed in ───────────────────────────────────────────

export type PublicShopState = 'OPEN' | 'CLOSED' | 'UNKNOWN';

/**
 * Who this address belongs to, and whether it is open.
 *
 * A closed shop answers CLOSED, not "no such shop": somebody who saved the link deserves to be
 * told the shop is not open rather than left thinking they mistyped. An address nobody has ever
 * used answers UNKNOWN, and says nothing about whether it once existed.
 */
/**
 * Does this shop deliver to one PIN code?
 *
 * Asked before the shopper has typed anything else. The same refusal already exists at the end
 * of the checkout -- after a name, a phone number and a full address have been entered -- which
 * is the worst possible moment to learn it: everything asked for was wasted, and the shopper is
 * left with a red line under a form they have just filled in.
 *
 * Answers one PIN code at a time and never returns the list. See the note on deliversEverywhere.
 */
export async function deliversTo(slugRaw: unknown, pincodeRaw: unknown): Promise<
  { ok: false; reason: 'BAD_PINCODE' } | { ok: true; delivers: boolean; everywhere: boolean }
> {
  const pincode = String(pincodeRaw ?? '').replace(/\D/g, '');
  if (!/^[1-9][0-9]{5}$/.test(pincode)) return { ok: false, reason: 'BAD_PINCODE' };

  const slug = String(slugRaw ?? '').trim().toLowerCase();
  const shop = await prisma.onlineShop.findUnique({
    where: { slug },
    select: { isLive: true, deliverPincodes: true }
  });
  // A shop that is not open answers nothing at all, rather than leaking that the address exists.
  if (!shop || !shop.isLive) return { ok: true, delivers: false, everywhere: false };

  const everywhere = shop.deliverPincodes.length === 0;
  return { ok: true, delivers: everywhere || shop.deliverPincodes.includes(pincode), everywhere };
}

export async function publicShop(slugRaw: unknown): Promise<
  | { state: 'UNKNOWN' }
  | { state: 'CLOSED'; name: string }
  | { state: 'OPEN'; clientId: string; name: string; logoUrl: string | null; iconUrl: string | null; bannerUrl: string | null;
      accent: string | null; currency: string; hideOutOfStock: boolean; showFewLeft: boolean; locationIds: string[];
      /** Whether this shop shows every photograph or only the finished ones. */
      allPhotos: boolean;
      seller: { name: string | null; address: string | null; gstNumber: string | null };
      /** The shop's own number, for "Ask on WhatsApp". Phase 1 has no basket: this IS the order. */
      whatsapp: string | null;
      banners: Awaited<ReturnType<typeof banners.publicFor>>;
      /** The line across the top of every page, while switched on and inside its days; else null. */
      announcement: ReturnType<typeof announcement.publicOf>;
      /** What this shop actually sells: the nav, the filter rail and the price range, from its own catalogue. */
      facets: Facets;
      /** Whether this shop offers "see it on you". */
      tryOn: boolean;
      /** Whether this shop can send a code to prove a phone number, so the page offers it only where it works. */
      canVerifyPhone: boolean;
      /** Customer accounts (the shop's settings): sign in, the wishlist (needs accounts), balances on the account. */
      accounts: boolean; wishlist: boolean; reviews: boolean; showBalances: boolean;
      lengths: { minCut: number; quickLengths: number[] } | null;
      /** Whether a customer can actually buy here, and on what terms. */
      buying: {
        open: boolean;
        payWays: ('UPI' | 'ON_DELIVERY' | 'ONLINE')[];
        upiWay: 'DIRECT' | 'RAZORPAY' | null;
        deliveryFee: number;
        freeDeliveryAbove: number | null;
        minOrderValue: number | null;
        /** Whether the shop delivers anywhere, so a page knows to offer a PIN code check. */
        deliversEverywhere: boolean;
      };
      grievance: { name: string | null; phone: string | null; email: string | null };
      returnPolicy: string | null }
> {
  const slug = typeof slugRaw === 'string' ? slugRaw.trim().toLowerCase() : '';
  if (!slug || slug.length > 40) return { state: 'UNKNOWN' };

  const shop = await prisma.onlineShop.findUnique({ where: { slug } });
  if (!shop) return { state: 'UNKNOWN' };

  const [settings, seller, shown, facets, canProve, payReady] = await Promise.all([
    getShopSettings(shop.clientId).catch(() => null),
    sellerDetails(shop.clientId),
    banners.publicFor(shop.clientId).catch(() => []),
    // Sent with the shop itself rather than fetched separately: the nav and the filter rail are
    // part of the page's furniture, and a second round trip for them shows an empty nav first.
    facetsFor(shop.clientId, { locationIds: shop.locationIds, hideOutOfStock: shop.hideOutOfStock })
      .catch(() => ({ categories: [], dressTypes: [], fabrics: [], crafts: [], brands: [], weaves: [], patterns: [], occasions: [], colours: [], price: null, total: 0 })),
    // Whether the shop's own WhatsApp is linked. Remembered for a minute inside canVerify, so this
    // is not a call to another service on every page load.
    canVerify(shop.clientId).catch(() => false),
    // Only asked when the switch is on: most shops never look at the payments table at all.
    (shop.payOnline || (shop.payByUpi && shop.upiWay === 'RAZORPAY')) ? paymentAccounts.readiness(shop.clientId).then(r => r.ready).catch(() => false) : Promise.resolve(false)
  ]);
  const name = shop.displayName?.trim() || settings?.businessName?.trim() || 'This shop';
  // The switch alone is not enough: keys revoked, or swapped for test keys, since it was turned on.
  const payOnlineNow = shop.payOnline && payReady;
  // The same rule as the checkout (checkout.orderingFor): UPI only when its way can take money.
  const upiNow = shop.payByUpi && (shop.upiWay === 'RAZORPAY' ? payReady : !!shop.upiId);
  if (!shop.isLive) return { state: 'CLOSED', name };
  // Cloth by the metre (PLAN-fabrics.md): the page's length picker needs the shop's smallest cut and quick lengths.
  const fabrics = await fabricSettings(shop.clientId).catch(() => null);

  return {
    state: 'OPEN',
    clientId: shop.clientId,
    name,
    logoUrl: shop.logoUrl ?? seller?.logoUrl ?? null,
    /*
     * The browser-tab icon, the shop's own square one if it set one. Falls back to the logo rather
     * than to nothing: a wordmark shrunk to sixteen pixels is a poor icon, but it is still the
     * shop's colours, and it beats the browser's blank default page mark.
     */
    iconUrl: shop.iconUrl ?? shop.logoUrl ?? seller?.logoUrl ?? null,
    bannerUrl: shop.bannerUrl ?? null,
    accent: shop.accent ?? null,
    currency: settings?.currency ?? 'INR',
    hideOutOfStock: shop.hideOutOfStock,
    showFewLeft: shop.showFewLeft,
    locationIds: shop.locationIds,
    allPhotos: shop.showAllPhotos,
    /*
     * Told to the page rather than worked out there: whether the Add to bag button exists at all
     * is the shop's decision, and a page that guessed would offer a checkout that then refused.
     */
    tryOn: shop.tryOn && Boolean(env.SHOPPER_TRYON_GATEWAY_URL),
    /*
     * Same reason as the line above, and it was missing. The checkout offered "Send me a code" to
     * every shopper of every shop, including shops with no WhatsApp linked, where the only
     * possible outcome of pressing it was a refusal.
     */
    canVerifyPhone: canProve,
    accounts: shop.accounts,
    wishlist: shop.accounts && shop.wishlist,
    reviews: shop.accounts && shop.reviews,
    showBalances: shop.showBalances,
    /** Null while the shop does not sell by the metre. Centimetres: the smallest cut and the quick lengths. */
    lengths: fabrics?.fabricsOn ? { minCut: fabrics.fabricMinCut, quickLengths: fabrics.fabricQuickLengths } : null,
    buying: {
      open: shop.acceptsOrders && (shop.payOnDelivery || payOnlineNow || upiNow),
      payWays: [
        ...(upiNow ? ['UPI' as const] : []),
        ...(shop.payOnDelivery ? ['ON_DELIVERY' as const] : []),
        ...(payOnlineNow ? ['ONLINE' as const] : [])
      ],
      /** How "Pay by UPI" works here: DIRECT (the shop's own QR page) or RAZORPAY (the payment window, UPI only). */
      upiWay: upiNow ? (shop.upiWay === 'RAZORPAY' ? 'RAZORPAY' : 'DIRECT') : null,
      deliveryFee: Number(shop.deliveryFee),
      freeDeliveryAbove: shop.freeDeliveryAbove == null ? null : Number(shop.freeDeliveryAbove),
      minOrderValue: shop.minOrderValue == null ? null : Number(shop.minOrderValue),
      /*
       * WHETHER the shop limits where it delivers -- never WHERE.
       *
       * The list itself is the shop's own business: it maps their delivery area, their reach and
       * arguably their customers, and a page that shipped it could be read by anybody including
       * the shop next door. This one boolean is all a page needs to decide whether to offer the
       * "do you deliver to me?" box at all, and a shopper's own PIN code is answered one at a
       * time by `deliversTo` below.
       */
      deliversEverywhere: shop.deliverPincodes.length === 0
    },
    // The Consumer Protection (E-Commerce) Rules 2020 require the seller's own details on the
    // page: the shop is the seller, not ScaleEzy.
    seller: {
      name: settings?.businessName ?? null,
      address: seller?.businessAddress ?? null,
      gstNumber: seller?.gstNumber ?? null
    },
    // The shop's own number, which it already has to show as a contact under the Consumer
    // Protection Rules. Nothing of a customer's is ever published here.
    whatsapp: seller?.businessPhone ?? shop.grievancePhone ?? null,
    banners: shown,
    announcement: announcement.publicOf(shop),
    facets,
    grievance: { name: shop.grievanceName, phone: shop.grievancePhone, email: shop.grievanceEmail },
    returnPolicy: shop.returnPolicy
  };
}

/**
 * The shop's catalogue as a shopper sees it.
 *
 * Built on the storefront catalogue service rather than reading products here, so the online shop
 * and a merchant's own website answer from one place and cannot drift apart. What this adds is the
 * shop's own choices: only its online locations, and whether a sold-out piece is hidden.
 */
/**
 * The shop's catalogue as a shopper browses it: search, filters, sorting, page by page.
 *
 * Built on the catalogue service's browse query rather than reading products here, so the online
 * shop and a merchant's own website answer from one place. What this adds is the shop's own
 * choices -- only its online locations, and whether a sold-out piece is hidden.
 */
/**
 * The offers a shop window may mention, loaded once per request.
 *
 * Offers were invisible until the bag. The engine knew, publicOffers already hands the list to
 * third-party storefronts, and our own shop -- the one storefront we write ourselves -- was the
 * only one not asking. One query per page of products, and the matching is pure.
 *
 * Never fatal. A shop whose offers cannot be read should still SELL; the window simply says
 * nothing about discounts, which is exactly where it was before any of this.
 */
async function windowOffers(shop: { clientId: string; locationIds: string[] }) {
  const locationId = shop.locationIds[0];
  if (!locationId) return [];
  try {
    return (await pricingQuoteService.publicOffers(shop.clientId, 'ONLINE', locationId)) as PublicOffer[];
  } catch (err) {
    console.error('[shop] could not read offers for the window:', (err as Error)?.message);
    return [];
  }
}

/** Puts the badge on a product and on each piece of it, using the shop's own live offers. */
function withOffers(product: any, offers: PublicOffer[]) {
  if (offers.length === 0) return product;

  const pieceOf = (v: any): ShopPiece => ({
    productCode: product.productCode,
    variantCode: v.variantCode,
    category: product.category,
    dressType: product.dressType,
    price: Number(v.price)
  });

  const variants = product.variants.map((v: any) => ({ ...v, offer: windowOfferFor(offers, pieceOf(v)) }));
  // The tile's one badge, and only when every piece a shopper could buy really gets it.
  const sellable = product.variants.filter((v: any) => v.sellable);
  return {
    ...product,
    variants,
    offer: windowOfferForProduct(offers, (sellable.length ? sellable : product.variants).map(pieceOf))
  };
}

/*
 * WHY THE SHOP NO LONGER ASKS FOR EVERY PHOTOGRAPH.
 *
 * A shop setting, "Show every photo of a product", passed allPhotos through to the catalogue,
 * and allPhotos includes RAW_UPLOAD. RAW_UPLOAD had meanwhile become the way a merchant says
 * "not in my shop": the Images tab's hide button sets it, the gallery labels those pictures NOT
 * IN YOUR SHOP, and the flat-lay upload promises "your flat-lay stays out of your shop".
 *
 * So one shop had twenty-two pictures it had deliberately hidden, every one of them visible to
 * customers, and pressing hide again changed nothing because the setting outranked it. The
 * owner hid one, showed it again, and reported that the shop never changed -- correctly, it
 * never did.
 *
 * A specific decision about one picture beats a default about all of them, so the picture wins
 * and the setting is gone from the shop screen. The column stays for now rather than being
 * dropped from under a running deployment; nothing reads it.
 */
export async function publicProducts(
  shop: { clientId: string; locationIds: string[]; hideOutOfStock: boolean; allPhotos?: boolean; showFewLeft?: boolean },
  opts: {
    q?: string; category?: string;
    /** Several choices per group (services/online-shop/filters.ts). */
    chosen?: Chosen;
    /** One value each, as callers wrote it before the lists: folded into `chosen`. */
    fabric?: string; craft?: string; dressType?: string;
    minPrice?: number; maxPrice?: number; sort?: string; page?: number; limit?: number;
    /** The live counts beside every choice (the side filters ask for them with the first page). */
    withCounts?: boolean;
  } = {}
) {
  const scope: CatalogueScope = { clientId: shop.clientId, locationIds: shop.locationIds, allPhotos: false, hideOutOfStock: shop.hideOutOfStock };
  const sort = ['NEW', 'PRICE_LOW', 'PRICE_HIGH', 'NAME'].includes(String(opts.sort))
    ? (opts.sort as 'NEW' | 'PRICE_LOW' | 'PRICE_HIGH' | 'NAME')
    : 'NEW';
  const chosen: Chosen = { ...(opts.chosen ?? {}) };
  for (const g of ['fabric', 'craft', 'dressType'] as const) if (opts[g] && !chosen[g]?.length) chosen[g] = [opts[g]!];

  const [page, counts] = await Promise.all([
    storefrontCatalogueService.browseProducts(scope, { q: opts.q, category: opts.category, chosen, minPrice: opts.minPrice, maxPrice: opts.maxPrice, sort, page: opts.page, limit: opts.limit }),
    opts.withCounts
      ? countsFor(shop.clientId, { locationIds: shop.locationIds, hideOutOfStock: shop.hideOutOfStock }, chosen,
          { q: opts.q, category: opts.category, minPrice: opts.minPrice, maxPrice: opts.maxPrice }).catch(() => null)
      : Promise.resolve(null)
  ]);

  const offers = await windowOffers(shop);
  const oneStore = await oneStoreMax(shop.clientId, shop.locationIds, page.products.flatMap(p => p.variants.map(v => v.variantCode)));
  const products = page.products.map(p => forShopper(p, shop.showFewLeft !== false, oneStore))
    .filter(p => (shop.hideOutOfStock ? p.variants.some(v => v.sellable) : true))
    .map(p => withOffers(p, offers));

  return { products, page: page.page, limit: page.limit, total: page.total, hasMore: page.hasMore, ...(counts ? { counts: counts.groups } : {}) };
}

/**
 * How few is "nearly gone".
 *
 * The cap matters more than the number. At or below this, the page may say how many are left; above
 * it, the shopper is told nothing at all -- so a shop holding two hundred sarees never publishes
 * that, and a competitor reading the page learns only that something is running out, which they
 * could see from the shelf anyway.
 */
const FEW_LEFT = 5;
/** For cloth by the metre, in centimetres: 2 m (5 would mean 5 cm). PLAN-fabrics decision 5. */
const FEW_LEFT_LENGTH = 200;

/**
 * What a shopper is allowed to see of a product.
 *
 * A shopper is told whether they can buy a piece, and -- only if the shop asked for it -- that a
 * piece is nearly gone. A stock count is otherwise the shop's business: "only 2 left" is a
 * decision for the SHOP to make, which is what showFewLeft is, rather than a figure published for
 * everybody.
 *
 * `fewLeft` is null unless all three hold: the shop asked, the piece can be bought at all, and
 * there are FEW_LEFT or fewer. Null means "say nothing", not "none left" -- sold out is `sellable`.
 */
/**
 * How many of each piece ONE of the shop's stores can sell right now (26 Nov 2026, owner: "it let me add one that was
 * out of stock, or 2 when 1 was left, and only stopped at the end"). Checkout sends a whole order from one store and
 * skips a store where the piece is switched off; the catalogue's figure adds every store together and counts stock in
 * a switched-off store. This is checkout's own reading, so the page, the bag and the order can never disagree.
 * One read for any number of pieces.
 */
export async function oneStoreMax(clientId: string, locationIds: string[], variantCodes: string[]): Promise<Map<string, number>> {
  const codes = [...new Set(variantCodes.filter(Boolean))];
  const out = new Map<string, number>();
  if (!codes.length) return out;
  const stores = locationIds.length
    ? locationIds
    : (await prisma.stockLocation.findMany({ where: { clientId, active: true }, select: { id: true } })).map(l => l.id);
  const variants = await prisma.productVariant.findMany({
    where: { clientId, variantCode: { in: codes } },
    select: {
      variantCode: true,
      stocks: { where: { locationId: { in: stores } }, select: { locationId: true, quantity: true, reservedQty: true } },
      locationProfiles: { where: { locationId: { in: stores }, isAvailable: false }, select: { locationId: true } }
    }
  });
  for (const v of variants) {
    const off = new Set(v.locationProfiles.map(p => p.locationId));
    let best = 0;
    for (const st of v.stocks) if (!off.has(st.locationId)) best = Math.max(best, st.quantity - st.reservedQty);
    out.set(v.variantCode, Math.max(0, best));
  }
  return out;
}

function forShopper(
  p: Awaited<ReturnType<typeof storefrontCatalogueService.getProduct>> & object,
  showFewLeft: boolean,
  /** oneStoreMax for these pieces: when given, what a shopper may put in the bag. */
  oneStore?: Map<string, number>
) {
  const can = (v: any) => (oneStore ? (oneStore.get(v.variantCode) ?? 0) : (v.stock.available ?? 0));
  return {
    ...p,
    variants: p.variants.map(v => ({
      sku: v.sku, variantCode: v.variantCode, size: v.size, colour: v.colour,
      // The shade the shop recorded, so a swatch on the page is the colour in the photograph
      // rather than whatever a browser makes of the word "maroon".
      colourHex: v.colourHex,
      price: v.price, compareAtPrice: v.compareAtPrice, currency: v.currency,
      // shortcut: a service (no stock count) is not sold in the online shop -- checkout reserves stock; sell it at the till.
      sellable: v.stock.sellable && v.stock.available !== null && can(v) > 0,
      // The most that can go in the bag (one store's stock), so "add" stops there rather than at the checkout.
      maxQty: v.stock.available === null ? 0 : can(v),
      fewLeft: showFewLeft && v.stock.sellable && v.stock.available !== null && can(v) > 0 && can(v) <= (p.soldBy === 'METRE' ? FEW_LEFT_LENGTH : FEW_LEFT)
        ? can(v)
        : null
    }))
  };
}

/** One product, by the code its page is addressed with. */
export async function publicProduct(
  shop: { clientId: string; locationIds: string[]; allPhotos?: boolean; showFewLeft?: boolean },
  productCode: unknown
) {
  const code = typeof productCode === 'string' ? productCode.trim() : '';
  if (!code) throw fail(400, 'Which product is missing.');
  /*
   * RAW_UPLOAD IS NEVER SHOWN TO A CUSTOMER. See publicProducts above.
   */
  const scope: CatalogueScope = { clientId: shop.clientId, locationIds: shop.locationIds, allPhotos: false };
  const p = await storefrontCatalogueService.getProduct(scope, code, { withLengths: true });
  if (!p) return null;
  // The same badge the tile wore, and per size as well: the page is where a shopper picks one,
  // and an offer that covers only the large is a fact they need at that moment.
  const oneStore = await oneStoreMax(shop.clientId, shop.locationIds, p.variants.map(v => v.variantCode));
  return withOffers(forShopper(p, shop.showFewLeft !== false, oneStore), await windowOffers(shop));
}

/**
 * Several products by code, as their own pages would show them, in the order asked (reel links, 16 Nov). Offers are
 * read once for all of them, and the products side by side. A code that is no longer a product a shopper may see is
 * simply left out.
 */
export async function publicPieces(
  shop: { clientId: string; locationIds: string[]; showFewLeft?: boolean },
  codes: string[],
  /** One reel link holds at most 24 pieces; the page of ALL reels asks for more at once (17 Nov 2026). */
  max = 24
) {
  const wanted = [...new Set(codes.filter(c => typeof c === 'string' && c.trim()))].slice(0, max);
  if (!wanted.length) return [];
  const scope: CatalogueScope = { clientId: shop.clientId, locationIds: shop.locationIds, allPhotos: false };
  // One read for all of them (it was one read per piece: a reel of twelve asked the database thirty-six things).
  const [offers, rows] = await Promise.all([
    windowOffers(shop),
    storefrontCatalogueService.getProducts(scope, wanted, { withLengths: true })
  ]);
  const byCode = new Map(rows.map(r => [r.productCode, r]));
  const oneStore = await oneStoreMax(shop.clientId, shop.locationIds, rows.flatMap(r => r.variants.map(v => v.variantCode)));
  return wanted.map(c => byCode.get(c)).filter(Boolean).map(p => withOffers(forShopper(p!, shop.showFewLeft !== false, oneStore), offers));
}

/** How many tiles "Customers who bought this also bought" shows at most. */
const ALSO_BOUGHT_TILES = 8;

/*
 * Which products go together, remembered for a few minutes per product. Working it out reads two
 * years of the shop's bills, and every product page asks -- crawlers included. What goes together
 * barely moves in ten minutes; whether a piece can be bought does, so that is still read fresh below.
 */
const TOGETHER_MS = 10 * 60 * 1000;
const TOGETHER_MAX = 2000;
const together = new Map<string, { at: number; codes: string[] }>();
async function togetherFor(clientId: string, productCode: string, now = Date.now()) {
  const key = `${clientId}\u0000${productCode}`;
  const held = together.get(key);
  if (held && now - held.at < TOGETHER_MS) return held.codes;
  const codes = await alsoBoughtCodes(clientId, productCode, ALSO_BOUGHT_TILES * 3);
  together.delete(key);
  together.set(key, { at: now, codes });
  // Oldest first out (a Map keeps insertion order), so a crawl through the catalogue cannot grow it for ever.
  while (together.size > TOGETHER_MAX) together.delete(together.keys().next().value!);
  return codes;
}

/**
 * "Customers who bought this also bought", for a product's page: from the shop's own bills (till and
 * online), only what at least two different people bought together, and only pieces a shopper can
 * buy online right now. Empty -- and the row hidden -- until the shop has that history.
 */
export async function publicAlsoBought(
  shop: { clientId: string; locationIds: string[]; showFewLeft?: boolean },
  productCode: unknown
) {
  const code = typeof productCode === 'string' ? productCode.trim() : '';
  if (!code) throw fail(400, 'Which product is missing.');
  const codes = await togetherFor(shop.clientId, code);
  if (!codes.length) return { products: [] };
  const scope: CatalogueScope = { clientId: shop.clientId, locationIds: shop.locationIds, allPhotos: false };
  const offers = await windowOffers(shop);
  const products: any[] = [];
  // Most shared buyers first; each through the same catalogue the shop page reads, so prices,
  // hidden photos and offers are exactly what that product's own page would show.
  // A row's worth at a time, side by side: one after another was 3-5 seconds on a product page.
  for (let i = 0; i < codes.length && products.length < ALSO_BOUGHT_TILES; i += ALSO_BOUGHT_TILES) {
    const batch = await Promise.all(codes.slice(i, i + ALSO_BOUGHT_TILES).map(c => storefrontCatalogueService.getProduct(scope, c, { withLengths: true })));
    for (const p of batch) {
      if (!p) continue;
      const shown = forShopper(p, shop.showFewLeft !== false);
      if (!shown.variants.some(v => v.sellable)) continue;
      products.push(withOffers(shown, offers));
      if (products.length === ALSO_BOUGHT_TILES) break;
    }
  }
  return { products };
}

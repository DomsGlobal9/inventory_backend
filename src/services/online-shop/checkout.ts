import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { parcelView, PARCEL_SELECT } from '../shipping';
import { prisma } from '../../lib/prisma';
import { salesOrderService } from '../sales-order.service';
import { pricingQuoteService, fingerprint, toMinor, fromMinor } from '../pricing';
import { phoneForOutsideCustomer } from '../customer.service';
import { generateSequentialCode } from '../../utils/codeGenerator';
import { normalisePhone } from '../../lib/phone';
import { afterCommit } from '../../lib/afterCommit';
import { OnlineShopRuleError } from './rules';
import { sendOrderPlacedNotice, emailOrderPlaced, tellTheShop, orderCancelled } from './notices';
import { claimInTx } from './upi';
import { rememberFromOrder as rememberAddress } from './addresses';
import { ordered as bagOrdered } from './bag-ordered';
import { whoIs } from './otp';
import { paymentAccounts } from '../payments/account.service';
import { paymentSummary } from '../payments/payment-rules';
import { customerParcels, orderStateOf, progressOf } from './tracking';
import { isMeasured, quantityProblem, formatQty } from '../../lib/units';

/**
 * A customer buying from a shop's own online shop.
 *
 * EVERYTHING HERE IS THE SHOP'S OWN. The prices are the shop's prices, resolved for the store the
 * order will be sent from. The discounts are the offers the shop authored, applied by the same
 * pricing engine the till uses -- so a "Festival 10%" the shop set up for ONLINE takes effect here
 * without anybody writing a line of shop-page code. The stock held is the shop's stock at a store
 * the shop chose to sell online from. And the order that comes out is an ordinary SalesOrder on the
 * ONLINE channel: the same row a counter sale or a Shopify order becomes, appearing in the same
 * Orders screen, dispatched by the same dispatch, returned by the same returns.
 *
 * Nothing about an online order is special except where it came from and how it was paid.
 */

/** Where an order from this shop says it came from, beside the key the browser made up. */
export const SHOP_SOURCE = 'SCALEEZY_SHOP';

/*
 * A basket a real person could be carrying. Twenty lines and ten of any one piece is far beyond
 * what a saree shop sells in one go, and well short of what makes the pricing engine work hard --
 * which matters because this is reachable by anybody on the internet with no account at all.
 */
const MAX_LINES = 20;
const MAX_PER_LINE = 10;
/** Cloth by the metre (PLAN-fabrics.md): up to 100 m on one line, in centimetres. Pieces keep MAX_PER_LINE. */
const MAX_LENGTH_PER_LINE = 10_000;

export type BasketLine = { variantCode: string; quantity: number };

/** What the shop settled on for taking orders, read as one thing. */
export async function orderingFor(clientId: string) {
  const shop = await prisma.onlineShop.findUnique({
    where: { clientId },
    select: {
      isLive: true, locationIds: true,
      acceptsOrders: true, payOnDelivery: true, payOnline: true,
      deliveryFee: true, freeDeliveryAbove: true, minOrderValue: true,
      deliverPincodes: true,
      payByUpi: true, upiWay: true, upiId: true, upiName: true
    }
  });
  if (!shop) return null;
  const ways: ('UPI' | 'ON_DELIVERY' | 'ONLINE')[] = [];
  // The switch AND working live keys. A shop whose keys have since gone bad keeps its switch on but
  // stops offering the option, so no customer is walked to a Pay button that will refuse them.
  const razorpayReady = (shop.payOnline || (shop.payByUpi && shop.upiWay === 'RAZORPAY')) && (await paymentAccounts.readiness(clientId)).ready;
  // UPI first (26 Nov 2026): no fee for the shop. Offered only when its way can take money: a UPI ID, or working keys.
  if (shop.payByUpi && (shop.upiWay === 'RAZORPAY' ? razorpayReady : !!shop.upiId)) ways.push('UPI');
  if (shop.payOnDelivery) ways.push('ON_DELIVERY');
  if (shop.payOnline && razorpayReady) ways.push('ONLINE');
  return {
    ...shop,
    payWays: ways,
    /* A shop that takes orders but offers no way to pay is not taking orders. */
    open: shop.isLive && shop.acceptsOrders && ways.length > 0
  };
}

/** The basket as the shopper sent it, tidied and refused early if it is nonsense. */
function tidy(raw: unknown): BasketLine[] {
  const rows = Array.isArray(raw) ? raw : [];
  if (rows.length === 0) throw new OnlineShopRuleError('There is nothing in your bag.');

  // Merged rather than refused: a shopper who adds the same piece twice means two of it, and the
  // pricing engine needs each piece once with its full quantity.
  const byCode = new Map<string, number>();
  for (const row of rows) {
    const code = typeof row?.variantCode === 'string' ? row.variantCode.trim() : '';
    const qty = Number(row?.quantity);
    if (!code) throw new OnlineShopRuleError('Something in your bag could not be read. Empty it and try again.');
    if (!Number.isInteger(qty) || qty <= 0) throw new OnlineShopRuleError('How many of each piece has to be a whole number (a length in whole centimetres).');
    // Capped per unit once the product is known (resolve): 10 pieces, or 100 m of cloth.
    // Not capped to 100 m here: an asked-for 100.5 m is refused in words in resolve(), never quietly cut short.
    byCode.set(code, Math.min((byCode.get(code) ?? 0) + qty, 1_000_000));
  }

  /*
   * Counted AFTER merging, because the limit is on different pieces and that is what merging
   * produces. Counted before, twenty-one rows of the same saree -- which is one piece -- was
   * refused as "a bag can hold 20 different pieces": untrue, and nothing the shopper could act on.
   * The body itself is capped at 32kb by the router, so this is not what keeps the payload small.
   */
  if (byCode.size > MAX_LINES) throw new OnlineShopRuleError(`A bag can hold ${MAX_LINES} different pieces.`);
  return [...byCode].map(([variantCode, quantity]) => ({ variantCode, quantity }));
}

type Resolved = {
  variantId: string; variantCode: string; quantity: number;
  title: string; productCode: string; size: string | null; colour: string | null; colourHex: string | null;
  imageUrl: string | null;
  soldBy: string;
  stocks: { locationId: string; quantity: number; reservedQty: number }[];
  profiles: { locationId: string; isAvailable: boolean }[];
};

/**
 * The pieces in the bag, as this shop's own rows.
 *
 * A shopper's bag lives in their browser and may be days old. A piece taken off sale, or moved to
 * the bin, is named in the refusal -- "Kanchipuram Silk Saree is no longer sold" -- because a bag
 * that simply refuses gives a customer nothing to act on.
 */
async function resolve(clientId: string, lines: BasketLine[]): Promise<Resolved[]> {
  const rows = await prisma.productVariant.findMany({
    where: { clientId, variantCode: { in: lines.map(l => l.variantCode) } },
    select: {
      id: true, variantCode: true, size: true, colorName: true, hexCode: true,
      product: {
        select: {
          title: true, productCode: true, status: true, trashedAt: true, soldBy: true, minCut: true, sellInShop: true, sellOnline: true,
          images: {
            where: { imageType: { in: ['COVER', 'GALLERY'] } },
            select: { url: true, isPrimary: true, variantId: true },
            orderBy: { orderIndex: 'asc' }
          }
        }
      },
      stocks: { select: { locationId: true, quantity: true, reservedQty: true } },
      locationProfiles: { select: { locationId: true, isAvailable: true } }
    }
  });
  const byCode = new Map(rows.map(r => [r.variantCode, r]));
  const shop = await prisma.clientSettings.findUnique({ where: { clientId }, select: { fabricMinCut: true, fabricsOn: true } });

  return lines.map(line => {
    const v = byCode.get(line.variantCode);
    if (!v) throw new OnlineShopRuleError('Something in your bag is no longer in this shop. Take it out and try again.');
    if (v.product.trashedAt || v.product.status !== 'ACTIVE' || v.product.sellInShop === false) {
      throw new OnlineShopRuleError(`${v.product.title} is no longer sold. Take it out of your bag.`);
    }
    // Switched off online by the shop (PLAN-sell-online.md): still at the counter, not here.
    if (v.product.sellOnline === false) throw new OnlineShopRuleError(`${v.product.title} is no longer sold online. Take it out of your bag.`);
    // How much may be on this line, per unit (PLAN-fabrics.md): a length is checked against the smallest cut and
    // 100 m; pieces stay at 10, as before (merged extras are quietly capped, exactly as they always were).
    let quantity = line.quantity;
    if (isMeasured(v.product.soldBy)) {
      if (!shop?.fabricsOn) throw new OnlineShopRuleError(`${v.product.title} cannot be bought online right now. Take it out of your bag.`);
      const why = quantityProblem(quantity, v.product, shop.fabricMinCut);
      if (why) throw new OnlineShopRuleError(`${v.product.title}: ${why}`);
      if (quantity > MAX_LENGTH_PER_LINE) throw new OnlineShopRuleError(`${v.product.title}: at most ${formatQty(MAX_LENGTH_PER_LINE, v.product.soldBy)} on one order.`);
    } else {
      quantity = Math.min(quantity, MAX_PER_LINE);
    }
    const mine = v.product.images.filter(i => i.variantId === v.id);
    const photo = (mine.find(i => i.isPrimary) ?? mine[0]
      ?? v.product.images.find(i => i.isPrimary) ?? v.product.images[0])?.url ?? null;
    return {
      variantId: v.id, variantCode: v.variantCode, quantity,
      title: v.product.title, productCode: v.product.productCode,
      size: v.size ?? null, colour: v.colorName ?? null,
      colourHex: hex(v.hexCode), imageUrl: photo, soldBy: v.product.soldBy ?? 'PIECE',
      stocks: v.stocks, profiles: v.locationProfiles
    };
  });
}

/** Only a real colour reaches a page; see the note in storefront-catalogue.service.ts. */
function hex(raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw.trim().replace(/^#/, '') : '';
  if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$/i.test(v)) return null;
  return `#${(v.length === 3 ? v.split('').map(c => c + c).join('') : v).toLowerCase()}`;
}

/**
 * Which of the shop's stores this order is sent from.
 *
 * An order belongs to one store -- that is what holds the stock, what the pricing is resolved for,
 * and what packs the box. So: the first of the shop's chosen stores that can supply the WHOLE bag.
 * Taking the first store blindly would hold stock it does not have when the piece is in the godown;
 * splitting a bag across stores is a different thing entirely and this does not pretend to do it.
 *
 * When no single store can supply everything, the piece standing in the way is named, because
 * "sorry" on a checkout page loses the sale and tells the customer nothing.
 */
function chooseStore(locationIds: string[], items: Resolved[]): string {
  for (const locationId of locationIds) {
    const short = items.find(i => !canSupply(i, locationId));
    if (!short) return locationId;
  }
  // Nowhere can do all of it. Say which piece is the problem, using the store that comes closest.
  const short = items.find(i => !locationIds.some(id => canSupply(i, id)));
  if (short) {
    throw new OnlineShopRuleError(
      `${describePiece(short)} is not available in the quantity you asked for. ` +
      'Change the number, or take it out of your bag.'
    );
  }
  throw new OnlineShopRuleError(
    'These pieces are in different stores, so they cannot be sent together. Order them separately, ' +
    'or ask the shop on WhatsApp.'
  );
}

/**
 * A piece named the way a shopper would recognise it, colour and all.
 *
 * "Four Ways Saree (S)" is no help when a shop sells that saree in red and blue and the bag holds
 * both: the shopper is told something is short and cannot tell which of the two it is. The colour
 * is the first thing they chose, so it is the first thing this says.
 */
function describePiece(item: Resolved): string {
  const parts = [item.colour, item.size].filter(Boolean);
  return parts.length ? `${item.title} (${parts.join(', ')})` : item.title;
}

function canSupply(item: Resolved, locationId: string): boolean {
  const profile = item.profiles.find(p => p.locationId === locationId);
  // No profile row means nothing has ever blocked it there -- the same reading the catalogue uses.
  if (profile && !profile.isAvailable) return false;
  const stock = item.stocks.find(s => s.locationId === locationId);
  return (stock ? stock.quantity - stock.reservedQty : 0) >= item.quantity;
}

/** What delivery costs on a bill of this size, in whole paise. */
function deliveryMinor(shop: { deliveryFee: any; freeDeliveryAbove: any }, goodsMinor: number): number {
  const fee = toMinor(shop.deliveryFee ?? 0);
  if (fee <= 0) return 0;
  const free = shop.freeDeliveryAbove === null || shop.freeDeliveryAbove === undefined
    ? null : toMinor(shop.freeDeliveryAbove);
  if (free !== null && goodsMinor >= free) return 0;
  return fee;
}

/**
 * The bag, priced.
 *
 * Priced but NOT kept, because this runs again on every "+" and every piece taken out, from the
 * open internet. The price that an order is written against is made once, at the moment of
 * ordering, by `place` below.
 */
/**
 * Codes the shopper typed, tidied.
 *
 * The pricing engine has always taken these -- a shop that prints "DIWALI20" on a card was
 * authoring a code its own online shop had no way to accept. At most a handful: a checkout is not
 * a place to try three hundred codes.
 */
function codes(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return [...new Set(list
    .filter((c): c is string => typeof c === 'string')
    .map(c => c.trim().toUpperCase())
    .filter(c => c && c.length <= 64))].slice(0, 5);
}

export async function priceBag(clientId: string, rawLines: unknown, rawCodes?: unknown) {
  const shop = await orderingFor(clientId);
  if (!shop) throw new OnlineShopRuleError('This shop is not taking orders.');
  /*
   * The same gate the order itself passes through.
   *
   * Without this a shop that has not switched ordering on would still price a bag perfectly well,
   * so its page would show a working bag, a working total and a Place order button -- and only the
   * last tap would refuse. A shop that does not take orders should not have a bag that works.
   */
  if (!shop.open) {
    throw new OnlineShopRuleError('This shop is not taking orders online just now. Ask them on WhatsApp.');
  }

  const lines = tidy(rawLines);
  const resolved = await resolve(clientId, lines);
  /*
   * The bag corrects itself (26 Nov 2026): a line asking for more than one store can sell is brought down to what
   * there is, and a piece with none left is taken out, each said once, so the shopper is never refused at the end
   * for something the bag could have told them. Placing the order stays strict (prepareCheckout).
   */
  const adjusted: { variantCode: string; title: string; from: number; to: number }[] = [];
  const items: Resolved[] = [];
  for (const i of resolved) {
    const max = maxAtOneStore(i, shop.locationIds);
    // Named with its colour and size: two sizes of one saree must not read as the same line.
    const which = [i.colour, i.soldBy === 'METRE' ? null : i.size].filter(Boolean).join(' · ');
    if (i.quantity > max) adjusted.push({ variantCode: i.variantCode, title: which ? `${i.title} (${which})` : i.title, from: i.quantity, to: max });
    if (max > 0) items.push({ ...i, quantity: Math.min(i.quantity, max) });
  }
  if (items.length === 0) return { ...emptyView(shop), adjusted };
  const locationId = chooseStore(shop.locationIds, items);

  const couponCodes = codes(rawCodes);
  const quote = await pricingQuoteService.quote(clientId, {
    locationId,
    channel: 'ONLINE',
    lines: items.map(i => ({ variantId: i.variantId, quantity: i.quantity })),
    couponCodes
  }, { persist: false });

  const shown = view(shop, items, quote, locationId);
  // Each line says the most it can have, so "+" stops there.
  return { ...shown, lines: shown.lines.map((l: any) => ({ ...l, max: maxAtOneStore(items.find(i => i.variantCode === l.variantCode)!, shop.locationIds) })), adjusted };
}

/** The most of one piece a single one of the shop's stores can sell (the order goes from one store). */
function maxAtOneStore(item: Resolved, locationIds: string[]): number {
  let best = 0;
  for (const id of locationIds) {
    const profile = item.profiles.find(p => p.locationId === id);
    if (profile && !profile.isAvailable) continue;
    const st = item.stocks.find(s => s.locationId === id);
    best = Math.max(best, st ? st.quantity - st.reservedQty : 0);
  }
  return Math.max(0, best);
}

/** A bag with nothing left in it to buy (every piece sold out meanwhile). */
function emptyView(shop: NonNullable<Awaited<ReturnType<typeof orderingFor>>>) {
  return { locationId: null, lines: [], goods: 0, saved: 0, delivery: 0, total: 0, currency: 'INR', offers: [], nearly: [], ...(shop as any).freeDeliveryAbove !== undefined ? { freeDeliveryAbove: Number((shop as any).freeDeliveryAbove ?? 0) || null } : {} };
}

/** One shape for the bag, whether it was priced for looking at or for ordering. */
function view(
  shop: NonNullable<Awaited<ReturnType<typeof orderingFor>>>,
  items: Resolved[],
  quote: any,
  locationId: string
) {
  const byVariant = new Map<string, any>((quote.lines ?? []).map((l: any) => [l.variantId, l]));
  // The quote answers in whole rupees and paise. Delivery is worked out in paise and brought back,
  // so "79 + 2,440.50" is added exactly rather than to within a rounding error.
  const goodsMinor = toMinor(quote.total ?? 0);
  const delivery = deliveryMinor(shop, goodsMinor);

  return {
    locationId,
    lines: items.map(i => {
      const priced = byVariant.get(i.variantId);
      return {
        variantCode: i.variantCode, productCode: i.productCode, title: i.title,
        size: i.size, colour: i.colour, colourHex: i.colourHex, imageUrl: i.imageUrl,
        quantity: i.quantity,
        // How it is sold (17 Nov): checkout showed 2.50 m of cloth as "250x" because this line did not say.
        soldBy: i.soldBy,
        /** What one costs before anything comes off, and what the line comes to after. */
        unitPrice: Number(priced?.listUnitPrice ?? 0),
        lineTotal: Number(priced?.lineTotal ?? 0),
        saved: Number(priced?.discount ?? 0)
      };
    }),
    /** Named the way a customer reads a bill, not the way a database stores one. */
    goods: Number(quote.subtotal ?? 0),
    saved: Number(quote.discountTotal ?? 0),
    delivery: Number(fromMinor(delivery)),
    total: Number(fromMinor(goodsMinor + delivery)),
    currency: quote.currency ?? 'INR',
    /** Why a discount came off, in the shop's own words, so the page can show it. */
    offers: (quote.discounts ?? []).map((d: any) => ({ name: d.title ?? 'Offer', saved: Number(d.amount ?? 0) })),
    /*
     * Offers this basket ALMOST won, and only the ones a customer can do something about.
     *
     * The engine has worked this out all along -- "Spend 3,600 more to get this" -- and the shop
     * threw it away, so a shopper 300 rupees short of a 15% discount was told nothing and left
     * without it. That is a sale lost on both sides for want of one sentence.
     *
     * Filtered to shortfalls. The engine also reports near misses of the "another offer already
     * took more off and the two do not combine" kind, which is true, internal, and nothing the
     * customer can act on -- printing it would only read as the shop explaining itself.
     */
    almost: (quote.nearMisses ?? [])
      .filter((n: any) => n.needMoreMinor != null || n.needMoreItems != null)
      .map((n: any) => ({
        name: n.title ?? 'Offer',
        /** In the shop's currency, not paise: the page writes it the way a price is written. */
        needMore: n.needMoreMinor != null ? Number(fromMinor(n.needMoreMinor)) : null,
        needMoreItems: n.needMoreItems ?? null
      })),
    /*
     * A code that did not work, said as what it is. "There is no offer with that code" to somebody
     * holding a card the shop printed starts an argument at the counter; the engine already tells
     * the difference between a code that is unknown, one already spent and one that is real but
     * does not apply here, and all three are worth passing on.
     */
    codesRefused: (quote.rejected ?? []).map((r: any) => ({ code: r.code, why: r.reason })),
    codesAccepted: (quote.discounts ?? []).filter((d: any) => d.code).map((d: any) => String(d.code)),
    minOrderValue: shop.minOrderValue === null ? null : Number(shop.minOrderValue),
    freeDeliveryAbove: shop.freeDeliveryAbove === null ? null : Number(shop.freeDeliveryAbove),
    /** Empty means everywhere. A shop that lists some is refusing the rest, and says so early. */
    deliversEverywhere: shop.deliverPincodes.length === 0,
    payWays: shop.payWays,
    /** How "Pay by UPI" works here: the shop's own QR page (DIRECT) or the payment window limited to UPI (RAZORPAY). */
    upiWay: shop.payWays.includes('UPI') ? (shop.upiWay === 'RAZORPAY' ? 'RAZORPAY' : 'DIRECT') : null
  };
}

export type PlaceInput = {
  placementKey?: unknown;
  lines?: unknown;
  couponCodes?: unknown;
  name?: unknown;
  phone?: unknown;
  email?: unknown;
  address?: unknown;
  pincode?: unknown;
  payWay?: unknown;
  /** The browser's own pass (a sign-in, or a code check's): proof for THIS number only, if it is its. */
  token?: unknown;
  /** The reel link (or CRM picks link) the shopper came from, if any: credit only, never a price. */
  fromLook?: unknown;
  /** The partner app the order is placed in (Shop API v1). Set by the route from the checked app key, NEVER from the body. */
  fromApp?: unknown;
};

/** A PIN code as India writes them: six digits, and never starting at zero. */
const PINCODE = /^[1-9][0-9]{5}$/;

/**
 * How long an unproved order may hold the shop's stock.
 *
 * A day: long enough that a real customer whose WhatsApp was off still gets their order, short
 * enough that a prankster cannot keep a shop's window empty over a weekend. A PROVED order has no
 * expiry at all -- that is a real person, and only the shop decides when to let it go.
 */
const UNPROVED_HOLD_MS = 24 * 60 * 60 * 1000;

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digitsOnly = (v: unknown) => String(v ?? '').replace(/\D/g, '');

/**
 * What a checkout said, checked and priced -- and everything an order is later written from.
 *
 * Shared by paying on delivery and paying online, so both are held to exactly the same rules and
 * produce exactly the same order. Paying online keeps this (as `OrderInput`, below) on the payment
 * and writes the order only when the money is confirmed; paying on delivery writes it at once.
 */
export type OrderInput = {
  placementKey: string;
  payWay: 'ON_DELIVERY' | 'ONLINE' | 'UPI';
  name: string;
  /** Normalised, as the shop dials it. */
  phone: string;
  email: string | null;
  /** As typed, and with the PIN code added when the customer had not written it there. */
  address: string;
  fullAddress: string;
  pincode: string;
  /** Proved by a code the shop sent -- read from the shop's own record, never from the browser. */
  proved: boolean;
  locationId: string;
  couponCodes: string[];
  quoteId: string;
  quoteReq: { locationId: string; channel: string; lines: { variantId: string; quantity: number }[]; couponCodes: string[] };
  /** Delivery in rupees, as the order stores it. */
  delivery: number;
  /** The pieces, with enough of each to name it in a sentence ("Kanchi Silk (Red, Free size)"). */
  items: { variantId: string; variantCode: string; quantity: number; title: string; colour: string | null; size: string | null }[];
  /** The shop's own reel link code the shopper came from (checked), or null. Absent on payments started before 20 Nov. */
  fromLook?: string | null;
  /** The partner app it was placed in (Shop API v1), or null for our own shop. Absent on payments started before 20 Nov. */
  fromApp?: string | null;
};

export type PreparedCheckout = OrderInput & {
  shop: NonNullable<Awaited<ReturnType<typeof orderingFor>>>;
  /** The bag as the page shows it, total and all. */
  bag: ReturnType<typeof view>;
};

/** The first thing every order passes: is this shop taking orders, and is this a real checkout. */
export async function checkoutGate(clientId: string, input: PlaceInput) {
  const shop = await orderingFor(clientId);
  if (!shop) throw new OnlineShopRuleError('This shop is not taking orders.');
  if (!shop.isLive) throw new OnlineShopRuleError('This shop is closed just now.');
  if (!shop.open) throw new OnlineShopRuleError('This shop is not taking orders online just now. Ask them on WhatsApp.');

  const placementKey = text(input.placementKey, 64);
  if (placementKey.length < 16) throw new OnlineShopRuleError('That order could not be sent. Refresh the page and try again.');
  return { shop, placementKey };
}

/**
 * Check every answer on the checkout and price the bag, keeping the price.
 *
 * Nothing is written except the priced quote. Every refusal is a sentence the shopper can act on.
 */
export async function prepareCheckout(
  clientId: string,
  shop: NonNullable<Awaited<ReturnType<typeof orderingFor>>>,
  placementKey: string,
  input: PlaceInput
): Promise<PreparedCheckout> {
  const payWay = String(input.payWay ?? '').toUpperCase();
  if (!shop.payWays.includes(payWay as any)) {
    throw new OnlineShopRuleError('Choose how you would like to pay.');
  }

  const name = text(input.name, 80);
  if (name.length < 2) throw new OnlineShopRuleError('Tell the shop your name.');

  const phoneRaw = text(input.phone, 20);
  const phone = normalisePhone(phoneRaw);
  if (!phone.ok) throw new OnlineShopRuleError('That phone number does not look right. The shop needs it to reach you.');

  const address = text(input.address, 500);
  if (address.length < 10) {
    throw new OnlineShopRuleError('Write out the full address, with the house, the street and the area.');
  }

  /*
   * The PIN code, asked for on its own rather than hoped for inside the address.
   *
   * It is the one part of an address a shop can actually check, and the only way to say "we do not
   * deliver there" before a customer has finished typing. Buried in a paragraph it can be checked
   * by nobody.
   */
  const pincode = digitsOnly(input.pincode);
  if (!PINCODE.test(pincode)) throw new OnlineShopRuleError('That PIN code does not look right. It is six digits.');
  if (shop.deliverPincodes.length && !shop.deliverPincodes.includes(pincode)) {
    throw new OnlineShopRuleError(
      `This shop does not deliver to ${pincode} just now. Ask them on WhatsApp -- they may still be able to help.`
    );
  }

  const email = text(input.email, 120) || null;

  const lines = tidy(input.lines);
  const items = await resolve(clientId, lines);
  const locationId = chooseStore(shop.locationIds, items);
  const couponCodes = codes(input.couponCodes);

  /*
   * The price the order is written against, made now and kept.
   *
   * `consume` inside the order's transaction is what makes it good exactly once: the same price
   * cannot be replayed onto a second order, and a basket edited between pricing and ordering is
   * refused rather than charged at the old figure.
   */
  const quoteReq = {
    locationId, channel: 'ONLINE',
    lines: items.map(i => ({ variantId: i.variantId, quantity: i.quantity })),
    couponCodes
  };
  const quote = await pricingQuoteService.quote(clientId, quoteReq);
  if (!quote.quoteId) throw new Error('The price for this order could not be kept.');
  const bag = view(shop, items, quote, locationId);

  // Against the goods, not the goods plus delivery: a shop's minimum is about what is being
  // bought, and counting the delivery charge towards it would let a ₹450 bag through on carriage.
  if (shop.minOrderValue !== null && toMinor(bag.goods) - toMinor(bag.saved) < toMinor(shop.minOrderValue)) {
    throw new OnlineShopRuleError(
      `This shop sends orders of ${bag.currency === 'INR' ? '₹' : ''}${Number(shop.minOrderValue)} and above. Add a little more to your bag.`
    );
  }

  /*
   * Whether this number was PROVED, read from what this shop actually sent and what was actually
   * typed back -- never from a flag the browser sends. A page claiming "verified: true" would
   * otherwise undo the whole point of asking.
   */
  /*
   * Proved by THIS browser: it holds a pass for this very number -- from typing the code back here, or
   * a sign-in. Not "somebody proved this number lately" (isVerified): with accounts, that let an order
   * typed by anybody within the hour count as the number's own, and show in its owner's order list.
   * A pass for another number proves nothing about this one.
   */
  const proved = (await whoIs(clientId, input.token)) === phone.value;
  /*
   * The PIN code goes on the address only when the customer has not already written it there.
   * Asking for it separately is right -- it is the one part of an address a shop can check -- but
   * appending it blindly printed "Telangana - 500029" and then "500029" again on the packing slip.
   */
  const fullAddress = address.includes(pincode) ? address : `${address}\n${pincode}`;
  const fromLook = await lookOf(clientId, input.fromLook);

  return {
    shop, bag,
    placementKey, payWay: payWay as OrderInput['payWay'],
    name, phone: phone.value, email, address, fullAddress, pincode, proved,
    locationId, couponCodes, quoteId: quote.quoteId, quoteReq,
    delivery: bag.delivery,
    items: items.map(i => ({ variantId: i.variantId, variantCode: i.variantCode, quantity: i.quantity, title: i.title, colour: i.colour, size: i.size })),
    fromLook,
    fromApp: typeof input.fromApp === 'string' && input.fromApp.trim() ? input.fromApp.trim().slice(0, 80) : null
  };
}

/** A reel link code is kept on the order only when it is this shop's own; anything else is quietly dropped (never an error). */
async function lookOf(clientId: string, raw: unknown): Promise<string | null> {
  const code = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[A-Za-z0-9]{4,32}$/.test(code)) return null;
  const r = await prisma.reelLink.findFirst({ where: { clientId, code }, select: { code: true } });
  return r?.code ?? null;
}

/** Only what writing the order needs, for keeping on a payment until the money is confirmed. */
export const orderInputOf = (p: PreparedCheckout): OrderInput => {
  const { shop: _shop, bag: _bag, ...rest } = p;
  return rest;
};

/**
 * Write the order: the customer, the order with its stock held, and the online-shop record.
 *
 * Inside the caller's transaction, so the order and whatever else must happen with it -- recording
 * an online payment, letting go of the payment's stock hold -- are all of them or none.
 *
 * The goods are HELD, not sent: status CONFIRMED reserves the stock and the shop dispatches it from
 * the Orders screen when the box actually goes. An online order that marked itself dispatched would
 * take the stock off the shelf before anyone had packed it.
 */
export async function writeOrderInTx(
  tx: any,
  clientId: string,
  p: OrderInput,
  extra: { token: string; paid: boolean; holdExpiresAt: Date | null; gatewayOrderId?: string | null; gatewayPaymentId?: string | null }
): Promise<{ salesOrderId: string; customerId: string }> {
  let customerId: string;
  let phoneOnOrder = p.phone;

  if (p.proved) {
    /*
     * The number was proved, so this IS that customer: the same row the till knows, with their
     * history and their points. This is the whole reason for asking for a code -- without proof
     * the rule below has to make a new customer for every online order, and a regular buying
     * online would be a stranger to their own shop.
     */
    const mine = await tx.customer.findFirst({
      where: { clientId, phone: p.phone, deletedAt: null }, select: { id: true }
    });
    if (mine) {
      customerId = mine.id;
      /*
       * `shippingAddress` is ONE field, and this wrote over it on every order -- so a regular
       * sending one saree to her sister replaced her own address with her sister's, and the
       * next thing the till prefilled was wrong. It is now the address of the last order only
       * where the customer has no book of their own yet; once they have saved addresses, that
       * book is the record and this single field stops being rewritten behind them.
       */
      const hasBook = await tx.customerAddress.count({
        where: { clientId, customerId: mine.id, deletedAt: null }
      });
      if (hasBook === 0) {
        await tx.customer.update({ where: { id: mine.id }, data: { shippingAddress: p.fullAddress } });
      }
    } else {
      customerId = (await tx.customer.create({
        data: {
          clientId,
          customerCode: await generateSequentialCode(clientId, 'CUS', 'CUSTOMER', tx as any),
          name: p.name, email: p.email, phone: p.phone, shippingAddress: p.fullAddress,
          // The shop has their name, number and address: a person it can find again.
          customerType: 'REGISTERED', status: 'ACTIVE'
        },
        select: { id: true }
      })).id;
    }
  } else {
    /*
     * Unproved, so the shop's own rule for somebody arriving from outside: the number is kept on
     * the customer only when it belongs to nobody else. A number typed at a checkout is not proof
     * of who they are, and matching on it would put a stranger's order on a regular's page.
     */
    const resolvedPhone = await phoneForOutsideCustomer(tx as any, clientId, p.phone);
    phoneOnOrder = resolvedPhone.onOrder ?? p.phone;
    customerId = (await tx.customer.create({
      data: {
        clientId,
        customerCode: await generateSequentialCode(clientId, 'CUS', 'CUSTOMER', tx as any),
        name: p.name, email: p.email, phone: resolvedPhone.onCustomer, shippingAddress: p.fullAddress,
        customerType: 'REGISTERED', status: 'ACTIVE'
      },
      select: { id: true }
    })).id;
  }

  const order: any = await salesOrderService.writeFullOrderInTransaction(
    tx, clientId, p.locationId,
    {
      customer: { id: customerId, name: p.name, phone: phoneOnOrder, shippingAddress: p.fullAddress },
      externalOrderId: p.placementKey,
      sourceSystem: SHOP_SOURCE,
      status: 'CONFIRMED',
      quoteId: p.quoteId,
      quoteHash: fingerprint(p.quoteReq as any),
      /*
       * The codes the price was worked out with. Without them the order's own fingerprint of the
       * basket left the codes out, never matched the quote's, and every order with a code was
       * refused as "the basket has changed since that price was quoted".
       */
      couponCodes: p.couponCodes,
      shippingAmount: p.delivery,
      items: p.items.map(i => ({ variantId: i.variantId, quantity: i.quantity }))
    },
    'ONLINE',
    null,
    // No person rang this up, so no till limit applies and no price may be overridden: everything
    // came from the shop's own prices and its own offers.
    { userId: null, manualLimitPercent: null, mayOverridePrices: false, lean: true }
  );

  // Bought through a reel link or a CRM picks link: remembered on the sale, so CRM can credit whoever sent it.
  if (p.fromLook || p.fromApp) await tx.salesOrder.update({ where: { id: order.id }, data: { ...(p.fromLook ? { reelLinkCode: p.fromLook } : {}), ...(p.fromApp ? { originApp: p.fromApp } : {}) } });

  await tx.onlineShopOrder.create({
    data: {
      clientId,
      salesOrderId: order.id,
      placementKey: p.placementKey,
      token: extra.token,
      customerPhone: p.phone,
      phoneVerified: p.proved,
      holdExpiresAt: extra.holdExpiresAt,
      payWay: p.payWay as any,
      paid: extra.paid,
      gatewayOrderId: extra.gatewayOrderId ?? null,
      gatewayPaymentId: extra.gatewayPaymentId ?? null
    }
  });

  return { salesOrderId: order.id as string, customerId };
}

/**
 * SOMEBODY ELSE TOOK IT WHILE THIS ONE WAS BEING WRITTEN, said to the shopper.
 *
 * The bag was priced against stock read before the transaction; the hold is taken inside it, under
 * a row lock. Between the two, the last piece can go -- which is not a fault, it is a shop with one
 * of something and two people who want it. `reserveStock` says so in the shop's own words
 * ("Insufficient stock: only 0 of ... free at ..."), which is written for a cashier standing at a
 * till, not for a stranger on a phone who has just typed out their address. Null when `e` is not
 * that.
 */
export function goneMessage(e: any, items: OrderInput['items']): string | null {
  const outOfStock = e?.details?.code === 'OUT_OF_STOCK'
    || (e?.statusCode === 409 && /insufficient stock/i.test(String(e?.message ?? '')));
  if (!outOfStock) return null;
  const gone = items.find(i => i.variantId === e?.details?.variantId);
  return gone
    ? `${describePiece(gone as any)} has just been bought by someone else. Take it out of your bag, or ask for fewer.`
    : 'Something in your bag has just been bought by someone else. Refresh the page and try again.';
}

/**
 * The Boutique app is told of an order placed in it, through the module outbox (module "boutique", sent signed to
 * BOUTIQUE_EVENTS_URL, retried until it lands, in order per shop). Its boutique account is named, so one CRM-B service
 * can serve every boutique. Never throws: the order is placed whatever happens here.
 */
async function tellTheApp(clientId: string, salesOrderId: string, token: string, app: string) {
  try {
    const [link, order] = await Promise.all([
      prisma.boutiqueLink.findUnique({ where: { clientId }, select: { tenant: true, unlinkedAt: true } }),
      prisma.salesOrder.findUnique({ where: { id: salesOrderId }, select: { orderNumber: true, total: true, status: true, createdAt: true } })
    ]);
    if (!link || link.unlinkedAt || !order) return;
    await prisma.moduleEvent.create({ data: {
      clientId, module: 'boutique', kind: 'order.placed', sourceTable: 'sales_orders', rowId: salesOrderId,
      payload: { tenant: link.tenant, app, orderNumber: order.orderNumber, orderToken: token, total: Number(order.total), status: order.status, placedAt: order.createdAt.toISOString() }
    } });
  } catch (e: any) { console.error('[shop v1] could not tell the app of', salesOrderId, e?.message); }
}

/** Tell everybody once the order is really there -- never from inside a transaction that could still fail. */
export function announcePlaced(clientId: string, token: string, salesOrderId: string, customerId: string | null, p: OrderInput, opts: { quiet?: boolean } = {}) {
  afterCommit(() => {
    // Three separate promises on purpose: WhatsApp being refused to somebody who said STOP must
    // not stop their email, and neither must stop the shop being told.
    // Placed in a partner app (Shop API v1): the app tells its shopper in its own name, so we send them nothing,
    // and the app is told the order is there (the boutique module's signed feed).
    if (p.fromApp) void tellTheApp(clientId, salesOrderId, token, p.fromApp);
    else if (!opts.quiet) {
      void sendOrderPlacedNotice(clientId, token);
      void emailOrderPlaced(clientId, token);
    }
    if (!opts.quiet) void tellTheShop(clientId, salesOrderId);
    // What was in this number's saved bag became this order: no "you left this in your bag" after it (CRM reads it).
    void bagOrdered(clientId, p.phone, salesOrderId);
    /*
     * The address book fills itself, for a proved customer only.
     *
     * This is what makes it worth having: order twice and you never type your address again, and
     * nobody had to notice a "save this address" tick box. Unproved, there is no one to save it
     * against -- an unproved order makes its own customer row precisely because the number is not
     * proof of who they are, and building a book on that would put one person's address in
     * another person's account.
     */
    if (p.proved && customerId) {
      void rememberAddress(clientId, customerId, {
        name: p.name, phone: p.phone, line: p.address, pincode: p.pincode
      });
    }
  });
}

/**
 * Place an order to be paid on delivery.
 *
 * ONE TRANSACTION, the same shape the counter sale uses: the customer, the price, and the order
 * with its stock held are all of them or none. A dropped connection halfway through must not leave
 * a shop holding stock for an order nobody has.
 *
 * Paying online does NOT come here: it goes through payments/online-payment.service, which holds
 * the stock while the customer pays and writes the order -- with writeOrderInTx, like this -- only
 * once the money is confirmed.
 */
export async function place(clientId: string, input: PlaceInput) {
  const { shop, placementKey } = await checkoutGate(clientId, input);

  // Already placed: the answer to "place this order" when it is already placed is the order.
  const already = await prisma.onlineShopOrder.findUnique({
    where: { clientId_placementKey: { clientId, placementKey } }
  });
  if (already) return summary(clientId, already.token);

  const askedWay = String(input.payWay ?? '').toUpperCase();
  if (askedWay === 'ONLINE' || (askedWay === 'UPI' && shop.upiWay === 'RAZORPAY')) {
    throw new OnlineShopRuleError('Paying online opens the payment page first. Refresh the page and press Pay again.');
  }

  const p = await prepareCheckout(clientId, shop, placementKey, input);
  // Paid by UPI straight to the shop: an order paid now (not on delivery), confirmed by the owner (upi.ts).
  const upi = p.payWay === 'UPI' && shop.upiId ? { upiId: shop.upiId, upiName: shop.upiName } : null;
  if (p.payWay === 'UPI') (p as any).payWay = 'ONLINE';
  const token = crypto.randomBytes(24).toString('base64url');

  let written: { salesOrderId: string; customerId: string };
  try {
    written = await prisma.$transaction(
      async (tx) => {
        const w = await writeOrderInTx(tx, clientId, p, {
          token,
          paid: false,
          // An unproved order lets go of the shop's stock after a day; a proved one never does.
          holdExpiresAt: p.proved ? null : new Date(Date.now() + UNPROVED_HOLD_MS)
        });
        if (upi) await claimInTx(tx, clientId, w.salesOrderId, token, toMinor(p.bag.total), upi);
        return w;
      },
      { timeout: 30000, maxWait: 15000 }
    );
  } catch (e: any) {
    /*
     * TWO THINGS THAT HAPPEN TO REAL SHOPPERS AND ARE NOT CRASHES.
     *
     * (a) THE SAME ORDER, TWICE, AT THE SAME MOMENT -- a double tap, or a slow line and an
     * impatient thumb. The check at the top catches a second press that arrives after the first
     * finished; two presses IN FLIGHT together both pass it, and the loser dies on the unique key.
     * The order is on the shop's screen either way, so the answer is the order.
     *
     * Read by the key rather than by the error code on purpose -- whatever went wrong locally, a
     * row under this key means the order is written, and that is what the customer needs to see.
     */
    const placed = await prisma.onlineShopOrder.findUnique({
      where: { clientId_placementKey: { clientId, placementKey } },
      select: { token: true }
    }).catch(() => null);
    if (placed) return summary(clientId, placed.token);

    // (b) somebody else took the last piece while this one was being written.
    const gone = goneMessage(e, p.items);
    if (gone) throw new OnlineShopRuleError(gone);

    throw e;
  }

  // A UPI order is announced when the shopper gives the payment reference (upi.iHavePaid), not before.
  announcePlaced(clientId, token, written.salesOrderId, written.customerId, p, { quiet: !!upi });
  return { ...(await summary(clientId, token)), ...(upi ? { upi: true } : {}) };
}

/**
 * The customer calling their own order off.
 *
 * Only while it is still sitting at the shop. Once any of it has been sent, cancelling is a return
 * and a return is a conversation -- so this says so and points at the shop rather than pretending.
 * The cancelling itself is `salesOrderService.cancelOrder`, the same one the shop's own screen
 * uses, which is what puts the stock back on the shelf.
 */
export async function cancel(clientId: string, token: unknown) {
  const key = typeof token === 'string' ? token.trim() : '';
  const row = key ? await prisma.onlineShopOrder.findUnique({
    where: { token: key },
    select: { clientId: true, salesOrderId: true, salesOrder: { select: { status: true } } }
  }) : null;
  if (!row || row.clientId !== clientId) throw new OnlineShopRuleError('That order could not be found.');

  const status = (row as any).salesOrder.status as string;
  if (status === 'CANCELLED') return summary(clientId, key);
  if (status !== 'CONFIRMED' && status !== 'DRAFT') {
    throw new OnlineShopRuleError('This order has already been sent, so it cannot be cancelled here. Message the shop and they will help.');
  }

  await salesOrderService.cancelOrder(clientId, row.salesOrderId);
  await prisma.upiClaim.updateMany({ where: { salesOrderId: row.salesOrderId, status: { in: ['AWAITING', 'TO_CHECK', 'NOT_RECEIVED'] } }, data: { status: 'CANCELLED' } });
  void (await import('./upi')).refreshShopAlert(clientId);
  // The shop may be half way through wrapping it, and its Alert Centre is still asking somebody
  // to. Not awaited: the customer's own page must not wait on a message to somebody else.
  void orderCancelled(clientId, row.salesOrderId, 'CUSTOMER');
  return summary(clientId, key);
}

/**
 * Orders whose hold has run out, let go.
 *
 * Unproved orders only, and only while nothing has been sent. Run from housekeeping; see the note
 * on `holdExpiresAt` for why a shop open to the internet needs this at all.
 */
export async function releaseExpiredHolds(now = new Date()) {
  const due = await prisma.onlineShopOrder.findMany({
    where: { holdExpiresAt: { not: null, lte: now }, salesOrder: { status: 'CONFIRMED' } },
    select: { clientId: true, salesOrderId: true },
    take: 200
  });

  let released = 0;
  for (const row of due) {
    try {
      await salesOrderService.cancelOrder(row.clientId, row.salesOrderId);
      // Cleared so a cancel that half-worked is not tried for ever.
      await prisma.onlineShopOrder.update({ where: { salesOrderId: row.salesOrderId }, data: { holdExpiresAt: null } });
      /*
       * The customer placed this in good faith and is about to find their order gone. Awaited,
       * unlike the other two callers: this runs in a background job with nobody waiting, and an
       * unawaited promise here would be left dangling when the loop and the process move on.
       */
      await orderCancelled(row.clientId, row.salesOrderId, 'HOLD_EXPIRED');
      released++;
    } catch (e) {
      console.warn('[online-shop] could not let go of a stale hold:', (e as Error)?.message);
    }
  }
  return released;
}

/** What the customer's page reads of an order (summary, and trackView for an order made in the app). */
const ORDER_FOR_CUSTOMER = {
  orderNumber: true, status: true, createdAt: true,
  customerName: true, customerPhone: true, shippingAddress: true,
  subtotal: true, discountAmount: true, shippingAmount: true, total: true,
  // What has been paid, so a cash-on-delivery order the courier collected says so.
  roundOff: true, writtenOff: true, payments: { select: { kind: true, amount: true } },
  // The parcels and their tracking numbers, for the customer (services/shipping, ./tracking).
  dispatches: { orderBy: { createdAt: 'asc' }, select: PARCEL_SELECT },
  items: {
    select: {
      // listUnitPrice is what one costs before anything came off; totalPrice is what the
      // line actually came to. Both, so a customer can see the saving on their own order.
      quantity: true, listUnitPrice: true, totalPrice: true,
      variant: {
        select: {
          id: true, variantCode: true, size: true, colorName: true, hexCode: true,
          product: {
            select: {
              title: true, productCode: true, soldBy: true,
              // Photographs belong to a colour, so this cannot be a `take: 1` on the
              // product: it took whichever image sorted first and showed it against
              // every line, so an order for one Royal Blue and two Crimson put the
              // Crimson photograph next to the Royal Blue one. The picking is done
              // per line below, where the variant is known; the cap is generous
              // enough for a product's whole set and still bounded.
              images: {
                where: { imageType: { in: ['COVER', 'GALLERY'] } },
                select: { url: true, variantId: true, isPrimary: true },
                orderBy: [{ isPrimary: 'desc' }, { orderIndex: 'asc' }],
                take: 24
              }
            }
          }
        }
      }
    }
  }
} satisfies Prisma.SalesOrderSelect;

/**
 * One order, for the customer holding its link.
 *
 * Found by the token alone and then checked against the shop, so a token from one shop cannot read
 * an order in another. It carries what the customer needs to recognise their own order and nothing
 * about the shop's stock or its costs.
 */
export async function summary(clientId: string, token: unknown) {
  const key = typeof token === 'string' ? token.trim() : '';
  if (!key) throw new OnlineShopRuleError('That order could not be found.');

  const row: any = await prisma.onlineShopOrder.findUnique({
    where: { token: key },
    include: {
      salesOrder: {
        select: ORDER_FOR_CUSTOMER
      }
    }
  });
  if (!row || row.clientId !== clientId) throw new OnlineShopRuleError('That order could not be found.');

  return viewForCustomer(clientId, row.salesOrderId, row.salesOrder, { token: row.token, payWay: row.payWay, paid: row.paid, cancellable: true });
}

/**
 * An order made in the app, for the customer holding our tracking link (/t/<token> on the shop address, 18 Dec 2026,
 * services/shipping/track-link). The same page as an online order's, with the shop's name and colour beside it, and
 * nothing the customer could change: no cancelling, no paying. Read whether or not the shop sells online.
 */
export async function trackView(token: unknown) {
  const key = typeof token === 'string' ? token.trim() : '';
  if (!key || key.length > 64) throw new OnlineShopRuleError('That order could not be found.');
  const link = await prisma.orderTrackLink.findUnique({ where: { token: key }, select: { clientId: true, salesOrderId: true, token: true } });
  const o: any = link && await prisma.salesOrder.findFirst({ where: { id: link.salesOrderId, clientId: link.clientId, deletedAt: null }, select: ORDER_FOR_CUSTOMER });
  if (!link || !o) throw new OnlineShopRuleError('That order could not be found.');
  const due = paymentSummary(toMinor(o.total) + toMinor(o.roundOff ?? 0), o.payments ?? [], toMinor(o.writtenOff ?? 0)).due;
  const [order, settings, shop] = await Promise.all([
    viewForCustomer(link.clientId, link.salesOrderId, o, { token: link.token, payWay: null, paid: due <= 0, cancellable: false }),
    prisma.clientSettings.findUnique({ where: { clientId: link.clientId }, select: { businessName: true, logoUrl: true, businessPhone: true } }),
    prisma.onlineShop.findUnique({ where: { clientId: link.clientId }, select: { slug: true, displayName: true, logoUrl: true, accent: true, isLive: true, grievancePhone: true } }).catch(() => null)
  ]);
  return {
    order,
    shop: {
      name: shop?.displayName?.trim() || settings?.businessName?.trim() || 'The shop',
      logoUrl: shop?.logoUrl ?? settings?.logoUrl ?? null,
      accent: shop?.accent ?? null,
      // Where "Ask the shop" goes: the shop's own phone, as on the online shop.
      whatsapp: settings?.businessPhone ?? shop?.grievancePhone ?? null,
      // A link back to the shop only when it is open online.
      slug: shop?.slug && shop.isLive ? shop.slug : null
    }
  };
}

/**
 * The page's view of one order: an online order's own (token, how it was to be paid), or one made in the app and sent
 * with our tracking link (18 Dec 2026, services/shipping/track-link) -- there payWay is null and nothing can be cancelled.
 */
async function viewForCustomer(clientId: string, salesOrderId: string, o: any, row: { token: string; payWay: string | null; paid: boolean; cancellable: boolean }) {
  /*
   * Where it has got to (./tracking). For a shop on Logistics the dispatch is made at packing, so
   * each Logistics parcel's own status decides, not the dispatch. Stage, tracking number and the
   * tracking page per parcel -- never the courier's name, ids or dispatch numbers.
   */
  const logistics = await prisma.logisticsParcel.findMany({
    where: { clientId, salesOrderId },
    select: { dispatchId: true, status: true, awb: true, trackingUrl: true, lastStatusAt: true }
  });
  const parcels = customerParcels((o as any).dispatches.map(parcelView), logistics);
  const state = orderStateOf(o.status, parcels);
  // Cash on delivery: paid once the courier collected it (recorded from Logistics), or once delivered.
  const due = paymentSummary(toMinor(o.total) + toMinor((o as any).roundOff ?? 0), (o as any).payments ?? [], toMinor((o as any).writtenOff ?? 0)).due;
  const paidOnDelivery = row.payWay === 'ON_DELIVERY' && !row.paid && (due <= 0 || state === 'DELIVERED');
  const upiClaim = await prisma.upiClaim.findUnique({ where: { salesOrderId }, select: { status: true, utr: true } }).catch(() => null);
  return {
    token: row.token,
    orderNumber: o.orderNumber,
    placedAt: o.createdAt.toISOString(),
    /** What the customer is waiting for, in their words rather than the warehouse's (./tracking). */
    state,
    progress: progressOf(state, parcels),
    payWay: row.payWay,
    paid: row.paid,
    // Paid by UPI straight to the shop: where that payment stands, so the order page says "being checked", not "paid".
    upi: upiClaim ? { state: upiClaim.status, utr: upiClaim.utr } : null,
    paidOnDelivery,
    parcels,
    delivered: state === 'DELIVERED',
    /** Whether the customer can still call it off themselves. */
    mayCancel: row.cancellable && (o.status === 'CONFIRMED' || o.status === 'DRAFT'),
    name: o.customerName,
    phone: o.customerPhone,
    address: o.shippingAddress,
    goods: Number(o.subtotal),
    saved: Number(o.discountAmount),
    delivery: Number(o.shippingAmount),
    total: Number(o.total),
    items: o.items.map((i: any) => ({
      title: i.variant?.product.title ?? 'Item',
      productCode: i.variant?.product.productCode ?? null,
      variantCode: i.variant?.variantCode ?? null,
      size: i.variant?.size ?? null,
      colour: i.variant?.colorName ?? null,
      colourHex: hex(i.variant?.hexCode),
      // This colour's own photograph, falling back to the product's first only when the
      // colour has none of its own -- so a line never shows another colour's picture.
      imageUrl: (() => {
        const all = i.variant?.product.images ?? [];
        const mine = all.filter((im: any) => im.variantId === i.variant?.id);
        return (mine[0] ?? all[0])?.url ?? null;
      })(),
      quantity: i.quantity,
      // How it is sold (PLAN-fabrics.md): METRE lines are centimetres with a per-centimetre unitPrice.
      soldBy: i.variant?.product.soldBy ?? 'PIECE',
      unitPrice: Number(i.listUnitPrice),
      lineTotal: Number(i.totalPrice)
    }))
  };
}

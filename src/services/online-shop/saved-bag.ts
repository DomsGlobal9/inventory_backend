import { prisma } from '../../lib/prisma';
import { notFound } from '../../utils/httpError';
import { OnlineShopRuleError, shopUrl } from './rules';
import { shopBaseUrl } from './shop.service';
import { whoIs } from './otp';
import { priceBag } from './checkout';

/**
 * The bag of a SIGNED-IN shopper, kept on our side too (4 Dec 2026).
 *
 * The bag still lives in the shopper's browser (shop/src/bag.js) -- that is what the page reads. This is a copy, made
 * only for somebody who proved their number, for two reasons: it follows them to another phone when they sign in
 * there, and, ONLY if they ticked "Message me on WhatsApp about my bag", ScaleEzy CRM may send them one reminder
 * when they leave without ordering. CRM sends it, decides when, and keeps STOP; Inventory never messages about a bag.
 *
 * WHO, DECIDED PROPERLY, as with saved addresses: every call is made with the browser's sign-in secret, never with a
 * phone number from the request. A number is something a neighbour knows.
 *
 * Only what a piece IS and how many is kept -- never a price. Prices and stock are read when the bag is shown.
 */

/** A bag, not a warehouse: the shop's own bag page has no larger use for more. */
const MOST_LINES = 50;
/** The words the shopper saw next to the tick, kept with the yes (DPDP: what was agreed to, and when). */
export const REMIND_WORDS = 'Message me on WhatsApp about my bag and orders. From the shop. Reply STOP any time.';

type Line = { variantCode: string; qty: number };

/** The bag as the browser keeps it: [{ variantCode, quantity | qty }]. Anything else is dropped, quietly. */
function tidy(raw: unknown): Line[] {
  const list = Array.isArray(raw) ? raw : [];
  const out = new Map<string, number>();
  for (const l of list) {
    const code = typeof l?.variantCode === 'string' ? l.variantCode.trim() : '';
    const qty = Number(l?.qty ?? l?.quantity);
    if (!code || code.length > 80 || !Number.isInteger(qty) || qty <= 0 || qty > 100_000) continue;
    out.set(code, (out.get(code) ?? 0) + qty);
    if (out.size >= MOST_LINES) break;
  }
  return [...out].map(([variantCode, qty]) => ({ variantCode, qty }));
}

const same = (a: Line[], b: Line[]) =>
  a.length === b.length && a.every((l, i) => l.variantCode === b[i].variantCode && l.qty === b[i].qty);

async function provedPhone(clientId: string, token: unknown) {
  const phone = await whoIs(clientId, token);
  if (!phone) throw new OnlineShopRuleError('Sign in with your number to keep your bag.');
  return phone;
}

const shape = (b: { lines: unknown; remind: boolean } | null) => ({
  lines: b ? (b.lines as Line[]).map(l => ({ variantCode: l.variantCode, quantity: l.qty })) : [],
  remind: b?.remind ?? false
});

/** The saved bag of the signed-in shopper, for the page to merge with what this browser holds. */
export async function mine(clientId: string, token: unknown) {
  const phone = await provedPhone(clientId, token);
  const b = await prisma.shopBag.findUnique({ where: { clientId_phone: { clientId, phone } }, select: { lines: true, remind: true, orderedAt: true } });
  // Ordered since: what was in it became an order, so there is nothing to bring back.
  return shape(b && !b.orderedAt ? b : b ? { lines: [], remind: b.remind } : null);
}

/**
 * Keep the bag as the page now has it, and the tick. The pieces' own "last changed" moves only when the pieces do,
 * so ticking the box never makes a reminder wait longer, and a bag that is only looked at is never "new" again.
 */
export async function save(clientId: string, token: unknown, input: { lines?: unknown; remind?: unknown }) {
  const phone = await provedPhone(clientId, token);
  const lines = tidy(input.lines);
  const now = new Date();
  const was = await prisma.shopBag.findUnique({ where: { clientId_phone: { clientId, phone } } });
  const remind = typeof input.remind === 'boolean' ? input.remind : (was?.remind ?? false);
  const customer = await prisma.customer.findFirst({ where: { clientId, phone, deletedAt: null }, select: { id: true }, orderBy: { createdAt: 'asc' } });
  // After an order the kept bag is empty; the page emptying its own bag then is no change (ordered stays said).
  const changed = !was || !same(was.lines as Line[], lines);
  const tick = remind === (was?.remind ?? false) ? {} : remind
    ? { remindAt: now, remindText: REMIND_WORDS, remindChangedAt: now }
    : { remindAt: null, remindText: null, remindChangedAt: now };
  const data = {
    lines, lineCount: lines.length, remind, customerId: customer?.id ?? null, ...tick,
    // A bag filled again after an order is a new bag: it may be reminded about again.
    ...(changed ? { linesChangedAt: now, orderedAt: null, salesOrderId: null } : {})
  };
  if (!was) {
    if (!lines.length && !remind) return shape(null); // nothing to keep, and no row for somebody who only looked
    await prisma.shopBag.create({ data: { clientId, phone, ...data } });
  } else if (changed || was.remind !== remind || was.customerId !== (customer?.id ?? null)) {
    await prisma.shopBag.update({ where: { id: was.id }, data });
  }
  return shape({ lines, remind });
}

/** The shopper emptied it, or signed out everywhere: gone. */
export async function clear(clientId: string, token: unknown) {
  const phone = await provedPhone(clientId, token);
  await prisma.shopBag.deleteMany({ where: { clientId, phone } });
  return shape(null);
}

/**
 * For ScaleEzy CRM, about to send a bag reminder: the pieces as the shop would price them NOW (its prices, its
 * offers, what is left), and the link to the shop's bag. A piece sold out meanwhile says inStock false; the last one
 * says lastOne. CRM decides whether a reminder still makes sense.
 */
export async function forCrm(clientId: string, bagId: string) {
  const b = await prisma.shopBag.findFirst({ where: { id: bagId, clientId }, select: { phone: true, lines: true, orderedAt: true, remind: true, remindAt: true } });
  if (!b) throw notFound('No such bag in this shop.');
  const shop = await prisma.onlineShop.findUnique({ where: { clientId }, select: { slug: true } });
  const base = shop?.slug ? shopUrl(shopBaseUrl(), shop.slug) : null;
  const wanted = (b.lines as Line[]);
  let priced: any = { lines: [], total: 0, adjusted: [] };
  if (wanted.length) {
    try { priced = await priceBag(clientId, wanted.map(l => ({ variantCode: l.variantCode, quantity: l.qty }))); }
    catch (e) { if (!(e instanceof OnlineShopRuleError)) throw e; priced = { lines: [], total: 0, adjusted: [], closed: e.message }; }
  }
  const byCode = new Map<string, any>((priced.lines ?? []).map((l: any) => [l.variantCode, l]));
  const lines = wanted.map(l => {
    const p = byCode.get(l.variantCode);
    return {
      variantCode: l.variantCode,
      productCode: p?.productCode ?? null,
      title: p?.title ?? null,
      colour: p?.colour ?? null,
      size: p?.size ?? null,
      qty: l.qty,
      unitPrice: p ? p.unitPrice : null,
      image: p?.imageUrl ?? null,
      inStock: !!p,
      // The bag corrects itself to the most one store can sell: "max" is that most, and 1 is the last piece.
      lastOne: !!p && p.max === 1
    };
  });
  return {
    phone: b.phone, remind: b.remind, remindAt: b.remindAt, orderedAt: b.orderedAt,
    lines, total: Number(priced.total ?? 0),
    bagUrl: base ? `${base}/bag` : null,
    ...(priced.closed ? { shopClosed: priced.closed } : {})
  };
}

/** How long an untouched bag is kept: long enough for a festival to come round again, not for ever. */
export const BAG_DAYS = 90;

/**
 * Bags nobody has changed (or ticked) for BAG_DAYS: gone, and CRM hears why (bag.deleted, reason EXPIRED). Housekeeping.
 * The reason rides on a setting local to this transaction, read by the feed trigger (crm_slim_capture).
 */
export async function forgetOldBags(now = new Date()) {
  const before = new Date(now.getTime() - BAG_DAYS * 86_400_000);
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT set_config('scaleezy.bag_gone_reason', 'EXPIRED', true)`;
    return (await tx.shopBag.deleteMany({ where: { updatedAt: { lt: before } } })).count;
  });
}

/** A customer erased or removed in Inventory: their kept bag goes in the same transaction (reason CUSTOMER_ERASED). */
export async function forgetBagOf(tx: any, clientId: string, phone: string) {
  await tx.$executeRaw`SELECT set_config('scaleezy.bag_gone_reason', 'CUSTOMER_ERASED', true)`;
  await tx.shopBag.deleteMany({ where: { clientId, phone } });
  await tx.$executeRaw`SELECT set_config('scaleezy.bag_gone_reason', '', true)`;
}

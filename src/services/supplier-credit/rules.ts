import { Prisma } from '@prisma/client';
import { factorOf, toBase, unitOf } from '../../lib/units';

/**
 * Suppliers on credit -- sale or return (PLAN-supplier-credit.md, 30 Nov 2026).
 *
 * A supplier hands pieces over without being paid. The shop sells what it can, and at the due date pays only for what
 * sold (or was lost or damaged with it) and gives the rest back. The owner's answers to the plan's six questions were
 * "do the recommended things":
 *   1. the shop owes a FIXED agreed price per piece (per metre), whatever it sold it for;
 *   2. after the due date the pieces are kept off sale (held) until the owner extends, gives back or buys out;
 *   3. a supplier's credit pieces are their own item, never mixed with the shop's own stock;
 *   4. part payments are allowed at any time, never more than is owed;
 *   5. lost or damaged pieces are the shop's to pay;
 *   6. on screens: "On credit (sale or return)".
 *
 * Its own service: Inventory's screens (routes/supplier-credit.routes.ts) and the boutique app
 * (/internal/boutique/credit-deliveries) call the same functions.
 */

export type Db = Prisma.TransactionClient;
/** Who is doing it: the shop, and the person (a user id from Inventory, a name from the boutique app). */
/** mayAddProducts: may make new products from "Receive on credit" (product:create). Unset = may not. */
export type Actor = { clientId: string; userId?: string | null; name?: string | null; mayAddProducts?: boolean };

export const problem = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

/** Statuses (text, never an enum). Pieces may be left only while OPEN or DUE. */
export const PIECES_LEFT_STATES = ['OPEN', 'DUE'];
/** Still part of the shop's business with the supplier: pieces left or money owed. */
export const LIVE_STATES = ['OPEN', 'DUE', 'TO_PAY'];

export const STATUS_WORDS: Record<string, string> = {
  OPEN: 'With us', DUE: 'Due: give back or buy out', TO_PAY: 'Nothing left, still to pay', SETTLED: 'Settled', CANCELLED: 'Cancelled'
};

export const BUYING_TERMS = ['PREPAID', 'ON_CREDIT'] as const;
export const TERMS_WORDS: Record<string, string> = { PREPAID: 'Prepaid', ON_CREDIT: 'On credit (sale or return)' };

/** A delivery due within this many days is "due soon" (reminders and lists). */
export const DUE_SOON_DAYS = 15;
const DAY = 86_400_000;

/**
 * GST, CGST Act section 31(7): goods sent on sale or return count as supplied when sold, or six months after they
 * left the supplier, whichever is first. A reminder, never a blocker: GST is optional for most of our shops.
 */
export const GST_MONTHS = 6;
export function addMonths(d: Date, n: number) { const x = new Date(d); x.setMonth(x.getMonth() + n); return x; }

/** Rupees as typed -> whole paise, or null (more than 2 decimals, not a number). */
export function toPaise(v: unknown): number | null {
  const text = String(v ?? '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const p = Math.round(Number(text) * 100);
  return Number.isSafeInteger(p) ? p : null;
}
export const rupees = (paise: number | null | undefined) => paise == null ? null : Math.round(paise) / 100;

/** A quantity as typed (pieces, or metres with up to 2 decimals) -> the item's base unit, or null. */
export const toBaseQty = (v: unknown, soldBy: unknown) => toBase(v, soldBy);
/** Base units -> the number people see (250 cm -> 2.5). */
export const shown = (base: number, soldBy: unknown) => Number(base) / factorOf(soldBy);
export const unitWord = (soldBy: unknown, n = 2) => (n === 1 ? unitOf(soldBy).one : unitOf(soldBy).many);

/** What a quantity (base units) costs at the agreed price per unit, to the paisa. */
export const owedFor = (baseQty: number, pricePaise: number, soldBy: unknown) => Math.round((baseQty * pricePaise) / factorOf(soldBy));

export type LineCounts = { qtyIn: number; qtySold: number; qtyBack: number; qtyBought: number; qtyLost: number };
export const leftOf = (l: LineCounts) => l.qtyIn - l.qtySold - l.qtyBack - l.qtyBought - l.qtyLost;

/**
 * A due date as people give it: "2027-02-28" (that whole day, India time) or a full time. Days from now when only
 * a number of days is known.
 */
export function dueFrom(input: { dueDate?: unknown; creditDays?: unknown }, fallbackDays: number, now = new Date()): Date {
  if (input.dueDate != null && String(input.dueDate).trim() !== '') {
    const t = String(input.dueDate).trim();
    // A plain date is the END of that day in India (UTC+5:30): 23:59:59.999 IST.
    const d = /^\d{4}-\d{2}-\d{2}$/.test(t) ? new Date(`${t}T23:59:59.999+05:30`) : new Date(t);
    if (Number.isNaN(d.getTime())) throw problem('The due date is a date like 2027-02-28.');
    return d;
  }
  const days = input.creditDays != null && String(input.creditDays).trim() !== '' ? Number(input.creditDays) : fallbackDays;
  if (!Number.isInteger(days) || days < 1 || days > 730) throw problem('The credit period is 1 to 730 days.');
  return endOfIndianDay(new Date(now.getTime() + days * DAY));
}
export function endOfIndianDay(d: Date) {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return new Date(`${ist.toISOString().slice(0, 10)}T23:59:59.999+05:30`);
}
export const daysLeft = (dueAt: Date, now = new Date()) => Math.ceil((dueAt.getTime() - now.getTime()) / DAY);
export const dateWords = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
export const masked = (phone: string | null | undefined) => (phone ? `••••${phone.replace(/\D/g, '').slice(-4)}` : null);

/** A supplier's buying terms as sent (PREPAID / ON_CREDIT, credit days 1-730), checked; only what was sent. */
export function termsFrom(input: { buyingTerms?: unknown; creditDays?: unknown }) {
  const out: { buyingTerms?: string; creditDays?: number } = {};
  if (input.buyingTerms !== undefined && input.buyingTerms !== null) {
    const t = String(input.buyingTerms).toUpperCase();
    if (!(BUYING_TERMS as readonly string[]).includes(t)) throw problem('buyingTerms is PREPAID or ON_CREDIT.');
    out.buyingTerms = t;
  }
  if (input.creditDays !== undefined && input.creditDays !== null) {
    const d = Number(input.creditDays);
    if (!Number.isInteger(d) || d < 1 || d > 730) throw problem('The usual credit period is 1 to 730 days.');
    out.creditDays = d;
  }
  return out;
}

import { prisma } from '../../lib/prisma';
import * as credit from '../supplier-credit';
import { Actor, Db, problem } from './index';

/**
 * The boutique app's door to suppliers on credit (sale or return): the same service Inventory's screens use
 * (services/supplier-credit), with the boutique's item codes in place of our ids. Writes need suppliers:write.
 */
const mustSupply = (a: Actor) => { if (!a.can.includes('suppliers:write')) throw problem('This person may not change suppliers or credit deliveries.', 403); };
const asCredit = (a: Actor): credit.Actor => ({ clientId: a.clientId, name: a.name ?? null });

/** Item codes -> our item ids, in words when one is not in this shop. */
async function idsFor(tx: Db, clientId: string, codes: string[]) {
  const vs = await tx.productVariant.findMany({ where: { clientId, boutiqueRef: { in: codes }, boutiqueDeletedAt: null }, select: { id: true, boutiqueRef: true } });
  const byCode = new Map(vs.map(v => [v.boutiqueRef!, v.id]));
  const missing = codes.find(c => !byCode.has(c));
  if (missing) throw problem(`No item ${missing} in this shop. Add it first (PUT /items/${encodeURIComponent(missing)}).`, 404);
  return byCode;
}
async function withIds<T extends { itemCode?: unknown }>(tx: Db, clientId: string, rows: unknown, what: string): Promise<(T & { variantId: string })[] | undefined> {
  if (rows == null) return undefined;
  if (!Array.isArray(rows)) throw problem(`${what} is a list of { itemCode, quantity }.`);
  const codes = rows.map(r => String((r as T)?.itemCode ?? '').trim());
  if (codes.some(c => !c)) throw problem(`Each line of ${what} needs its itemCode.`);
  const ids = await idsFor(tx, clientId, [...new Set(codes)]);
  return rows.map((r, i) => ({ ...(r as T), variantId: ids.get(codes[i])! }));
}
const delivery = async (tx: Db, a: Actor, r: { id: string; warnings?: string[]; repeat?: boolean }, status = 200) => ({
  status: r.repeat ? 200 : status,
  // Read in the write's own transaction: the answer is kept for a repeat of the same request id.
  answer: { success: true, data: { ...(await credit.getDelivery(asCredit(a), r.id, tx)), warnings: r.warnings ?? [], ...(r.repeat ? { repeat: true } : {}) } }
});

export async function receive(tx: Db, a: Actor, input: any) {
  mustSupply(a);
  const lines = await withIds(tx, a.clientId, input?.lines, 'lines');
  const r = await credit.receive(tx, asCredit(a), { ...input, lines, storeId: input?.storeId ?? input?.locationId });
  return { r, status: 201 };
}
export async function addLines(tx: Db, a: Actor, id: string, input: any) {
  mustSupply(a);
  return { r: await credit.addLines(tx, asCredit(a), id, await withIds(tx, a.clientId, input?.lines, 'lines')) };
}
export async function extend(tx: Db, a: Actor, id: string, input: any) { mustSupply(a); return { r: await credit.extend(tx, asCredit(a), id, input ?? {}) }; }
export async function cancel(tx: Db, a: Actor, id: string, input: any) { mustSupply(a); return { r: await credit.cancel(tx, asCredit(a), id, input ?? {}) }; }
export async function pay(tx: Db, a: Actor, id: string, input: any) { mustSupply(a); return { r: await credit.pay(tx, asCredit(a), id, input ?? {}) }; }
export async function lost(tx: Db, a: Actor, id: string, input: any) {
  mustSupply(a);
  const [row] = (await withIds(tx, a.clientId, [input ?? {}], 'the item')) ?? [];
  return { r: await credit.recordLoss(tx, asCredit(a), id, { ...input, variantId: row.variantId, storeId: input?.storeId ?? input?.locationId }) };
}
export async function settle(tx: Db, a: Actor, id: string, input: any) {
  mustSupply(a);
  return {
    r: await credit.settle(tx, asCredit(a), id, {
      giveBack: await withIds(tx, a.clientId, input?.giveBack, 'giveBack'),
      buyOut: await withIds(tx, a.clientId, input?.buyOut, 'buyOut'),
      refusedBySupplier: await withIds(tx, a.clientId, input?.refusedBySupplier, 'refusedBySupplier'),
      payment: input?.payment ?? null
    })
  };
}
/** Wraps a write's result into the boutique answer shape: the delivery as it is now. */
export const answer = async (tx: Db, a: Actor, out: { r: { id: string; warnings?: string[]; repeat?: boolean }; status?: number }) => delivery(tx, a, out.r, out.status ?? 200);

export const list = (a: Actor, q: any) => credit.listDeliveries(asCredit(a), q ?? {});
export const one = (a: Actor, id: string) => credit.getDelivery(asCredit(a), id);
export const sales = (a: Actor, id: string) => credit.salesOf(asCredit(a), id);
export const statement = (a: Actor, id: string) => credit.statementOf(asCredit(a), id);
export const supplier = (a: Actor, id: string) => credit.supplierCredit(asCredit(a), id);
export const changes = (a: Actor, q: any) => credit.changesAfter(asCredit(a), q ?? {});
export const summary = (a: Actor) => credit.shopSummary(asCredit(a));
/** A customer of the boutique (its own id, as sent to POST /customers) -> their credit pieces. */
export async function customerPurchases(a: Actor, boutiqueCustomerId: string) {
  const link = await prisma.customerBoutiqueProfile.findFirst({ where: { clientId: a.clientId, boutiqueCustomerId }, select: { customerId: true } });
  if (!link?.customerId) throw problem(`No customer ${boutiqueCustomerId} from your app in this shop. Send them with POST /customers first.`, 404);
  return credit.customerPurchases(asCredit(a), link.customerId);
}

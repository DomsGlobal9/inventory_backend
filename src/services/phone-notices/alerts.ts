/**
 * The bell's alerts, turned into notices. Read from the table, not from the places that raise them, so an alert raised by a
 * till sale, a Shopify order or a background job is told as well, and a new place that raises one needs nothing here.
 */
import { prisma } from '../../lib/prisma';
import { getShopSettings } from '../../lib/clientSettings';
import { KINDS, whenToSend, type KindName } from './kinds';
import type { Audience } from './phones';

const MIN = 60_000;
/** How far back a look goes: a server that was down this long still tells. Longer ago is old news. */
const LOOK_BACK_MS = 60 * MIN;
/** Stock alerts come in bursts (one import, one big bill): they are gathered this long, and told at most this often. */
export const GATHER_MS = 2 * MIN, STOCK_EVERY_MS = 30 * MIN;

type Alert = { id: string; clientId: string; type: string; title: string; message: string; locationId: string | null; createdAt: Date };
type Said = { kind: KindName; said: string; title: string; body: string; screen: string; permission: string };

const money = (s: string) => /₹[\d,]+(?:\.\d+)?/.exec(s)?.[0];
const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}…`);

/** What an alert says on a phone, or null for one nobody needs to be told of. No customer's name or number, ever. */
export function wordsFor(a: Pick<Alert, 'type' | 'title' | 'message'>, store?: string | null): Said | null {
  const sees = { permission: 'inventory:view' }, sells = { permission: 'sales_order:view' },
    // Payments: only those who may press Payment received (routes/online-shop).
    takesMoney = { permission: 'admin:online_shop' };
  switch (a.type) {
    case 'OUT_OF_STOCK': case 'LOW_STOCK': case 'REORDER_REQUIRED':
      return { kind: 'stock', said: a.type, title: '', body: '', screen: 'alerts', ...sees };
    case 'CUSTOMER_WAITING':
      return { kind: 'waiting', said: a.type, title: 'A customer is waiting', body: `Nobody has helped them yet${store ? ` at ${store}` : ''}. Open the Shop floor in ScaleEzy CRM.`, screen: 'floor', permission: 'customer:view' };
    case 'STOCK_DISCREPANCY': case 'SYSTEM_ERROR':
      return { kind: 'checks', said: a.type, title: cut(a.title, 100), body: cut(a.message, 180), screen: 'alerts', ...sees };
    case 'ONLINE_ORDER': {
      const amount = money(a.message);
      const order = /^New online order (\S+)$/.exec(a.title);
      if (order) return { kind: 'orders', said: a.type, title: a.title, body: `${amount ? `${amount}. ` : ''}The stock is held. Open the order to pack it.`, screen: 'orders', ...sells };
      if (/^Order \S+ was cancelled$/.test(a.title)) return { kind: 'orders', said: a.type, title: a.title, body: 'The customer cancelled it. Do not send it; the stock is back on the shelf.', screen: 'orders', ...sells };
      // One alert counts all UPI payments waiting, so only a higher count is news.
      const upi = /^UPI payments? to check(?: \((\d+)\))?$/.exec(a.title);
      if (upi) return { kind: 'payments', said: `UPI:${upi[1] ?? 1}`, title: a.title, body: 'Check your bank or UPI app, then press Payment received on the order.', screen: 'orders', ...takesMoney };
      return { kind: 'payments', said: a.type, title: cut(a.title, 100), body: 'Open Alerts in ScaleEzy to see what happened and what to do.', screen: 'alerts', ...takesMoney };
    }
    default: return null;
  }
}

const isNews = (before: string | undefined, now: string) => {
  if (before === undefined) return true;
  if (before === now) return false;
  const [a, b] = [before, now].map(s => (s.startsWith('UPI:') ? Number(s.slice(4)) : NaN));
  if (!Number.isNaN(a) && !Number.isNaN(b)) return b > a;
  // Low stock that ran out is news; out of stock that came back a little is not.
  return now === 'OUT_OF_STOCK';
};

/** One look over the alerts that changed lately. Safe on two servers: each alert is claimed as it is told. */
export async function readAlerts(now = new Date(), onlyClient?: string): Promise<number> {
  const rows: Alert[] = await prisma.inventoryAlert.findMany({
    where: { isResolved: false, updatedAt: { gt: new Date(now.getTime() - LOOK_BACK_MS) }, ...(onlyClient ? { clientId: onlyClient } : {}) },
    select: { id: true, clientId: true, type: true, title: true, message: true, locationId: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: 2000
  });
  if (!rows.length) return 0;
  const before = new Map((await prisma.phoneNoticeAlert.findMany({ where: { alertId: { in: rows.map(r => r.id) } } })).map(m => [m.alertId, m.said]));
  const stores = new Map((await prisma.stockLocation.findMany({ where: { id: { in: [...new Set(rows.map(r => r.locationId).filter((x): x is string => !!x))] } }, select: { id: true, name: true } })).map(l => [l.id, l.name]));
  let told = 0;
  for (const a of rows) {
    const w = wordsFor(a, a.locationId ? stores.get(a.locationId) : null);
    const last = before.get(a.id);
    if (!w || last === w.said) continue;
    // An alert from before anybody looked (the day this was switched on) is only remembered.
    const tell = isNews(last, w.said) && (last !== undefined || a.createdAt.getTime() > now.getTime() - LOOK_BACK_MS);
    const { timezone } = await getShopSettings(a.clientId);
    await prisma.$transaction(async tx => {
      const won = last === undefined
        ? await tx.phoneNoticeAlert.createMany({ data: [{ alertId: a.id, clientId: a.clientId, said: w.said, seenAt: now }], skipDuplicates: true })
        : await tx.phoneNoticeAlert.updateMany({ where: { alertId: a.id, said: last }, data: { said: w.said, seenAt: now } });
      if (!won.count || !tell) return;
      told++;
      const kind = KINDS[w.kind], audience: Audience = { permission: w.permission, locationId: a.locationId };
      const row = { clientId: a.clientId, app: kind.app, kind: w.kind, title: w.title, body: w.body, data: { screen: w.screen }, audience, alertIds: [a.id] };
      if (w.kind !== 'stock') {
        const at = whenToSend(kind.hours, timezone, now);
        await tx.phoneNotice.createMany({ data: [{ ...row, key: `alert:${a.id}:${w.said}`, sendAfter: at, expiresAt: new Date(at.getTime() + kind.minutes * MIN) }], skipDuplicates: true });
        return;
      }
      // Stock: added to the store's waiting notice, or a new one after a pause. One at a time per shop.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`phone-stock|${a.clientId}`}, 0))`;
      const sameStore = { clientId: a.clientId, kind: 'stock', audience: { path: ['locationId'], equals: a.locationId as any } };
      const open = await tx.phoneNotice.findFirst({ where: { ...sameStore, status: 'WAITING', attempts: 0 }, select: { id: true, alertIds: true } });
      if (open) {
        const { count } = await tx.phoneNotice.updateMany({ where: { id: open.id, status: 'WAITING', attempts: 0 }, data: { alertIds: [...new Set([...open.alertIds, a.id])] } });
        if (count) return;
      }
      const sent = await tx.phoneNotice.findFirst({ where: { ...sameStore, status: 'SENT' }, orderBy: { doneAt: 'desc' }, select: { doneAt: true } });
      const at = whenToSend(kind.hours, timezone, new Date(Math.max(now.getTime() + GATHER_MS, (sent?.doneAt?.getTime() ?? 0) + STOCK_EVERY_MS)));
      await tx.phoneNotice.createMany({ data: [{ ...row, key: `stock:${a.id}:${w.said}:${now.getTime()}`, sendAfter: at, expiresAt: new Date(at.getTime() + kind.minutes * MIN) }], skipDuplicates: true });
    });
  }
  return told;
}

/** What a stock notice says, from the alerts still open when it is sent; null when every one has been dealt with. */
export async function stockWords(clientId: string, alertIds: string[]): Promise<{ title: string; body: string } | null> {
  const open = await prisma.inventoryAlert.findMany({ where: { clientId, id: { in: alertIds }, isResolved: false }, select: { type: true, variant: { select: { product: { select: { title: true } } } }, location: { select: { name: true } } } });
  if (!open.length) return null;
  const out = open.filter(a => a.type === 'OUT_OF_STOCK'), low = open.length - out.length;
  const names = [...new Set([...out, ...open].map(a => a.variant?.product.title).filter((x): x is string => !!x))];
  const at = open[0].location?.name;
  const title = !low ? (out.length === 1 ? 'Out of stock' : `${out.length} items are out of stock`)
    : !out.length ? (low === 1 ? 'Running low' : `${low} items are running low`)
    : `${out.length} out of stock, ${low} running low`;
  return { title, body: `${cut(names.slice(0, 2).join(', '), 120) || 'Open Alerts to see them'}${names.length > 2 ? ` and ${names.length - 2} more` : ''}${at ? ` at ${at}` : ''}.` };
}

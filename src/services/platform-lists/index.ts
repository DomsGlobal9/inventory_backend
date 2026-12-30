import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { offersHealthService } from '../platform-health/offers-health.service';
import { tillHealthService } from '../platform-health/till-health.service';
import { listTryOnFailures, tryOnUsageService } from '../tryon';
import { cut, metaOf, skipOf, type PageAsk } from './page';
import { shopsCalled, shopNames, withShopNames } from './shops';

/**
 * The Console's lists, one page at a time (30 Dec 2026). The database finds, counts and cuts; the screen gets the rows it
 * shows, with the shop's name on each, so no page has to load every shop to put a name to one.
 */
export { pageQuery, type PageAsk } from './page';
export { activityPage } from './activity';
export { errorsPage } from './errors';
export { withShopNames } from './shops';

const has = (q: string) => ({ contains: q, mode: 'insensitive' as const });

/** Questions from shops, the newest message first. */
export async function ticketsPage(ask: PageAsk) {
  const { q } = ask;
  const found: Prisma.SupportTicketWhereInput = q ? { OR: [{ subject: has(q) }, { ticketNumber: has(q) }, { createdByName: has(q) }, { createdByEmail: has(q) }, { clientId: has(q) }, { clientId: { in: await shopsCalled(q) } }] } : {};
  const waiting: Prisma.SupportTicketWhereInput = { status: { in: ['OPEN', 'IN_PROGRESS'] } };
  const [all, going] = await Promise.all([prisma.supportTicket.count({ where: found }), prisma.supportTicket.count({ where: { AND: [found, waiting] } })]);
  const counts = { all, going, done: all - going };
  const meta = metaOf(ask, ask.show === 'going' ? going : ask.show === 'done' ? counts.done : all, counts);
  const rows = await prisma.supportTicket.findMany({
    where: { AND: [found, ask.show === 'going' ? waiting : ask.show === 'done' ? { NOT: waiting } : {}] },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: skipOf(meta), take: meta.pageSize
  });
  return { rows: await withShopNames(rows), meta };
}

/** Try-ons that failed, with the summary of the last day beside the page. */
export async function failuresPage(ask: PageAsk, more: { service?: string; clientId?: string; days?: number }) {
  const shops = ask.q ? await shopsCalled(ask.q) : undefined;
  const { rows, total, ...summary } = await listTryOnFailures({ ...more, page: ask.page, limit: ask.pageSize, ...(ask.q ? { q: ask.q, shops } : {}) });
  return { rows: await withShopNames(rows), summary, meta: metaOf(ask, total) };
}

const clientsWith = async (module: string) => (await prisma.clientModule.findMany({ where: { module, on: true }, select: { clientId: true } })).map(c => c.clientId);

/** One line per shop: found by name, "needs help" first, then cut. */
async function perShop<T extends { clientId: string }>(clients: T[], needsHelp: (c: T) => boolean, ask: PageAsk) {
  const names = await shopNames(clients.map(c => c.clientId)), q = ask.q.toLowerCase();
  const found = clients.map(c => ({ ...c, shopName: names.get(c.clientId) ?? null })).filter(c => !q || `${c.shopName ?? ''} ${c.clientId}`.toLowerCase().includes(q));
  const help = found.filter(needsHelp);
  const { rows, meta } = cut(ask.show === 'help' ? help : found, ask, { help: help.length, all: found.length });
  return { rows, meta };
}

/** The tills of every client with POS: the ones in trouble first, then the last bill. A client with no till yet is here too. */
export async function tillsPage(ask: PageAsk) {
  const [{ clients }, on] = await Promise.all([tillHealthService.overview(), clientsWith('pos')]);
  const known = new Set(clients.map(c => c.clientId));
  const without = on.filter(id => !known.has(id)).map(clientId => ({ clientId, tills: 0, lastBillAt: null, waiting: 0, stuck: 0, refused7d: 0, problems: [], state: 'NO_TILL' as const }));
  return perShop([...clients, ...without], c => c.state === 'STUCK' || c.state === 'CHECK', ask);
}
export async function offersPage(ask: PageAsk) {
  const { clients, platform } = await offersHealthService.overview();
  return { ...await perShop(clients, c => c.attention.length > 0, ask), summary: platform };
}

/** Open stock alerts, the shop with the most first. Only what this page shows is worked out. */
export async function stockPage(ask: PageAsk) {
  const [shops, off, alerts, products] = await Promise.all([
    prisma.user.findMany({ distinct: ['clientId'], select: { clientId: true } }),
    prisma.clientModule.findMany({ where: { module: 'inventory', on: false }, select: { clientId: true } }),
    prisma.inventoryAlert.groupBy({ by: ['clientId'], where: { isResolved: false }, _count: { _all: true } }),
    prisma.product.groupBy({ by: ['clientId'], where: { status: 'ACTIVE' }, _count: { _all: true } })
  ]);
  const without = new Set(off.map(o => o.clientId)), open = new Map(alerts.map(a => [a.clientId, a._count._all])), onSale = new Map(products.map(p => [p.clientId, p._count._all]));
  const list = shops.filter(s => !without.has(s.clientId)).map(({ clientId }) => ({ clientId, alerts: open.get(clientId) ?? 0, products: onSale.get(clientId) ?? 0 })).sort((a, b) => b.alerts - a.alerts || a.clientId.localeCompare(b.clientId));
  return perShop(list, c => c.alerts > 0, ask);
}

/** What each shop used of its photo sets this month, the busiest first, with the totals for the figures above the list. */
export async function photosPage(ask: PageAsk) {
  const { month, newShops, shops } = await tryOnUsageService.everyShop(), q = ask.q.toLowerCase();
  const found = shops.filter(s => !q || `${s.name} ${s.clientId}`.toLowerCase().includes(q));
  const sets = { all: found, limit: found.filter(s => s.on && s.limit !== null && s.used >= s.limit), off: found.filter(s => !s.on || !s.tryOn.on) };
  const counts = { all: sets.all.length, limit: sets.limit.length, off: sets.off.length };
  const { rows, meta } = cut(sets[ask.show as keyof typeof sets] ?? sets.all, ask, counts);
  return { rows, meta, summary: { month, newShops, used: shops.reduce((sum, s) => sum + s.used, 0), tried: shops.reduce((sum, s) => sum + s.tryOn.used, 0) } };
}

/** Every client with CRM: how many customers it has, and whether CRM has answered for it. */
export async function crmPage(ask: PageAsk) {
  const on = await clientsWith('crm');
  const [told, customers] = await Promise.all([
    prisma.moduleConnect.findMany({ where: { module: 'crm', clientId: { in: on } }, select: { clientId: true, status: true, lastError: true, doneAt: true } }),
    prisma.customer.groupBy({ by: ['clientId'], where: { clientId: { in: on } }, _count: { _all: true } })
  ]);
  const answer = new Map(told.map(t => [t.clientId, t])), people = new Map(customers.map(c => [c.clientId, c._count._all]));
  const RANK = { REFUSED: 0, WAITING: 1, OK: 2 };
  const list = on.map(clientId => {
    const row = answer.get(clientId);
    // Never told is a client from before modules reported back: it works, it has just not said so.
    const state: keyof typeof RANK = !row || row.status === 'DONE' ? 'OK' : row.status === 'REFUSED' ? 'REFUSED' : 'WAITING';
    return { clientId, customers: people.get(clientId) ?? 0, state, says: state === 'OK' ? null : row?.lastError ?? null, since: row?.doneAt ?? null };
  }).sort((a, b) => RANK[a.state] - RANK[b.state] || b.customers - a.customers || a.clientId.localeCompare(b.clientId));
  return perShop(list, c => c.state !== 'OK', ask);
}

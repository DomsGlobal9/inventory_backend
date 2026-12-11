import { prisma } from '../../lib/prisma';
import { conflict } from '../../utils/httpError';
import { call, configured, moneyConfigured, shopPath } from './api';
import { isOn, openParcels } from './parcels';
import { missingOf, storeStates, type StoreState } from './stores';

/**
 * Logistics for one client, from the Platform Console (PLAN-logistics.md 14.3): one switch that both sides hear, whether
 * the shop pays from its wallet, and "is this client ready?". Without LOGISTICS_API_URL only our side is switched, as before.
 */
export async function tellOn(clientId: string, name: string | null) {
  if (configured()) await call('PUT', shopPath(clientId), { body: name ? { name: name.slice(0, 200) } : {} });
}
export async function tellOff(clientId: string) {
  if (!configured()) return;
  // A shop Logistics never knew is off there already.
  await call('DELETE', shopPath(clientId)).catch((e: any) => { if (e?.statusCode !== 404) throw e; });
}

type Check = { key: string; ok: boolean; label: string; says: string };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Warnings, never blockers: what would stop this client's first parcel, in words. */
export async function readiness(clientId: string) {
  const on = await isOn(clientId);
  const [stores, noHsn, sold, client] = await Promise.all([
    prisma.stockLocation.findMany({ where: { clientId, active: true }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, address: true, phone: true } }),
    prisma.product.count({ where: { clientId, status: 'ACTIVE', trashedAt: null, isService: false, OR: [{ hsnCode: null }, { hsnCode: '' }] } }),
    prisma.product.count({ where: { clientId, status: 'ACTIVE', trashedAt: null, isService: false } }),
    prisma.clientSettings.findUnique({ where: { clientId }, select: { businessName: true } })
  ]);
  let reached = false, states: StoreState[] | null = null, wallet: any = null, problem: string | null = null;
  if (on && configured()) {
    states = await storeStates(clientId);
    reached = states !== null;
    if (!reached) problem = 'Logistics is not responding right now. Please try again.';
    else wallet = await call('GET', `${shopPath(clientId)}/wallet`).catch(() => null);
  }
  const places = stores.map(s => ({ id: s.id, name: s.name, address: s.address ?? null, missing: missingOf(s), status: states?.find(x => x.id === s.id)?.status ?? null }));
  const checks: Check[] = [];
  if (on && reached) {
    const incomplete = places.filter(p => p.missing.length), at = (status: string) => (states ?? []).filter(s => s.status === status);
    const stuck = (states ?? []).filter(s => s.attention && s.status !== 'DETAILS_NEEDED'), going = at('IN_PROGRESS');
    checks.push({ key: 'pickups', ok: places.length > 0 && at('READY').length === places.length && !stuck.length, label: 'Stores are registered for courier pickup', says: !places.length ? 'The shop has no store yet.'
      : at('READY').length === places.length && !stuck.length ? `${plural(places.length, 'store')} ready.`
      : [at('READY').length && `${at('READY').length} of ${places.length} ready`, going.length && `In progress: ${going.map(s => s.name).join(', ')}`, stuck.length && `Action needed: ${stuck.map(s => `${s.name} (${(s.message ?? '').replace(/\.$/, '')})`).join(', ')}`, incomplete.length && `Details missing: ${incomplete.map(p => p.name).join(', ')}`].filter(Boolean).join('. ') + '.' });
    checks.push({ key: 'addresses', ok: !incomplete.length, label: 'Stores have an address, PIN code and mobile number', says: incomplete.length ? incomplete.map(p => `${p.name}: ${p.missing.join(', ')} missing`).join('. ') + '.' : 'All filled in.' });
    checks.push({ key: 'hsn', ok: noHsn === 0, label: 'Products have an HSN code', says: noHsn ? `${plural(noHsn, 'product')} of ${sold} without one. Couriers ask for it.` : 'All filled in.' });
    if (wallet) checks.push({ key: 'money', ok: !wallet.in_use || wallet.can_spend_paise > 0, label: 'Money in the shipping wallet', says: !wallet.in_use ? 'This shop does not pay from a wallet, so none is needed.' : wallet.can_spend_paise > 0 ? `₹${(wallet.can_spend_paise / 100).toLocaleString('en-IN')} to spend.` : 'Empty. Parcels wait until the shop adds money.' });
  }
  return {
    on, configured: configured(), reached, problem, name: client?.businessName ?? null, openParcels: on ? await openParcels(clientId) : 0, stores: places, checks,
    wallet: wallet ? { payFromWallet: !!wallet.in_use, balance: wallet.balance_paise, held: wallet.held_paise, canSpend: wallet.can_spend_paise, extraLimit: wallet.extra_limit_paise } : null,
    mayChangeWallet: moneyConfigured()
  };
}

/** Pay from the wallet, or not. Needs the money key, which only this server holds. */
export async function payFromWallet(clientId: string, on: boolean, by: { userId: string; name?: string | null } | null) {
  if (!(await isOn(clientId))) throw conflict('Switch Logistics on for this client first.');
  const w = await call('PUT', '/staff/money/wallets/by-owner', { money: true, body: { kind: 'shop', owner_id: clientId } });
  await call('PATCH', `/staff/money/wallets/${w.wallet_id}`, { money: true, body: { enforced: on, by: (by?.name || by?.userId || 'Platform Console').slice(0, 200) } });
  return readiness(clientId);
}

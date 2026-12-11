import { prisma } from '../../lib/prisma';
import { conflict } from '../../utils/httpError';
import { call, configured, moneyConfigured, shopPath } from './api';
import { isOn, openParcels, PINCODE } from './parcels';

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
  let reached = false, linked = new Set<string>(), wallet: any = null, problem: string | null = null;
  if (on && configured()) {
    try {
      const pickups = await call<any[]>('GET', `${shopPath(clientId)}/pickups`);
      linked = new Set(pickups.map(p => String(p.location_id)));
      reached = true;
      wallet = await call('GET', `${shopPath(clientId)}/wallet`).catch((e: any) => { if (e?.statusCode === 404) return null; throw e; });
    } catch (e: any) { problem = 'Logistics did not answer just now.'; reached = false; }
  }
  const places = stores.map(s => {
    const missing = [!s.address?.trim() && 'address', s.address?.trim() && !PINCODE.test(s.address) && 'PIN code', !s.phone?.trim() && 'phone number'].filter(Boolean) as string[];
    return { id: s.id, name: s.name, address: s.address ?? null, missing, linked: reached ? linked.has(s.id) : null };
  });
  const checks: Check[] = [];
  if (on && reached) {
    const unlinked = places.filter(p => !p.linked), incomplete = places.filter(p => p.missing.length);
    checks.push({ key: 'pickups', ok: !unlinked.length && places.length > 0, label: 'The courier knows where to collect', says: !places.length ? 'The shop has no store yet.' : unlinked.length ? `Not linked yet: ${unlinked.map(p => p.name).join(', ')}. Link it on the Logistics admin page, Store mapping.` : `${plural(places.length, 'store')} linked.` });
    checks.push({ key: 'addresses', ok: !incomplete.length, label: 'Stores have an address, PIN code and phone', says: incomplete.length ? incomplete.map(p => `${p.name}: no ${p.missing.join(', no ')}`).join('. ') + '.' : 'All filled in.' });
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

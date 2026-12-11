import { prisma } from '../../lib/prisma';
import { call, configured, seg, shopPath } from './api';
import { goodEmail, isOn, PINCODE, shopEmail } from './parcels';
import { friendly } from './words';

/**
 * A shop's stores, registered for courier pickup by themselves (11 Dec 2026, the owner: "yes, build it"). A courier collects
 * only from an address it knows. Logistics registers each store with its couriers; this sends it the stores, and says where
 * each one stands. Sent when Logistics is switched on, when a store is added or changed, and again every hour
 * (jobs/logistics-stores.scheduler), in case Logistics was away: the same store twice changes nothing there.
 */
export type StoreState = { id: string; name: string; status: 'DETAILS_NEEDED' | 'IN_PROGRESS' | 'READY' | 'ACTION_NEEDED' | 'UNKNOWN'; missing: string[]; message: string | null; /** The shop has something to do: shown in a popup too. */ attention: boolean };
type Row = { id: string; name: string; address: string | null; phone: string | null; active: boolean };

const mobile = (v: string | null) => { const d = (v ?? '').replace(/\D/g, '').replace(/^(91(?=\d{10}$)|0(?=\d{10}$))/, ''); return /^[6-9]\d{9}$/.test(d) ? d : null; };
/** The address without its PIN code: "12 MG Road, Hyderabad 500001" is "12 MG Road, Hyderabad". */
const street = (v: string | null) => (v ?? '').replace(PINCODE, '').replace(/\s+/g, ' ').replace(/[\s,;.-]+$/, '').trim();

/** What a courier still needs before it can collect from here, in the words the store form uses. */
export function missingOf(s: Pick<Row, 'address' | 'phone'>): string[] {
  return [
    street(s.address).length < 8 && 'full address',
    !PINCODE.test(s.address ?? '') && 'PIN code',
    !mobile(s.phone) && (s.phone?.trim() ? 'valid 10-digit mobile number' : 'mobile number')
  ].filter(Boolean) as string[];
}

/** "a full address, a PIN code and a mobile number" */
const listed = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
const rows = (clientId: string) => prisma.stockLocation.findMany({ where: { clientId }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, address: true, phone: true, active: true } });
const storePath = (clientId: string, id: string) => `${shopPath(clientId)}/stores/${seg(id)}`;
/** An older Logistics has no such call: its stores are still linked by hand there. */
const tooOld = (e: any) => e?.statusCode === 404 && e?.message === 'Not Found';

/** Send the stores a courier could collect from; one that was closed is no longer used. Never throws: it is sent again. */
export async function sendStores(clientId: string, only?: string): Promise<{ sent: number; failed: number; refused: Map<string, string> }> {
  // refused: what Logistics says has to be corrected (a PIN code that does not exist), by store.
  const out = { sent: 0, failed: 0, refused: new Map<string, string>() };
  if (!configured() || !(await isOn(clientId))) return out;
  const [all, client, owner, email] = await Promise.all([
    rows(clientId), prisma.clientSettings.findUnique({ where: { clientId }, select: { businessName: true } }),
    prisma.user.findFirst({ where: { clientId, status: 'ACTIVE', roles: { some: { role: { name: 'SUPER_ADMIN' } } } }, orderBy: { createdAt: 'asc' }, select: { name: true } }),
    shopEmail(prisma, clientId)
  ]);
  for (const s of all.filter(s => !only || s.id === only)) {
    try {
      if (!s.active) { await call('DELETE', storePath(clientId, s.id)).catch(e => { if (e?.statusCode !== 404) throw e; }); continue; }
      if (missingOf(s).length || !goodEmail(email)) continue;
      await call('PUT', storePath(clientId, s.id), {
        body: {
          name: s.name.slice(0, 100), contact_name: (owner?.name || client?.businessName || s.name).slice(0, 100), phone: mobile(s.phone), email,
          address: street(s.address).slice(0, 300), pincode: PINCODE.exec(s.address!)![0]
        }
      });
      out.sent++;
    } catch (e: any) {
      if (tooOld(e)) return out;
      if (e?.statusCode === 400) { out.refused.set(s.id, friendly(e.message, REFUSED, 'store')); continue; }
      out.failed++;
      console.error(`[Logistics] store ${s.id} of ${clientId} was not sent: ${e?.message}`);
    }
  }
  return out;
}
const REFUSED = 'The couriers could not accept this address. Please verify the address, PIN code and mobile number.';
/** After a store was saved or removed. In the background: the save never waits for Logistics, nor fails with it. */
export function storeChanged(clientId: string, id: string) {
  if (!configured()) return;
  void (async () => {
    if (await prisma.stockLocation.count({ where: { id, clientId } })) await sendStores(clientId, id);
    else if (await isOn(clientId)) await call('DELETE', storePath(clientId, id)).catch(() => undefined);
  })().catch(e => console.error(`[Logistics] store ${id}: ${e?.message}`));
}

/** Where each open store stands. `null` when Logistics could not be asked. */
export async function storeStates(clientId: string): Promise<StoreState[] | null> {
  const open = (await rows(clientId)).filter(s => s.active);
  let there: Map<string, { status: StoreState['status']; message: string | null; changing: boolean }>, refused = new Map<string, string>();
  try {
    // Sent first: the same details change nothing there, and only the answer says what is wrong with them.
    refused = (await sendStores(clientId)).refused;
    there = new Map((await call<any[]>('GET', `${shopPath(clientId)}/stores`)).map(s => [String(s.location_id), {
      status: ['READY', 'ACTION_NEEDED'].includes(s.status) ? s.status : 'IN_PROGRESS', message: friendly(s.message, null, 'store'), changing: !!s.changing
    }]));
  } catch (e: any) {
    if (!tooOld(e)) return null;
    const linked = new Set((await call<any[]>('GET', `${shopPath(clientId)}/pickups`).catch(() => [])).map(p => String(p.location_id)));
    there = new Map([...linked].map(id => [id, { status: 'READY' as const, message: null, changing: false }]));
  }
  return open.map((s): StoreState => {
    const missing = missingOf(s), at = there.get(s.id), no = refused.get(s.id), same = { id: s.id, name: s.name, missing };
    // Ready wins: couriers go on collecting from the address they know while a new one is registered, or has to be corrected.
    if (at?.status === 'READY') {
      const correct = /needs a correction/.test(at.message ?? '');
      if (no) return { ...same, status: 'READY', attention: true, message: `The new address needs a correction: ${no} Couriers collect from the previous address until then.` };
      return { ...same, status: 'READY', attention: correct, message: at.changing ? at.message ?? 'The new address is being registered. Couriers collect from the previous address until then.' : null };
    }
    if (missing.length) return { ...same, status: 'DETAILS_NEEDED', attention: true, message: `Courier pickup needs ${listed(missing.map(m => `a ${m}`))}.` };
    if (no) return { ...same, status: 'ACTION_NEEDED', attention: true, message: no };
    if (at?.status === 'ACTION_NEEDED') return { ...same, status: 'ACTION_NEEDED', attention: true, message: at.message ?? REFUSED };
    return { ...same, status: 'IN_PROGRESS', attention: false, message: at?.message ?? 'Courier pickup is being set up. No action is needed from you.' };
  });
}

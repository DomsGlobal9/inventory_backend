/**
 * A join asked for by CRM is never told back to CRM as a deleted person (live, sphl, 21 Dec 2026: CRM read the joined
 * copy's deleted_at as "erased" and wiped the customer who was kept). LOCAL database only; a throwaway shop.
 *   DATABASE_URL=postgresql://...localhost:55433/inventory npx tsx src/scripts/verify-crm-join-feed.ts
 */
import { prisma } from '../lib/prisma';
import { applyMerged, applyUnmerged } from '../services/crm-identity/merges';
import { post as postCredit } from '../services/store-credit/store-credit.service';

const S = Date.now(), C = `join-feed-${S}`;
let bad = 0;
const ok = (n: string, v: boolean, m?: unknown) => { if (!v) bad++; console.log(v ? 'PASS' : 'FAIL', n, v ? '' : JSON.stringify(m)?.slice(0, 400)); };
const events = (id: string) => prisma.moduleEvent.findMany({ where: { clientId: C, module: 'crm', sourceTable: 'customers', rowId: id }, orderBy: { sequence: 'asc' } });
const deletedOnes = async (id: string) => (await events(id)).filter(e => (e.payload as any)?.deleted_at);

async function main() {
  if (!/@localhost:55433\//.test(process.env.DATABASE_URL ?? '')) throw new Error('local database only');
  await prisma.moduleSubscription.create({ data: { clientId: C, module: 'crm' } as any });
  const mk = (code: string, phone: string | null) => prisma.customer.create({ data: { clientId: C, customerCode: code, name: 'Join Check', phone } as any });
  const kept = await mk('J-1', `+9170000${String(S).slice(-5)}`), dropped = await mk('J-2', null), gone = await mk('J-3', null);
  for (const [c, crm] of [[kept, 'crm-kept'], [dropped, 'crm-dropped']] as const) await prisma.crmCustomerLink.create({ data: { customerId: c.id, clientId: C, crmCustomerId: `${crm}-${S}`, linkedAt: new Date() } as any });
  await prisma.$transaction(tx => postCredit(tx, { clientId: C, customerId: dropped.id, kind: 'FROM_RETURN', amountPaise: 229900, onceKey: `JF:${S}`, note: 'seed' } as any));
  await prisma.moduleEvent.updateMany({ where: { clientId: C }, data: { status: 'DELIVERED' as any } });

  const r = await applyMerged(C, `ev-${S}`, `crm-dropped-${S}`, `crm-kept-${S}`);
  ok('the join happens', r.outcome === 'joined', r);
  const [k, d] = await Promise.all([kept, dropped].map(c => prisma.customer.findUniqueOrThrow({ where: { id: c.id } })));
  ok('credit on the kept one, the joined copy off the lists', k.storeCreditPaise === 229900 && d.storeCreditPaise === 0 && !!d.deletedAt && !k.deletedAt, { k: k.storeCreditPaise, d: d.deletedAt });
  ok('CRM is NOT told the joined copy was deleted', (await deletedOnes(dropped.id)).length === 0);
  ok('nothing about the joined copy waits to be sent', (await events(dropped.id)).filter(e => e.status === 'PENDING').length === 0);
  ok('the kept one still goes to CRM', (await events(kept.id)).some(e => e.status === 'PENDING'));
  await prisma.customer.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
  ok('a real delete still reaches CRM', (await deletedOnes(gone.id)).length === 1);
  await applyUnmerged(C, `un-${S}`, `crm-dropped-${S}`, `crm-kept-${S}`);
  const back = await prisma.customer.findUniqueOrThrow({ where: { id: dropped.id } });
  ok('an undo brings the copy and its credit back, and CRM hears it', !back.deletedAt && back.storeCreditPaise === 229900 && (await events(dropped.id)).some(e => e.status === 'PENDING' && !(e.payload as any).deleted_at), { back });
}
main().catch(e => { bad++; console.log('ERR', e?.message); }).finally(async () => {
  for (const f of [() => prisma.crmCustomerMerge.deleteMany({ where: { clientId: C } }), () => prisma.storeCreditEntry.deleteMany({ where: { clientId: C } }), () => prisma.crmCustomerLink.deleteMany({ where: { clientId: C } }), () => prisma.moduleSubscription.deleteMany({ where: { clientId: C } }), () => prisma.customer.deleteMany({ where: { clientId: C } }), () => prisma.moduleEvent.deleteMany({ where: { clientId: C } })]) await f().catch(e => console.log('left', e?.message));
  console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);
});

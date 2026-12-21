/**
 * Company, GST number and both addresses changed in Inventory reach ScaleEzy CRM (21 Dec 2026, gap #113), read in CRM's
 * own database. LOCAL ONLY: CRM 4008, the shared test shop crm-identity-test.
 *   DATABASE_URL/DIRECT_URL=local CRM_SERVICE_URL=http://localhost:4008/api/v1/service INVENTORY_PRIVATE_KEY_PATH=... INVENTORY_KEY_ID=inv-1 CRM_EVENTS_URL=http://localhost:4008/api/v1/inbox/inventory CRM_EVENTS_SECRET=<local> \
 *   npx tsx src/scripts/verify-crm-form-to-crm.ts
 */
import { prisma } from '../lib/prisma';
import { crmIdOf, runLinkPass } from '../services/crm-identity';
import { ModuleOutboxDispatcher } from '../services/module-outbox';
if (!/@localhost:55433\//.test(process.env.DATABASE_URL ?? '')) throw new Error('local database only');
const C = 'crm-identity-test', S = Date.now();
let bad = 0;
const ok = (n: string, v: boolean, m?: unknown) => { if (!v) bad++; console.log(v ? 'PASS' : 'FAIL', n, v ? '' : JSON.stringify(m)?.slice(0, 500)); };
const inCrm = async (id: string) => ((await prisma.$queryRawUnsafe('select row_to_json(c) r from crm.customers c where id::text=$1', id)) as any[])[0]?.r;
// Local Inventory sends nothing by itself: the real sender is run here, for this one shop.
const until = async (f: () => Promise<boolean>, ms = 45_000) => { const e = Date.now() + ms; while (Date.now() < e) { await ModuleOutboxDispatcher.runOnce({ onlyClients: [C] }); if (await f()) return true; await new Promise(r => setTimeout(r, 1500)); } return false; };
(async () => {
  const phone = `+9197${String(S).slice(-8)}`;
  const c = await prisma.customer.create({ data: { clientId: C, customerCode: `FTC-${S}`, name: 'Form To Crm', phone } as any });
  let crmId: string | null = null;
  try {
    await runLinkPass({ onlyClients: [C] }); crmId = await crmIdOf(c.id); ok('linked to CRM', !!crmId);
    const before = await inCrm(crmId!);
    await prisma.customer.update({ where: { id: c.id }, data: { companyName: 'Meena Textiles', gstNumber: '36ABCDE1234F1Z5', shippingAddress: '12 Temple Street, Hyderabad 500034', billingAddress: '4 Bank Road, Hyderabad 500001' } });
    const has = (r: any, t: string) => JSON.stringify(r ?? {}).includes(t);
    const got = await until(async () => { const r = await inCrm(crmId!); return ['Meena Textiles', '36ABCDE1234F1Z5', '12 Temple Street', '4 Bank Road'].every(t => has(r, t)); });
    const a = await inCrm(crmId!);
    ok('company, GST number and both addresses are in CRM', got, a);
    const adr: any[] = a?.addresses ?? [];
    ok('shipping first, billing kept apart and marked', /12 Temple/.test(adr[0]?.line ?? '') && adr.some(x => x.label === 'Billing' && /4 Bank Road/.test(x.line)), adr);
    ok('name and number are still CRM\'s', a?.name === before?.name && a?.phone === before?.phone, { a: a?.name, b: before?.name });
    await prisma.customer.update({ where: { id: c.id }, data: { companyName: 'Meena Silks', billingAddress: null } });
    ok('changed again: the new company replaces the old, the emptied billing address goes', await until(async () => { const r = await inCrm(crmId!); return has(r, 'Meena Silks') && !has(r, 'Meena Textiles') && !has(r, '4 Bank Road'); }), await inCrm(crmId!));
    await prisma.customer.update({ where: { id: c.id }, data: { companyName: null, gstNumber: null, shippingAddress: null } });
    ok('emptied in Inventory: empty in CRM', await until(async () => { const r = await inCrm(crmId!); return !has(r, 'Meena Silks') && !has(r, '36ABCDE1234F1Z5') && !has(r, '12 Temple'); }), await inCrm(crmId!));
    const same = await prisma.$queryRawUnsafe('select count(*)::int n from crm.customers where client_id=$1 and phone=$2 and removed_at is null', C, phone) as any[];
    ok('one customer in CRM, not two', same[0].n === 1, same);
  } catch (e: any) { bad++; console.log('ERR', e?.message); }
  finally {
    await prisma.customer.update({ where: { id: c.id }, data: { deletedAt: new Date() } }).catch(() => 0);
    await prisma.crmCustomerLink.deleteMany({ where: { customerId: c.id } }).catch(() => 0); await prisma.customer.delete({ where: { id: c.id } }).catch((e) => console.log('left', e.code));
    console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);
  }
})();

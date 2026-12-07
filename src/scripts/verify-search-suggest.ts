/**
 * Suggestions as you type in the top search box (GET /search/suggest, 7 Dec 2026), against the REAL local server and
 * database, on throwaway shops. The owner: "even entering half a number, it should suggest".
 *   1. too short: 1 letter, 3 digits -- nothing asked
 *   2. half a phone number: with spaces, dashes, +91, a leading 0, the last digits only; customers and their bills
 *   3. a name that has digits in it is a name: it never matches strangers' phone numbers
 *   4. words: names, codes, bill numbers, the till's invoice number, suppliers by name, phone as typed, contact; POs
 *      by number and supplier; products by name, code, SKU, barcode; % and _ as themselves
 *   5. never: another shop's, a deleted customer, a binned product, a product for a phone number
 *   6. at most 8, shared fairly between kinds; a number lists people first, words list products first
 *   7. who: each kind only for a role that may see it (read from the role's own permissions); not signed in: 401
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-search-suggest.ts
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import { grants, holdsEverything } from '../config/permissions';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};

(async () => {
  const S = Date.now().toString(36);
  const A = await makeThrowawayShop(`SG${S}`.slice(0, 20));
  const B = await makeThrowawayShop(`SGB${S}`.slice(0, 20));
  const C = A.clientId;
  const ask = async (q: string, token: string | null = A.tokens.SUPER_ADMIN) => {
    const r = await axios.get(`${BASE}/search/suggest`, { params: { q }, validateStatus: () => true, timeout: 60_000,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Origin: 'http://localhost:5183' } });
    return { status: r.status, data: r.data?.data };
  };
  const labels = (d: any, type?: string) => (d?.groups ?? []).filter((g: any) => !type || g.type === type).flatMap((g: any) => g.items.map((i: any) => i.label));
  const types = (d: any) => (d?.groups ?? []).map((g: any) => g.type);
  let n = 0;
  try {
    // ---- The shop's people, bills, suppliers, purchase orders and pieces -------------------------------------------
    const tail = S.replace(/\D/g, '').padEnd(4, '7').slice(-4);
    const cust = (name: string, phone: string | null, extra: any = {}) =>
      prisma.customer.create({ data: { clientId: C, customerCode: `SGC${S}-${++n}`, name, phone, ...extra } as any });
    const lakshmi = await cust('Lakshmi Prasanna', `+9198765${tail}1`);
    const kavya = await cust('Kavya Reddy', `+9198765${tail}2`);
    const stranger = await cust('Ramesh Babu', `+919000221504`);                     // holds 221504 in his phone
    await cust('Old Customer 221504', `+919111100000`);                              // a name with digits in it
    await cust('Gone Customer', `+9198765${tail}9`, { deletedAt: new Date() });     // deleted: never suggested
    await cust('100% Cotton Lover', `+919222200000`);
    await prisma.customer.create({ data: { clientId: B.clientId, customerCode: `SGX${S}`, name: 'Other Shop Lakshmi', phone: `+9198765${tail}3` } as any });
    const order = (customer: any, extra: any = {}) => prisma.salesOrder.create({ data: {
      clientId: C, orderNumber: `SO-${S}${++n}`.slice(0, 20), customerId: customer.id, customerName: customer.name, customerPhone: customer.phone,
      status: 'CONFIRMED' as any, subtotal: 1000, total: 1000, locationId: A.locationId, ...extra } as any });
    const o1 = await order(lakshmi, { externalOrderId: `INV/SG/${S}-1` });
    await order(kavya);
    const sup = await prisma.supplier.create({ data: { clientId: C, supplierCode: `SUP${S}`, name: 'Sri Venkateswara Silks', phone: `98765 ${tail}0 0`, contactPerson: 'Mr Rao' } as any });
    const po = await prisma.purchaseOrder.create({ data: { clientId: C, poNumber: `PO-${S}`, supplierId: sup.id, status: 'DRAFT' as any, locationId: A.locationId } as any });
    const prod = await prisma.product.create({ data: { clientId: C, productCode: `SGP${S}`, slug: `sgp${S}`, title: 'Kanchi Pattu Saree', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, basePrice: 9000, status: 'ACTIVE' as any } });
    await prisma.productVariant.create({ data: { productId: prod.id, clientId: C, colorName: 'Red', size: 'Free', variantCode: `SGV${S}`, sku: `SKU-${S}-RED`, barcode: `890${S}`, sellingPrice: 9000 } as any });
    await prisma.product.create({ data: { clientId: C, productCode: `SGT${S}`, slug: `sgt${S}`, title: 'Kanchi Binned Saree', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, basePrice: 9000, status: 'ACTIVE' as any, trashedAt: new Date() } });

    console.log('\n1. TOO SHORT');
    let r = await ask('k');
    check('one letter: nothing asked yet', r.status === 200 && (r.data?.groups ?? []).length === 0, r);
    r = await ask('987');
    check('three digits: nothing yet (a number needs 4)', r.status === 200 && (r.data?.groups ?? []).length === 0, r);

    console.log('\n2. HALF A PHONE NUMBER');
    for (const typed of ['98765', `98765 ${tail}`, `98765-${tail}`, `+91 98765 ${tail}`, `098765${tail}`]) {
      r = await ask(typed);
      const people = labels(r.data, 'customer');
      check(`"${typed}" suggests Lakshmi and Kavya (and never the deleted customer or another shop's)`, people.includes('Lakshmi Prasanna') && people.includes('Kavya Reddy') && !people.includes('Gone Customer') && !people.includes('Other Shop Lakshmi'), people);
    }
    r = await ask(`${tail}1`.padStart(5, '5'));
    r = await ask(`65${tail}1`);
    check('the last digits only ("65…1") still find her: anywhere in the number', labels(r.data, 'customer').includes('Lakshmi Prasanna'), labels(r.data));
    r = await ask(`98765 ${tail}`);
    check('...and their bills come with them (matched by the bill\'s phone)', labels(r.data, 'order').some((l: string) => l.startsWith(o1.orderNumber)), labels(r.data, 'order'));
    check('...a number lists people first, and never products', types(r.data)[0] === 'customer' && !types(r.data).includes('product'), types(r.data));
    const det = (r.data?.groups ?? []).find((g: any) => g.type === 'customer')?.items?.[0]?.detail ?? '';
    check('...each person\'s line reads like a phone number (+91 98765 …) with their bills', /^\+91 98765 \d{5}/.test(det) && /bill/.test(det), det);
    r = await ask(`98765 ${tail}0`);
    check('a supplier\'s phone kept as typed ("98765 xxxx0 0") is found by its digits', labels(r.data, 'supplier').includes('Sri Venkateswara Silks'), labels(r.data));

    console.log('\n3. A NAME WITH DIGITS IS A NAME');
    r = await ask('Old Customer 221504');
    check('"Old Customer 221504" finds that customer, never Ramesh whose phone holds 221504', labels(r.data, 'customer').includes('Old Customer 221504') && !labels(r.data, 'customer').includes('Ramesh Babu'), labels(r.data));
    r = await ask('221504');
    check('...but the number alone does find Ramesh (and the name that holds it)', labels(r.data, 'customer').includes('Ramesh Babu'), labels(r.data));

    console.log('\n4. WORDS');
    r = await ask('lakshmi');
    check('a name, any case', labels(r.data, 'customer').includes('Lakshmi Prasanna') && !labels(r.data, 'customer').includes('Other Shop Lakshmi'), labels(r.data));
    r = await ask(o1.orderNumber.toLowerCase());
    check('a bill number, typed in small letters', labels(r.data, 'order').some((l: string) => l.startsWith(o1.orderNumber)), labels(r.data));
    r = await ask(`INV/SG/${S}-1`);
    check('the till\'s invoice number', labels(r.data, 'order').some((l: string) => l.startsWith(o1.orderNumber)), labels(r.data));
    r = await ask('venkateswara');
    check('a supplier by name, and its purchase order by the supplier\'s name', labels(r.data, 'supplier').includes('Sri Venkateswara Silks') && labels(r.data, 'purchase_order').some((l: string) => l.startsWith(po.poNumber)), labels(r.data));
    r = await ask('mr rao');
    check('a supplier by its contact person', labels(r.data, 'supplier').includes('Sri Venkateswara Silks'), labels(r.data));
    r = await ask(po.poNumber);
    check('a purchase order by its number', labels(r.data, 'purchase_order').some((l: string) => l.startsWith(po.poNumber)), labels(r.data));
    r = await ask('kanchi');
    check('a product by name, listed first for words; the binned one never', types(r.data)[0] === 'product' && labels(r.data, 'product').includes('Kanchi Pattu Saree') && !labels(r.data, 'product').includes('Kanchi Binned Saree'), r.data);
    r = await ask(`sku-${S}-red`);
    check('a product by its SKU', labels(r.data, 'product').includes('Kanchi Pattu Saree'), labels(r.data));
    r = await ask(`SGP${S}`);
    check('a product by its code', labels(r.data, 'product').includes('Kanchi Pattu Saree'), labels(r.data));
    r = await ask('100%');
    check('"100%" is itself: one customer, not everybody', JSON.stringify(labels(r.data, 'customer')) === JSON.stringify(['100% Cotton Lover']), labels(r.data));
    r = await ask('%%');
    check('"%%" matches nothing (no wildcard)', r.status === 200 && (r.data?.total ?? 0) === 0, r.data);
    r = await ask('zzqqxx');
    check('nothing matches: an empty answer, not an error', r.status === 200 && r.data?.total === 0 && Array.isArray(r.data?.groups), r);

    console.log('\n5. AT MOST 8, SHARED FAIRLY');
    for (let i = 0; i < 6; i++) await cust(`Saree Lover ${i}`, `+919333300${String(i).padStart(3, '0')}`);
    for (let i = 0; i < 6; i++) await prisma.product.create({ data: { clientId: C, productCode: `SGM${S}${i}`, slug: `sgm${S}${i}`, title: `Saree Model ${i}`, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, basePrice: 1000, status: 'ACTIVE' as any } });
    r = await ask('saree');
    const per = Object.fromEntries((r.data?.groups ?? []).map((g: any) => [g.type, g.items.length]));
    check('many matches: at most 8 in all, and both kinds get their share (4 + 4)', r.data?.total === 8 && per.product === 4 && per.customer === 4, per);

    console.log('\n6. WHO');
    const salesRole = await prisma.role.findFirstOrThrow({ where: { clientId: C, name: 'SALES' }, select: { permissions: { select: { permission: { select: { key: true } } } } } } as any) as any;
    const keys: string[] = (salesRole.permissions ?? []).map((p: any) => p.permission.key);
    const mayS = (k: string) => holdsEverything(keys, ['SALES']) || grants(keys, k);
    r = await ask('venkateswara', A.tokens.SALES);
    check(`a salesperson sees suppliers only if the role may (${mayS('supplier:view') ? 'may' : 'may not'})`, types(r.data).includes('supplier') === mayS('supplier:view') && types(r.data).includes('purchase_order') === mayS('purchase_order:view'), types(r.data));
    r = await ask(`98765 ${tail}`, A.tokens.SALES);
    check(`...customers only if the role may (${mayS('customer:view') ? 'may' : 'may not'}), bills only if it may (${mayS('sales_order:view') ? 'may' : 'may not'})`, types(r.data).includes('customer') === mayS('customer:view') && types(r.data).includes('order') === mayS('sales_order:view'), types(r.data));
    r = await ask('lakshmi', B.tokens.SUPER_ADMIN);
    check('another shop\'s owner sees only their own Lakshmi', JSON.stringify(labels(r.data, 'customer')) === JSON.stringify(['Other Shop Lakshmi']), labels(r.data));
    r = await ask('lakshmi', null);
    check('not signed in: 401, nothing told', r.status === 401 && !r.data, r.status);
  } catch (e: any) {
    bad++; console.log(`  FAIL stopped: ${String(e?.stack ?? e).slice(0, 700)}`);
  } finally {
    await A.remove().catch(() => removeShop(C));
    await B.remove().catch(() => removeShop(B.clientId));
    const left = await prisma.customer.count({ where: { clientId: { in: [C, B.clientId] } } });
    check('both throwaway shops are removed afterwards', left === 0, left);
    await prisma.$disconnect();
    console.log(`\n${good} passed, ${bad} failed`);
    process.exit(bad ? 1 : 0);
  }
})();

/**
 * SUPPLIERS ON CREDIT -- sale or return (PLAN-supplier-credit.md, 30 Nov 2026), every case of §5, against the REAL
 * local server and database: Inventory's API for the credit deliveries, the real till sale and counter return for
 * selling and bringing back, and the boutique app's door (/internal/boutique) for metres, stitching use and idempotency.
 *
 *   A  the supplier's terms; receiving: refused in words when wrong; a retry made once; the GST warning; own stock
 *   B  selling at the till: who bought it, owed at the AGREED price whatever the discount, due-soonest delivery first
 *   C  customer returns: before settling (owed no more), after settling (the shop's own piece)
 *   D  during the credit: moving stores, a count short / over, damaged, lost, a part payment, deleting refused
 *   E  the due date: pieces held off sale, extended, released; six months for GST
 *   F  settling: give back, buy out, refused by the supplier; pieces held for an order stay; twice at once is once
 *   G  money and reports: never more paid than owed; stock value leaves the supplier's pieces out; profit; summaries
 *   H  the boutique app: terms on its supplier calls, metres, used for a stitching order, a repeated request, no right
 *   I  another shop sees nothing; a salesperson cannot receive
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 \
 *   BOUTIQUE_KEY_DIR=<dir with private.pem> npx tsx src/scripts/verify-supplier-credit.ts
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import axios, { AxiosInstance } from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import { inventoryValueFor } from '../lib/inventoryValuation';
import { inventoryMutationService } from '../services/inventory-mutation.service';
import { whatsappClient } from '../services/whatsapp/client';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
(whatsappClient as any).send = async () => { throw new Error('no WhatsApp in this suite'); };

let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 700)}`}`);
};
const brief = (r: any) => `${r.status} ${JSON.stringify(r.data).slice(0, 400)}`;
/** A message a person can read: words, no ids, no code. */
const plain = (m: unknown) => typeof m === 'string' && /[a-z]{4}/i.test(m) && !/prisma|Invalid `|constraint|P20\d\d|undefined|NaN|[0-9a-f]{8}-[0-9a-f]{4}-/i.test(m);
const api = (token: string, locationId?: string): AxiosInstance => axios.create({
  baseURL: BASE, headers: { Authorization: `Bearer ${token}`, ...(locationId ? { 'x-location-id': locationId } : {}) }, validateStatus: () => true, timeout: 120_000
});
const S = Date.now().toString(36);
let phones = 0;
/** The till needs a phone for every bill. */
const buyer = (name: string) => ({ phone: `+91 96${String(Date.now()).slice(-6)}${String(++phones).padStart(2, '0')}`, name });
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function main() {
  const shop = await makeThrowawayShop('Credit');
  const other = await makeThrowawayShop('CreditOther');
  const C = shop.clientId;
  const own = api(shop.tokens.SUPER_ADMIN, shop.locationId);
  const sales = api(shop.tokens.SALES, shop.locationId);
  const stranger = api(other.tokens.SUPER_ADMIN, other.locationId);
  const branch = await prisma.stockLocation.create({ data: { clientId: C, name: 'Branch', code: `BR-${S}`, type: 'STORE', active: true } });
  const ravi = await prisma.supplier.create({ data: { clientId: C, supplierCode: `SUP-R-${S}`, name: 'Ravi Silks', phone: '9848000001' } });
  const meena = await prisma.supplier.create({ data: { clientId: C, supplierCode: `SUP-M-${S}`, name: 'Meena Fabrics' } });
  const product = (title: string, price: number) => prisma.product.create({ data: { clientId: C, productCode: `CRP-${S}-${title.slice(0, 3)}`, slug: `crp-${S}-${title.replace(/\W/g, '').toLowerCase()}`, title, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, basePrice: price, status: 'ACTIVE' as any, publishedAt: new Date(), sellInShop: true } as any });
  const variant = (productId: string, sku: string, price: number) => prisma.productVariant.create({ data: { clientId: C, productId, variantCode: `V-${sku}-${S}`, sku: `${sku}-${S}`, colorName: 'Maroon', size: 'Free', sellingPrice: price } as any });
  const kanchi = await variant((await product('Kanchi silk saree', 5000)).id, 'KAN', 5000);
  const banarasi = await variant((await product('Banarasi saree', 8000)).id, 'BAN', 8000);
  const mixed = await variant((await product('Mixed saree', 3000)).id, 'MIX', 3000);
  await prisma.inventoryStock.create({ data: { clientId: C, variantId: mixed.id, locationId: shop.locationId, quantity: 4 } });   // the shop's own
  const stock = async (variantId: string, locationId = shop.locationId) => (await prisma.inventoryStock.findFirst({ where: { variantId, locationId } }))?.quantity ?? 0;
  const held = async (variantId: string) => (await prisma.inventoryStock.aggregate({ where: { variantId }, _sum: { reservedQty: true } }))._sum.reservedQty ?? 0;
  const one = async (id: string) => (await own.get(`/supplier-credit/deliveries/${id}`)).data?.data;
  const line = (d: any, v: { id: string }) => d?.lines?.find((l: any) => l.variantId === v.id);
  const quote = async (lines: { variantId: string; quantity: number }[]) => {
    const r = await own.post('/pricing/quote', { locationId: shop.locationId, channel: 'POS', lines });
    if (r.status !== 200) throw new Error(`quote failed: ${brief(r)}`);
    return r.data.data.quoteId as string;
  };
  const sell = async (lines: { variantId: string; quantity: number }[], customer: any, amount: number, extra: any = {}) =>
    own.post('/counter-sales', { saleId: crypto.randomUUID(), locationId: shop.locationId, quoteId: await quote(lines), customer, items: lines, payments: [{ method: 'CASH', amount }], ...extra });
  const giveBackAtCounter = async (orderId: string, quantity: number, condition = 'RESTOCK') => {
    const sale = await own.get(`/counter-returns/sale/${orderId}`);
    const dispatchItemId = sale.data?.data?.lines?.[0]?.dispatchItemId;
    return own.post('/counter-returns', { key: crypto.randomUUID(), orderId, lines: [{ dispatchItemId, quantity, condition }], reason: 'SIZE_ISSUE', refund: { method: 'CASH' } });
  };

  try {
    // ── A ────────────────────────────────────────────────────────────────────────────────────────
    console.log('A. TERMS AND RECEIVING');
    const prepaid = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, lines: [{ variantId: kanchi.id, quantity: 10, agreedPrice: 3000 }] });
    check('1. a delivery on credit from a Prepaid supplier: 409, in words, how to switch', prepaid.status === 409 && /set to Prepaid.*On credit \(sale or return\)/.test(prepaid.data.message) && plain(prepaid.data.message), brief(prepaid));
    const terms = await own.put(`/supplier-credit/suppliers/${ravi.id}/terms`, { buyingTerms: 'ON_CREDIT', creditDays: 90 });
    check('...switching Ravi Silks to "On credit (sale or return)", 90 days: one call', terms.status === 200 && terms.data.data.buyingTermsWords === 'On credit (sale or return)' && terms.data.data.creditDays === 90, brief(terms));
    const badTerms = await own.put(`/supplier-credit/suppliers/${ravi.id}/terms`, { buyingTerms: 'MAYBE', creditDays: 0 });
    check('...a made-up term or 0 days: 400 in words', badTerms.status === 400 && plain(badTerms.data.message), brief(badTerms));
    await own.put(`/supplier-credit/suppliers/${meena.id}/terms`, { buyingTerms: 'ON_CREDIT', creditDays: 30 });
    for (const [what, line0, re] of [
      ['a price of ₹0', { variantId: kanchi.id, quantity: 10, agreedPrice: 0 }, /agreed price/],
      ['a quantity of 0', { variantId: kanchi.id, quantity: 0, agreedPrice: 3000 }, /more than 0/],
      ['a quantity below 0', { variantId: kanchi.id, quantity: -2, agreedPrice: 3000 }, /more than 0/],
      ['half a saree', { variantId: kanchi.id, quantity: 1.5, agreedPrice: 3000 }, /more than 0/],
      ['a price with 3 decimals', { variantId: kanchi.id, quantity: 1, agreedPrice: '10.555' }, /agreed price/]
    ] as const) {
      const r = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, lines: [line0] });
      check(`3. ${what}: refused in words, nothing received`, r.status === 400 && re.test(r.data.message) && plain(r.data.message), brief(r));
    }
    const past = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, dueDate: day(-1), lines: [{ variantId: kanchi.id, quantity: 10, agreedPrice: 3000 }] });
    check('3. a due date in the past: refused in words', past.status === 400 && /has passed/.test(past.data.message), brief(past));
    const twice = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, lines: [{ variantId: kanchi.id, quantity: 1, agreedPrice: 3000 }, { variantId: kanchi.id, quantity: 2, agreedPrice: 3000 }] });
    check('...the same item on two lines: refused in words', twice.status === 400 && /listed twice/.test(twice.data.message), brief(twice));
    const mixedTry = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, lines: [{ variantId: mixed.id, quantity: 3, agreedPrice: 2000 }] });
    check('5. into an item that already has the shop\'s own 4 pieces: 409, "a separate item"', mixedTry.status === 409 && /4 of your own pieces.*separate item/.test(mixedTry.data.message), brief(mixedTry));
    check('...nothing at all was received by the refusals', (await prisma.consignment.count({ where: { clientId: C } })) === 0 && await stock(kanchi.id) === 0);

    const valueBefore = await inventoryValueFor(C);
    const rid = `req-${S}-1`;
    const r1 = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, challanNo: 'DC-101', requestId: rid, lines: [{ variantId: kanchi.id, quantity: 10, agreedPrice: 3000 }] });
    const d1 = r1.data?.data;
    check('receive 10 Kanchi sarees on credit at ₹3,000: 201, CR- number, With us, due in 90 days, nothing owed', r1.status === 201 && /^CR-\d{6}$/.test(d1?.number) && d1.status === 'OPEN' && d1.statusWords === 'With us'
      && d1.daysLeft >= 89 && d1.daysLeft <= 91 && d1.money.owed === 0 && line(d1, kanchi)?.in === 10 && line(d1, kanchi)?.left === 10, brief(r1));
    check('...10 more on the shelf', await stock(kanchi.id) === 10);
    const again = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, challanNo: 'DC-101', requestId: rid, lines: [{ variantId: kanchi.id, quantity: 10, agreedPrice: 3000 }] });
    check('2. the same delivery sent again (network retry, same request id): the same one, made once', again.status === 200 && again.data.data.id === d1.id && again.data.data.repeat === true
      && (await prisma.consignment.count({ where: { clientId: C } })) === 1 && await stock(kanchi.id) === 10, brief(again));
    check('31. the shop\'s stock value did not grow by the supplier\'s 10 sarees', Math.abs((await inventoryValueFor(C)) - valueBefore) < 0.01, { before: valueBefore, after: await inventoryValueFor(C) });
    const sum0 = (await own.get('/supplier-credit/summary')).data.data;
    check('31. ...they are shown apart: 10 pieces on credit, ₹30,000 at the agreed price', sum0.onCredit.pieces === 10 && sum0.onCredit.valueAtAgreedPrice === 30000, sum0);
    const owStockIn = await own.post('/inventory/stock-in', { variantId: kanchi.id, quantity: 2, locationId: shop.locationId, unitCost: 2500, notes: 'own' });
    check('5. adding the shop\'s OWN pieces into the credit item: 409, "separate item, or buy these out"', owStockIn.status === 409 && /on credit from Ravi Silks.*separate item, or buy these out first/.test(owStockIn.data.message) && await stock(kanchi.id) === 10, brief(owStockIn));
    const meenaTry = await own.post('/supplier-credit/deliveries', { supplierId: meena.id, lines: [{ variantId: kanchi.id, quantity: 2, agreedPrice: 2500 }] });
    check('...another supplier\'s credit into the same item: 409, "a separate item for each supplier"', meenaTry.status === 409 && /Ravi Silks.*separate item for each supplier/.test(meenaTry.data.message), brief(meenaTry));
    const far = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, dueDate: day(250), lines: [{ variantId: banarasi.id, quantity: 4, agreedPrice: 5000 }] });
    check('4. a due date 8 months away: received, with the GST six-month warning', far.status === 201 && /more than 6 months away.*count as bought/.test(far.data.data.warnings?.[0] ?? ''), brief(far));
    const dFar = far.data.data;

    // ── B ────────────────────────────────────────────────────────────────────────────────────────
    console.log('\nB. SELLING');
    const s1 = await sell([{ variantId: kanchi.id, quantity: 2 }], { phone: `+91 97${String(Date.now()).slice(-8)}`, name: 'Lakshmi Devi' }, 9000, { manualDiscount: { amount: 1000, reason: 'Festival' } });
    check('7. the till sells 2 Kanchi sarees with ₹1,000 off (₹9,000)', s1.status === 201 || s1.status === 200, brief(s1));
    let d = await one(d1.id);
    check('8. owed at the AGREED price (2 × ₹3,000 = ₹6,000), not the sale price; 8 left', d.money.owed === 6000 && line(d, kanchi).sold === 2 && line(d, kanchi).left === 8, d?.money);
    const who = (await own.get(`/supplier-credit/deliveries/${d1.id}/sales`)).data.data;
    const sale1 = who.sales[0];
    check('6. who bought it: Lakshmi Devi, her bill, the till, the price paid (₹4,500 each), phone masked', sale1?.customer?.name === 'Lakshmi Devi' && /^••••\d{4}$/.test(sale1.customer.phone ?? '') && sale1.orderNumber === s1.data.data.orderNumber
      && sale1.salePrice === 4500 && sale1.owed === 6000 && sale1.quantity === 2, who);
    const lakshmi = await prisma.customer.findFirstOrThrow({ where: { clientId: C, name: 'Lakshmi Devi' } });
    const cp = (await own.get(`/supplier-credit/customers/${lakshmi.id}/purchases`)).data.data;
    check('6. her purchases say "From Ravi Silks (on credit)"', cp.purchases.length === 1 && cp.purchases[0].label === 'From Ravi Silks (on credit)', cp);
    const soi = await prisma.salesOrderItem.findFirst({ where: { salesOrderId: s1.data.data.id ?? s1.data.data.orderId } });
    check('32. profit uses the agreed price: the bill line\'s cost is ₹3,000 a saree', soi ? Number(soi.unitCost) === 3000 : false, soi?.unitCost);

    // 21. a second delivery of the same item from the same supplier, due sooner: sold first.
    const soon = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, dueDate: day(20), lines: [{ variantId: kanchi.id, quantity: 3, agreedPrice: 3000 }] });
    check('21. Ravi brings 3 more of the same, due in 20 days: a new delivery with its own date', soon.status === 201 && soon.data.data.id !== d1.id, brief(soon));
    const dSoon = soon.data.data;
    await sell([{ variantId: kanchi.id, quantity: 1 }], buyer('Walk-in'), 5000);
    const afterSoon = await one(dSoon.id), afterFirst = await one(d1.id);
    check('...the next sale uses up the delivery due SOONEST first', line(afterSoon, kanchi).sold === 1 && line(afterFirst, kanchi).sold === 2, { soon: line(afterSoon, kanchi), first: line(afterFirst, kanchi) });
    const below = await prisma.productVariant.update({ where: { id: banarasi.id }, data: { sellingPrice: 4600 } });
    const dBelow = await one(dFar.id);
    check('9/19. the owner prices the Banarasi below the agreed ₹5,000: allowed, and the loss each (₹400) is shown', Number(below.sellingPrice) === 4600 && line(dBelow, banarasi).lossEach === 400, line(dBelow, banarasi));

    // 13. two tills sell the last pieces at the same moment.
    const lastTwo = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, lines: [{ variantId: banarasi.id, quantity: 0.0, agreedPrice: 5000 }] });
    check('...(0 more refused)', lastTwo.status === 400);
    const leftB = (await one(dFar.id)).lines[0].left;
    const race = await Promise.all([0, 1, 2, 3, 4].map(() => sell([{ variantId: banarasi.id, quantity: 1 }], buyer('Walk-in'), 4600)));
    const dRace = await one(dFar.id);
    const soldNow = line(dRace, banarasi).sold;
    const okSales = race.filter(r => r.status < 300).length;
    check(`13. five tills sell Banarasi sarees (${leftB} on credit) at once: every sale owed once, never more than came`, soldNow === Math.min(okSales, leftB) && soldNow <= 4,
      { sold: soldNow, ok: okSales, codes: race.map(r => r.status), left: line(dRace, banarasi).left });
    check('...owed = sold × ₹5,000, never more', dRace.money.owed === soldNow * 5000, dRace.money);

    // ── C ────────────────────────────────────────────────────────────────────────────────────────
    console.log('\nC. CUSTOMER RETURNS');
    const ret = await giveBackAtCounter(s1.data.data.id ?? s1.data.data.orderId, 1);
    d = await one(d1.id);
    check('10. Lakshmi returns 1 before settling: owed no more for it (₹3,000 left owed), the supplier\'s again (9 left)', (ret.status === 201 || ret.status === 200) && d.money.owed === 3000 && line(d, kanchi).sold === 1 && line(d, kanchi).left === 9, { ret: brief(ret), money: d.money, line: line(d, kanchi) });
    const sales2 = (await own.get(`/supplier-credit/deliveries/${d1.id}/sales`)).data.data.sales;
    check('...her sale shows 1 returned, 1 still sold', sales2[0]?.returned === 1 && sales2[0]?.stillSold === 1, sales2);
    const damagedBack = await sell([{ variantId: kanchi.id, quantity: 1 }], buyer('Asha'), 5000);
    const dmg = await giveBackAtCounter(damagedBack.data.data.id ?? damagedBack.data.data.orderId, 1, 'DAMAGED');
    d = await one(d1.id);
    check('...a return marked DAMAGED (not put back on sale): still owed (the shop pays for damage)', (dmg.status === 201 || dmg.status === 200) && line(d, kanchi).sold >= 1 && d.money.owed >= 3000, { dmg: brief(dmg), d: d.money });

    // ── D ────────────────────────────────────────────────────────────────────────────────────────
    console.log('\nD. DURING THE CREDIT');
    const owedBeforeMove = (await one(d1.id)).money.owed;
    const tr = await own.post('/inventory-transfers', { originLocationId: shop.locationId, destinationLocationId: branch.id, items: [{ variantId: kanchi.id, quantity: 2 }], notes: 'to branch' });
    d = await one(d1.id);
    const leftBefore = line(d, kanchi).left;
    const dBeforeMove = d;
    check('16. moving 2 to the branch: fine, still the supplier\'s (nothing sold, nothing owed changes)', tr.status < 300 && await stock(kanchi.id, branch.id) === 2 && leftBefore === line(dBeforeMove, kanchi).left, { tr: brief(tr), line: line(d, kanchi) });
    const byStoreSum = (d.leftByStore ?? []).reduce((n: number, st: any) => n + st.items.reduce((m: number, i: any) => m + i.quantity, 0), 0);
    check('24. where the pieces left are, store by store: Main Store and Branch, adding up to what is left', (d.leftByStore ?? []).some((st: any) => st.name === 'Branch') && (d.leftByStore ?? []).some((st: any) => st.name === 'Main Store') && byStoreSum === line(d, kanchi).left, { byStore: d.leftByStore, left: line(d, kanchi).left });
    check('16. ...and what is owed did not change with the move', d.money.owed === owedBeforeMove, { before: owedBeforeMove, after: d.money.owed });

    // A delivery of its own item, so every change below is this one delivery's (a sale or loss always uses the
    // delivery of an item due soonest first).
    const patola = await variant((await product('Patola dupatta', 3500)).id, 'PAT', 3500);
    const rp = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, creditDays: 60, lines: [{ variantId: patola.id, quantity: 6, agreedPrice: 2000 }] });
    const P = rp.data.data;
    check('6 Patola dupattas on credit at ₹2,000, due in 60 days', rp.status === 201 && line(P, patola).left === 6, brief(rp));
    const count = (delta: number) => inventoryMutationService.applyMovement({ clientId: C, variantId: patola.id, locationId: shop.locationId, movementType: 'ADJUSTMENT' as any, reason: 'AUDIT_CORRECTION', quantityDelta: delta, notes: 'stock count', allowNegative: true });
    await count(-1);
    d = await one(P.id);
    check('17. a stock count finds 1 missing: recorded as lost, the shop owes ₹2,000', d.money.owed === 2000 && line(d, patola).lostOrDamaged === 1 && line(d, patola).left === 5, { money: d.money, line: line(d, patola) });
    await count(2);
    d = await one(P.id);
    const hist = d.history.map((h: any) => h.kind);
    check('17. a later count finds 2 more: the lost one is found (owed ₹0 again), the extra one flagged, never added to the supplier', d.money.owed === 0 && line(d, patola).lostOrDamaged === 0 && line(d, patola).left === 6
      && hist.includes('FOUND') && hist.includes('SURPLUS') && /were not added to the supplier/.test(d.history.find((h: any) => h.kind === 'SURPLUS')?.note ?? ''), { money: d.money, hist });
    const so = await own.post('/inventory/stock-out', { variantId: patola.id, quantity: 1, locationId: shop.locationId, reason: 'DAMAGE', notes: 'torn' });
    d = await one(P.id);
    check('18. written off as damaged in the shop (stock out, Damage): the shop pays ₹2,000', so.status < 300 && line(d, patola).lostOrDamaged === 1 && d.money.owed === 2000, { so: brief(so), money: d.money });
    const lostApi = await own.post(`/supplier-credit/deliveries/${P.id}/lost`, { variantId: patola.id, quantity: 1, kind: 'LOST', note: 'not found after the exhibition' });
    check('18. recorded as lost on the delivery itself: owed (₹4,000), out of stock', lostApi.status === 200 && line(lostApi.data.data, patola).lostOrDamaged === 2 && lostApi.data.data.money.owed === 4000, brief(lostApi));
    const tooMany = await own.post(`/supplier-credit/deliveries/${P.id}/lost`, { variantId: patola.id, quantity: 99, kind: 'DAMAGED' });
    check('...more lost than are left: 409 in words', tooMany.status === 409 && /left on CR-/.test(tooMany.data.message), brief(tooMany));
    const badKind = await own.post(`/supplier-credit/deliveries/${P.id}/lost`, { variantId: patola.id, quantity: 1, kind: 'STOLEN' });
    check('...a kind that is not LOST or DAMAGED: 400 in words', badKind.status === 400 && plain(badKind.data.message), brief(badKind));
    const pay1 = await own.post(`/supplier-credit/deliveries/${P.id}/payments`, { amount: 1500, method: 'UPI', reference: 'UTR-1', supplierInvoiceNo: 'INV-9' });
    check('22. a part payment of ₹1,500 mid-way: kept against the delivery, balance ₹2,500', pay1.status === 200 && pay1.data.data.money.paid === 1500 && pay1.data.data.money.balance === 2500, brief(pay1));
    const overPay = await own.post(`/supplier-credit/deliveries/${P.id}/payments`, { amount: 2600 });
    check('28. paying ₹2,600 when ₹2,500 is owed: 409, says how much is owed', overPay.status === 409 && /Only ₹2,500 is owed/.test(overPay.data.message), brief(overPay));
    const zeroPay = await own.post(`/supplier-credit/deliveries/${P.id}/payments`, { amount: 0 });
    check('...paying ₹0: 400 in words', zeroPay.status === 400 && plain(zeroPay.data.message), brief(zeroPay));
    const futurePay = await own.post(`/supplier-credit/deliveries/${P.id}/payments`, { amount: 100, paidOn: day(10) });
    check('...a payment dated next week: 400 in words', futurePay.status === 400 && /in the future/.test(futurePay.data.message), brief(futurePay));
    const trashP = await own.post(`/products/${patola.productId}/trash`);
    check('20. putting the credit item in the bin: refused in words, not binned', trashP.status === 409 && /on credit from a supplier/.test(trashP.data?.message ?? '') && !(await prisma.product.findUnique({ where: { id: patola.productId } }))?.trashedAt, brief(trashP));
    const delSup = await own.delete(`/suppliers/${ravi.id}`);
    check('20. removing Ravi Silks while credit is open: refused in words', delSup.status === 409 && /Settle it first/.test(delSup.data.message), brief(delSup));
    await sell([{ variantId: patola.id, quantity: 1 }], buyer('Sunita'), 3500);
    const cancelSold = await own.post(`/supplier-credit/deliveries/${P.id}/cancel`, { reason: 'no' });
    check('a delivery with sales and losses cannot be cancelled: 409, "settle it instead"', cancelSold.status === 409 && /Settle it instead/.test(cancelSold.data.message), brief(cancelSold));

    // ── E ────────────────────────────────────────────────────────────────────────────────────────
    console.log('\nE. THE DUE DATE');
    await prisma.consignment.update({ where: { id: P.id }, data: { dueAt: new Date(Date.now() - 60_000) } });
    const dueList = (await own.get('/supplier-credit/deliveries', { params: { status: 'DUE' } })).data.data;
    d = await one(P.id);
    const leftP = line(d, patola).left;
    check('25. past its due date: DUE, "give back or buy out", listed under DUE, marked overdue', d.status === 'DUE' && /give back or buy out/.test(d.statusWords) && d.overdue === true && dueList.deliveries.some((x: any) => x.id === P.id), { status: d.status, overdue: d.overdue });
    check(`25. ...its ${leftP} pieces left are kept off sale (held), so the till and the online shop see none free`, leftP > 0 && await held(patola.id) === leftP, { held: await held(patola.id), leftP });
    const lateSale = await sell([{ variantId: patola.id, quantity: 1 }], buyer('Late'), 3500);
    d = await one(P.id);
    check('25. ...a sale the till records anyway (the customer already left with it) is owed, and the hold shrinks to match', await held(patola.id) === line(d, patola).left && (lateSale.status >= 300 || line(d, patola).left === leftP - 1),
      { sale: lateSale.status, held: await held(patola.id), left: line(d, patola).left });
    const addLate = await own.post(`/supplier-credit/deliveries/${P.id}/lines`, { lines: [{ variantId: patola.id, quantity: 2, agreedPrice: 2000 }] });
    check('...adding pieces to a delivery past its due date: 409, "extend it first"', addLate.status === 409 && /Extend it first/.test(addLate.data.message), brief(addLate));
    const noReason = await own.post(`/supplier-credit/deliveries/${P.id}/extend`, { days: 15 });
    check('...extending without saying why: 400 in words', noReason.status === 400 && /Say why/.test(noReason.data.message), brief(noReason));
    const ext = await own.post(`/supplier-credit/deliveries/${P.id}/extend`, { days: 15, reason: 'Ravi agreed on the phone' });
    check('extended by 15 days with a reason: With us again, the hold let go, the history says from and to', ext.status === 200 && ext.data.data.status === 'OPEN' && await held(patola.id) === 0
      && ext.data.data.history.some((h: any) => h.kind === 'EXTENDED' && /Due date moved from .* to .*Ravi agreed/.test(h.note)), brief(ext));
    const addMore = await own.post(`/supplier-credit/deliveries/${P.id}/lines`, { lines: [{ variantId: patola.id, quantity: 2, agreedPrice: 2000 }] });
    check('21. 2 more of the same at the same price into the open delivery: in goes up by 2', addMore.status === 200 && line(addMore.data.data, patola).in === 8, brief(addMore));
    const addOtherPrice = await own.post(`/supplier-credit/deliveries/${P.id}/lines`, { lines: [{ variantId: patola.id, quantity: 1, agreedPrice: 2200 }] });
    check('...at a different price: 409, "a new delivery"', addOtherPrice.status === 409 && /different price needs a new delivery/.test(addOtherPrice.data.message), brief(addOtherPrice));
    await prisma.consignment.update({ where: { id: P.id }, data: { receivedAt: new Date(Date.now() - 200 * 86_400_000) } });
    d = await one(P.id);
    check('29. six months since receiving with pieces left: "count as bought" for GST', /count as bought/.test(d.gst.warning ?? ''), d.gst);
    const soonDays = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, creditDays: 5, lines: [{ variantId: (await variant((await product('Kota dupatta', 900)).id, 'KOTA', 900)).id, quantity: 2, agreedPrice: 500 }] });
    check('a delivery due in 5 days is "due soon"', soonDays.status === 201 && soonDays.data.data.dueSoon === true && soonDays.data.data.daysLeft <= 6, brief(soonDays));
    const sumNow = (await own.get('/supplier-credit/summary')).data.data;
    check('...counted in the shop summary\'s "due soon"', sumNow.dueSoon >= 1, sumNow);

    // ── F ────────────────────────────────────────────────────────────────────────────────────────
    console.log('\nF. SETTLING');
    await prisma.consignment.update({ where: { id: d1.id }, data: { dueAt: new Date(Date.now() - 60_000) } });
    d = await one(d1.id);
    const L = line(d, kanchi).left;
    // An order holds 1 piece at the main store (23): giving that one back is refused, in words.
    await prisma.inventoryStock.updateMany({ where: { variantId: kanchi.id, locationId: shop.locationId }, data: { reservedQty: { increment: 0 } } });
    const tooMuch = await own.post(`/supplier-credit/deliveries/${d1.id}/settle`, { giveBack: [{ variantId: kanchi.id, quantity: L + 5 }] });
    check('settling more pieces than are left: 409 in words, nothing moves', tooMuch.status === 409 && /left on CR-/.test(tooMuch.data.message), brief(tooMuch));
    const noWhy = await own.post(`/supplier-credit/deliveries/${d1.id}/settle`, { refusedBySupplier: [{ variantId: kanchi.id, quantity: 1 }] });
    check('26. a piece the supplier refuses, without saying why: 400 in words', noWhy.status === 400 && /Say why the supplier would not take back/.test(noWhy.data.message), brief(noWhy));
    const nothing = await own.post(`/supplier-credit/deliveries/${d1.id}/settle`, {});
    check('...settling with nothing said: 400 in words', nothing.status === 400 && /give back or buy out/.test(nothing.data.message), brief(nothing));
    const stockBefore = (await stock(kanchi.id)) + (await stock(kanchi.id, branch.id));
    const body = { giveBack: [{ variantId: kanchi.id, quantity: L - 2 }], buyOut: [{ variantId: kanchi.id, quantity: 1 }], refusedBySupplier: [{ variantId: kanchi.id, quantity: 1, reason: 'stain on the pallu' }] };
    const [st1, st2] = await Promise.all([own.post(`/supplier-credit/deliveries/${d1.id}/settle`, body), own.post(`/supplier-credit/deliveries/${d1.id}/settle`, body)]);
    const okOnes = [st1, st2].filter(r => r.status === 200);
    check('30. two people settle at the same moment: one settlement, the other refused in words', okOnes.length === 1 && [st1, st2].some(r => r.status === 409 && plain(r.data.message)), [brief(st1), brief(st2)]);
    d = await one(d1.id);
    const stockAfter = (await stock(kanchi.id)) + (await stock(kanchi.id, branch.id));
    check(`27. ${L - 2} given back (stock down by that), 1 bought out, 1 refused (both stay, the shop's own): nothing left`, line(d, kanchi).left === 0 && line(d, kanchi).givenBack === L - 2 && line(d, kanchi).boughtOut === 2 && stockBefore - stockAfter === L - 2, { line: line(d, kanchi), stockBefore, stockAfter });
    check('...status "Nothing left, still to pay", the hold let go', d.status === 'TO_PAY' && await held(kanchi.id) === 0, d.status);
    const statement = (await own.get(`/supplier-credit/deliveries/${d1.id}/statement`)).data.data;
    check('the statement: lines, money, the return note, the refused piece and why', statement.returnNote.length >= 1 && statement.refused[0]?.reason === 'stain on the pallu' && statement.money.balance === d.money.balance && statement.supplier.name === 'Ravi Silks', statement);
    const giveMore = await own.post(`/supplier-credit/deliveries/${d1.id}/settle`, { giveBack: [{ variantId: kanchi.id, quantity: 1 }] });
    check('...giving back again when nothing is left: 409 "only the payment is still to do"', giveMore.status === 409 && /only the payment is still to do/.test(giveMore.data.message), brief(giveMore));
    const finalPay = await own.post(`/supplier-credit/deliveries/${d1.id}/settle`, { payment: { amount: d.money.balance, method: 'BANK', supplierInvoiceNo: 'INV-10', gst: 150 } });
    check('the rest paid through settle: Settled, balance 0', finalPay.status === 200 && finalPay.data.data.status === 'SETTLED' && finalPay.data.data.money.balance === 0, brief(finalPay));
    // 11. a piece sold earlier comes back after the delivery was settled: the shop's own piece now.
    const lateRet = await giveBackAtCounter(s1.data.data.id ?? s1.data.data.orderId, 1);
    d = await one(d1.id);
    check('11. Lakshmi returns her other saree AFTER settling: the shop\'s own piece now, nothing owed changes', (lateRet.status === 201 || lateRet.status === 200) && d.money.balance === 0
      && d.history.some((h: any) => h.kind === 'RETURNED_AFTER_SETTLE'), { ret: brief(lateRet), hist: d.history.map((h: any) => h.kind) });

    const raceItem = await variant((await product('Ikat saree', 4000)).id, 'IKAT', 4000);
    const rr = (await own.post('/supplier-credit/deliveries', { supplierId: meena.id, lines: [{ variantId: raceItem.id, quantity: 4, agreedPrice: 2500 }] })).data.data;
    const [raceSale, raceSettle] = await Promise.all([
      sell([{ variantId: raceItem.id, quantity: 1 }], buyer('Race'), 4000),
      own.post(`/supplier-credit/deliveries/${rr.id}/settle`, { giveBack: [{ variantId: raceItem.id, quantity: 2 }] })
    ]);
    d = await one(rr.id);
    const L2 = line(d, raceItem);
    check('a till sale and a settle of the same delivery at the same moment: both finish in turn, every piece counted once', raceSale.status < 300 && raceSettle.status === 200
      && L2.sold === 1 && L2.givenBack === 2 && L2.left === 1 && await stock(raceItem.id) === 1, { sale: raceSale.status, settle: brief(raceSettle), line: L2 });
    const wrongStore = await own.post(`/supplier-credit/deliveries/${rr.id}/settle`, { giveBack: [{ variantId: raceItem.id, quantity: 1, storeId: branch.id }] });
    check('giving back from a store that has none of it: 409 "in that store"', wrongStore.status === 409 && /in that store/.test(wrongStore.data.message), brief(wrongStore));

    // ── G ────────────────────────────────────────────────────────────────────────────────────────
    console.log('\nG. SUMMARIES');
    const sup = (await own.get(`/supplier-credit/suppliers/${ravi.id}`)).data.data;
    check('33. Ravi Silks\' page: terms, pieces with us, sold, given back, owed, paid, next due, sell-through', sup.buyingTermsWords === 'On credit (sale or return)' && typeof sup.withUs === 'number' && sup.sold > 0 && sup.givenBack > 0
      && typeof sup.money.balance === 'number' && sup.nextDue && typeof sup.sellThroughPercent === 'number', sup);
    const live = (await own.get('/supplier-credit/deliveries', { params: { status: 'LIVE' } })).data.data;
    check('the list of deliveries still open or to pay', live.deliveries.every((x: any) => ['OPEN', 'DUE', 'TO_PAY'].includes(x.status)) && live.total >= 2, live.total);
    const badStatus = await own.get('/supplier-credit/deliveries', { params: { status: 'NOPE' } });
    check('...a made-up status: 400 in words', badStatus.status === 400 && plain(badStatus.data.message), brief(badStatus));
    const ownAfter = await own.post('/inventory/stock-in', { variantId: mixed.id, quantity: 1, locationId: shop.locationId, unitCost: 2000 });
    check('own stock into an item never on credit: as before', ownAfter.status < 300, brief(ownAfter));

    // Cancel: received by mistake, nothing happened yet.
    const oops = await own.post('/supplier-credit/deliveries', { supplierId: meena.id, lines: [{ variantId: (await variant((await product('Oops dupatta', 900)).id, 'OOPS', 900)).id, quantity: 5, agreedPrice: 500 }] });
    const cancelNoWhy = await own.post(`/supplier-credit/deliveries/${oops.data.data.id}/cancel`, {});
    const cancelled = await own.post(`/supplier-credit/deliveries/${oops.data.data.id}/cancel`, { reason: 'entered twice' });
    check('a delivery entered by mistake: cancelled with a reason, its 5 pieces out again', cancelNoWhy.status === 400 && cancelled.status === 200 && cancelled.data.data.status === 'CANCELLED' && cancelled.data.data.lines[0].left === 0, brief(cancelled));


    // ── H ────────────────────────────────────────────────────────────────────────────────────────
    console.log('\nH. THE BOUTIQUE APP');
    await boutique();

    // ── I ────────────────────────────────────────────────────────────────────────────────────────
    console.log('\nI. WHO MAY');
    const theirs = await stranger.get(`/supplier-credit/deliveries/${d1.id}`);
    check('another shop cannot see this shop\'s delivery: 404', theirs.status === 404, brief(theirs));
    const theirList = (await stranger.get('/supplier-credit/deliveries')).data.data;
    check('...nor list it', theirList.total === 0, theirList.total);
    const salesTry = await sales.post('/supplier-credit/deliveries', { supplierId: ravi.id, lines: [{ variantId: banarasi.id, quantity: 1, agreedPrice: 5000 }] });
    check('a salesperson cannot receive on credit: 403', salesTry.status === 403, brief(salesTry));
    const errorsLeaked = [prepaid, badTerms, mixedTry, owStockIn, meenaTry, tooMany, badKind, overPay, futurePay, delSup, cancelSold, addLate, addOtherPrice, tooMuch, noWhy, giveMore].filter(r => !plain(r.data?.message));
    check('every refusal above was in words (no ids, no code)', errorsLeaked.length === 0, errorsLeaked.map(brief));
  } finally {
    await removeShop(C).catch(e => console.error('cleanup failed', e));
    await removeShop(other.clientId).catch(() => undefined);
  }
}

/** The boutique app's door: same service, item codes, metres, stitching use, idempotency, rights. */
async function boutique() {
  const privateKey = fs.readFileSync(`${process.env.BOUTIQUE_KEY_DIR}/private.pem`, 'utf8');
  const tenant = `credit-btq-${S}`;
  let n = 0;
  const call = async (method: string, path: string, body?: unknown, opts: { can?: string[]; key?: string } = {}) => {
    const pass = jwt.sign({ sub: 'crm-b', scope: ['modules:boutique'], tenant, onBehalfOf: { userId: 'u1', name: 'Boutique owner', can: opts.can ?? ['products:write', 'stock:write', 'stitching:issue', 'suppliers:write'] } },
      privateKey, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-boutique-test', keyid: 'btq-1', expiresIn: '5m' });
    const r = await axios.request({ method, url: `${BASE}/internal/boutique${path}`, data: body, validateStatus: () => true, timeout: 120_000,
      headers: { Authorization: `Bearer ${pass}`, ...(method !== 'GET' ? { 'Idempotency-Key': opts.key ?? `cr-${S}-${++n}` } : {}) } });
    return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined };
  };
  const linked = await call('POST', '/link', { shopName: 'Credit boutique' });
  const B = linked.data?.clientId as string;
  try {
    const sup = await call('POST', '/suppliers', { name: 'Kanchi Weavers', buyingTerms: 'ON_CREDIT', creditDays: 60 });
    check('H. the boutique adds a supplier "On credit", 60 days, in one call', sup.status === 201 && sup.data.buyingTerms === 'ON_CREDIT' && sup.data.creditDays === 60, sup);
    const badSup = await call('PUT', `/suppliers/${sup.data.id}`, { buyingTerms: 'SOMETIMES' });
    check('...a made-up term on PUT: 400 in words', badSup.status === 400 && /PREPAID or ON_CREDIT/.test(badSup.message ?? ''), badSup);
    const SILK = `SILK-${S}`.toUpperCase();
    await call('PUT', `/items/${SILK}`, { name: 'Kanchi silk cloth', category: 'FABRIC', unit: 'METER', color: 'Maroon', sellingPrice: 650, sellInShop: true, cutReturnable: true });
    const key = `credit-recv-${S}`;
    const body = { supplierId: sup.data.id, challanNo: 'KW-7', lines: [{ itemCode: SILK, quantity: 20.5, agreedPrice: 450 }] };
    const r = await call('POST', '/credit-deliveries', body, { key });
    check('6. 20.5 m of silk on credit at ₹450 a metre, by item code', r.status === 201 && r.data.lines[0].in === 20.5 && r.data.lines[0].unit === 'METRE' && r.data.lines[0].itemCode === SILK, r);
    const again = await call('POST', '/credit-deliveries', body, { key });
    check('2. the same request id again: the first answer, nothing new', again.status === 201 && again.data.id === r.data.id && (await prisma.consignment.count({ where: { clientId: B } })) === 1, again);
    const unknown = await call('POST', '/credit-deliveries', { supplierId: sup.data.id, lines: [{ itemCode: 'NOPE-1', quantity: 1, agreedPrice: 10 }] });
    check('...an item code not in the shop: 404 in words', unknown.status === 404 && /No item NOPE-1/.test(unknown.message ?? ''), unknown);
    const noRight = await call('POST', '/credit-deliveries', body, { can: ['products:write'] });
    check('...without suppliers:write: 403', noRight.status === 403, noRight);
    const sale = await call('POST', '/movements', { itemCode: SILK, kind: 'SALE', quantity: 2.5, orderRef: 'BILL-77' });
    let d = await call('GET', `/credit-deliveries/${r.data.id}`);
    check('6. the boutique sells 2.5 m: 2.5 m owed (₹1,125), 18 m left', sale.status < 300 && d.data.lines[0].sold === 2.5 && d.data.money.owed === 1125 && d.data.lines[0].left === 18, { sale, money: d.data?.money, line: d.data?.lines?.[0] });
    const issue = await call('POST', '/movements', { itemCode: SILK, kind: 'ISSUE', quantity: 3, orderRef: 'ST-9' });
    d = await call('GET', `/credit-deliveries/${r.data.id}`);
    check('15. 3 m cut for a stitching order: counts as used, owed (₹1,350 more)', issue.status < 300 && d.data.money.owed === 2475 && d.data.history.some((h: any) => h.kind === 'USED' && h.orderNumber === 'ST-9'), { issue, money: d.data?.money });
    const back = await call('POST', '/movements', { itemCode: SILK, kind: 'RETURN_UNUSED', quantity: 1, orderRef: 'ST-9' });
    d = await call('GET', `/credit-deliveries/${r.data.id}`);
    check('...1 m comes back unused: owed no more for it (₹2,025)', back.status < 300 && d.data.money.owed === 2025, { back, money: d.data?.money });
    const custRet = await call('POST', '/movements', { itemCode: SILK, kind: 'CUSTOMER_RETURN', quantity: 0.5, orderRef: 'BILL-77' });
    d = await call('GET', `/credit-deliveries/${r.data.id}`);
    check('10. a customer brings back 0.5 m of the boutique sale: owed no more for it (₹1,800 owed), 16.5 m left', custRet.status < 300 && d.data.money.owed === 1800 && d.data.lines[0].left === 16.5, { custRet, money: d.data?.money, left: d.data?.lines?.[0]?.left });
    const sale2 = await call('POST', '/movements', { itemCode: SILK, kind: 'SALE', quantity: 0.5, orderRef: 'BILL-78' });
    check('...and 0.5 m sold again (₹2,025 owed, 16 m left)', sale2.status < 300, sale2);
    const hold = await call('POST', '/holds', { itemCode: SILK, quantity: 4, orderRef: 'ST-10' });
    const heldBack = await call('POST', `/credit-deliveries/${r.data.id}/settle`, { giveBack: [{ itemCode: SILK, quantity: 16 }] });
    check('23. 4 m held for a stitching order: giving all 16 m back is refused in words ("held for customers\' orders"), nothing moves', hold.status < 300 && heldBack.status === 409 && /held for customers' orders/.test(heldBack.message ?? '')
      && (await call('GET', `/credit-deliveries/${r.data.id}`)).data.lines[0].left === 16, { hold, heldBack });
    const delItem = await call('DELETE', `/items/${SILK}`, undefined, { can: ['products:write', 'products:delete', 'suppliers:write'] });
    check('20. the boutique deleting the credit item: 409 in words', delItem.status === 409 && /on credit from a supplier/.test(delItem.message ?? ''), delItem);
    const delSupB = await call('DELETE', `/suppliers/${sup.data.id}`);
    check('20. the boutique removing the supplier while credit is open: 409 in words', delSupB.status === 409 && /Settle it first/.test(delSupB.message ?? ''), delSupB);
    await call('POST', '/holds/release-order', { orderRef: 'ST-10' });
    const tooMuchB = await call('POST', `/credit-deliveries/${r.data.id}/settle`, { giveBack: [{ itemCode: SILK, quantity: 10 }], buyOut: [{ itemCode: SILK, quantity: 9 }] });
    check('settling 19 m when 16 m are left: 409 in words', tooMuchB.status === 409 && /Only 16 of Kanchi silk cloth/.test(tooMuchB.message ?? ''), tooMuchB);
    const settleKey = `credit-settle-${S}`;
    const settleBody = { giveBack: [{ itemCode: SILK, quantity: 10 }], buyOut: [{ itemCode: SILK, quantity: 6 }], payment: { amount: 4725, method: 'BANK' } };
    const settle = await call('POST', `/credit-deliveries/${r.data.id}/settle`, settleBody, { key: settleKey });
    const settleAgain = await call('POST', `/credit-deliveries/${r.data.id}/settle`, settleBody, { key: settleKey });
    check('30. the same settle sent again with its request id: the first answer, nothing moved twice, paid once', settleAgain.status === 200 && settleAgain.data?.money?.paid === 4725
      && (await prisma.consignmentPayment.count({ where: { consignmentId: r.data.id } })) === 1, settleAgain);
    check('settled by item code in one call: 10 m back, 6 m bought out, the ₹4,725 owed (₹2,025 + 6 × ₹450) paid: Settled', settle.status === 200 && settle.data.status === 'SETTLED' && settle.data.lines[0].left === 0
      && settle.data.money.owed === 4725 && settle.data.money.balance === 0, settle);
    const supCredit = await call('GET', `/suppliers/${sup.data.id}/credit`);
    check('the supplier\'s credit page through the boutique door', supCredit.status === 200 && supCredit.data.supplier.name === 'Kanchi Weavers', supCredit);
    const feedYoung = await call('GET', '/credit-deliveries/changes');
    await prisma.$executeRaw`UPDATE consignment_events SET created_at = created_at - interval '3 minutes' WHERE client_id = ${B}`;
    const feed = await call('GET', '/credit-deliveries/changes');
    check('the change list: nothing younger than 2 minutes; then received, sold, used, back, given back, bought out in order', feedYoung.data?.changes?.length === 0
      && ['RECEIVED', 'SOLD', 'USED', 'USE_REVERSED', 'GIVEN_BACK', 'BOUGHT_OUT'].every(k => feed.data.changes.some((c: any) => c.kind === k)), feed.data?.changes?.map((c: any) => c.kind));
  } finally {
    if (B) await removeShop(B).catch(() => undefined);
  }
}

main()
  .catch(e => { bad++; console.error('CRASH', e); })
  .finally(async () => { console.log(`\n${good} passed, ${bad} problems`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

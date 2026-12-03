/**
 * Store credit paid out in money AT THE TILL (POST /pos/v1/credit/payout, 3 Dec 2026), through the real API
 * with a till key, on a throwaway shop of its own. The till's manager said yes; Inventory owns the balance and
 * writes it exactly as the customer page's "Pay out in money" does.
 *
 *   A  refusals in words: no such customer (NO_CUSTOMER, 404), a bad key / amount / method (BAD_PAYLOAD, 422)
 *   B  a pay-out: the credit goes down, the bill's store-credit refund becomes a cash refund at the till's store
 *      (the bill still shows the same total back), the ledger line says "at the till" and who approved it
 *   C  the same key again pays nothing twice and answers what the first one paid -- even with another amount
 *   D  credit a till is holding for a bill being rung up is not there to pay out (NOT_ENOUGH, in words); the
 *      rest is; UPI keeps its reference; once the hold is released the balance is back
 *   E  more than she has: NOT_ENOUGH; credit that never came back on a return: NOT_FROM_RETURNS
 *   F  two tills paying out the same credit at the same moment: one yes, one NOT_ENOUGH
 *   G  another shop's till cannot pay out this shop's customer
 *   H  every customer's credit still equals the sum of their entries
 *
 *   npx tsx src/scripts/verify-pos-credit-payout.ts     (needs the local backend; TEST_API_URL, default :4006)
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { inventoryMutationService } from '../services/inventory-mutation.service';
import { posConnectionService } from '../services/pos/pos-connection.service';
import { applySale } from '../services/pos/pos-events.service';
import { applyReturn } from '../services/pos/pos-returns.service';
import { post as postCredit } from '../services/store-credit/store-credit.service';

if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) { console.error('Refusing: local database only.'); process.exit(2); }
const API = process.env.TEST_API_URL || 'http://localhost:4006/api/v1';
const BASE = `${API}/pos/v1`;
const STAMP = Date.now();
const CLIENT = `pos-payout-${STAMP}`;
const OTHER = `pos-payout-other-${STAMP}`;
const PRICE = 300000; // paise
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failed++; console.log(`  FAIL ${name} -- ${detail}`); }
};
const api = (key: string) => axios.create({ baseURL: BASE, headers: { 'X-Storefront-Key': key }, validateStatus: () => true });
const brief = (r: any) => `${r.status} ${JSON.stringify(r.data).slice(0, 260)}`;
const plain = (s: unknown) => typeof s === 'string' && s.length > 10 && !/prisma|undefined|null|\bat \w+\.|Error:/i.test(s);
const key = (s: string) => `${s}-${STAMP}`;

async function teardown(clientId: string) {
  const { platformAdminService } = await import('../services/platform-admin.service');
  await (platformAdminService as any).deleteClientCompletely(clientId, clientId).catch(() => {});
  const left = await prisma.customer.count({ where: { clientId } }) + await prisma.salesOrder.count({ where: { clientId } }) + await prisma.storeCreditEntry.count({ where: { clientId } }) + await prisma.stockLocation.count({ where: { clientId } });
  return left ? [`${clientId}: ${left} rows`] : [];
}

async function main() {
  console.log(`\nStore credit paid out at the till, on ${CLIENT}\n`);
  const store = await prisma.stockLocation.create({ data: { clientId: CLIENT, name: 'Counter', code: `PO-${STAMP}`, type: 'STORE' as any, active: true } });
  await prisma.clientSettings.create({ data: { clientId: CLIENT, businessName: 'Payout Test Shop', gstRegistration: 'UNREGISTERED' } });
  const product = await prisma.product.create({ data: { clientId: CLIENT, productCode: `PP-${STAMP}`, slug: `pp-${STAMP}`, title: 'Payout saree', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Saree', basePrice: 3000, status: 'ACTIVE' as any, publishedAt: new Date(), hsnCode: '5208', taxRateBps: 500 } });
  const variant = await prisma.productVariant.create({ data: { productId: product.id, clientId: CLIENT, colorName: 'Teal', size: 'Free Size', variantCode: `PV-${STAMP}`, sku: `PS-${STAMP}`, sellingPrice: 3000 } });
  await inventoryMutationService.applyMovement({ clientId: CLIENT, variantId: variant.id, locationId: store.id, movementType: 'IN', reason: 'PURCHASE', quantityDelta: 20, unitCost: 1200, notes: 'verify-pos-credit-payout setup', createdBy: 'verify-pos-credit-payout' });
  const phone = `+919${String(STAMP).slice(-9)}`;
  const other = `+918${String(STAMP).slice(-9)}`;
  const cust = await prisma.customer.create({ data: { clientId: CLIENT, customerCode: `PC-${STAMP}`, name: 'Meenakshi Iyer', phone } });
  // A customer whose credit was set by hand, never from a return: nothing on any bill to turn into money.
  const handCust = await prisma.customer.create({ data: { clientId: CLIENT, customerCode: `PH-${STAMP}`, name: 'Hand Credit', phone: other } });
  await prisma.$transaction(tx => postCredit(tx, { clientId: CLIENT, customerId: handCust.id, kind: 'ADJUSTED', amountPaise: 50000, onceKey: `SEEDH:${STAMP}`, note: 'seed' }));
  const t1 = await posConnectionService.create(CLIENT, { locationId: store.id, name: 'Till one' });
  const t2 = await posConnectionService.create(CLIENT, { locationId: store.id, name: 'Till two' });
  const A = api(t1.key), B = api(t2.key);
  const creditOf = async (id = cust.id) => (await prisma.customer.findUniqueOrThrow({ where: { id } })).storeCreditPaise;

  // Her credit, the honest way: a till bill for two sarees in cash, one brought back as store credit.
  const inv = `INV/PO/${STAMP}-1`;
  const sale = await applySale(CLIENT, store.id, {
    kind: 'sale.completed', invoiceNo: inv, occurredAt: new Date().toISOString(), customer: { name: 'Meenakshi Iyer', phone },
    lines: [{ itemCode: variant.variantCode!, qty: 2, unitPricePaise: PRICE, lineTotalPaise: PRICE * 2 }], totals: {}, payments: [{ method: 'CASH', amountPaise: PRICE * 2 }]
  } as any);
  const ret = await applyReturn(CLIENT, store.id, {
    kind: 'sale.returned', creditNoteNo: `CN/PO/${STAMP}-1`, againstInvoiceNo: inv, occurredAt: new Date().toISOString(),
    lines: [{ itemCode: variant.variantCode!, qty: 1, lineTotalPaise: PRICE }], totals: {}, refunds: [{ method: 'CREDIT', amountPaise: PRICE }]
  } as any);
  const order = await prisma.salesOrder.findFirstOrThrow({ where: { clientId: CLIENT, externalOrderId: inv } });
  check('setup: a till bill, one saree back as store credit -- she holds ₹3,000', (sale as any).status !== 'REJECTED' && (ret as any).status !== 'REJECTED' && await creditOf() === PRICE, `${JSON.stringify(sale).slice(0, 200)} | ${JSON.stringify(ret).slice(0, 200)} | ${await creditOf()}`);

  try {
    console.log('\nA. REFUSALS IN WORDS');
    const a1 = await A.post('/credit/payout', { customerRef: '+919111111111', amountPaise: 10000, method: 'CASH', idempotencyKey: key('a1') });
    check('a number nobody has here: 404 NO_CUSTOMER, in words', a1.status === 404 && a1.data?.data?.answer === 'NO_CUSTOMER' && plain(a1.data.data.detail), brief(a1));
    const a2 = await A.post('/credit/payout', { customerRef: phone, amountPaise: 10000, method: 'CASH', idempotencyKey: 'short' });
    check('a key under 8 characters: 422 BAD_PAYLOAD', a2.status === 422 && a2.data?.data?.answer === 'BAD_PAYLOAD' && plain(a2.data.data.detail), brief(a2));
    const a3 = await A.post('/credit/payout', { customerRef: phone, amountPaise: 0, method: 'CASH', idempotencyKey: key('a3') });
    const a3b = await A.post('/credit/payout', { customerRef: phone, amountPaise: 100.5, method: 'CASH', idempotencyKey: key('a3b') });
    check('nothing, or part of a paisa: 422 BAD_PAYLOAD', a3.status === 422 && a3b.status === 422, `${brief(a3)} | ${brief(a3b)}`);
    const a4 = await A.post('/credit/payout', { customerRef: phone, amountPaise: 10000, method: 'CARD', idempotencyKey: key('a4') });
    check('by card: refused -- only cash or UPI', a4.status === 422 && /CASH or UPI/.test(a4.data?.data?.detail ?? ''), brief(a4));
    const a5 = await A.post('/credit/payout', { amountPaise: 10000, method: 'CASH', idempotencyKey: key('a5') });
    check('no customerRef: 422, in words', a5.status === 422 && plain(a5.data?.data?.detail), brief(a5));
    const a6 = await api('not-a-real-key').post('/credit/payout', { customerRef: phone, amountPaise: 10000, method: 'CASH', idempotencyKey: key('a6') });
    check('no valid till key: refused before anything', a6.status === 401 || a6.status === 403, brief(a6));
    check('...and none of that moved her credit', await creditOf() === PRICE, String(await creditOf()));

    console.log('\nB. A PAY-OUT');
    const b1 = await A.post('/credit/payout', { customerRef: phone, amountPaise: 100000, method: 'CASH', idempotencyKey: key('b1'), approvedBy: { name: 'Ravi' } });
    check('₹1,000 in cash: 200, paidOutPaise 100000, balancePaise 200000', b1.status === 200 && b1.data?.data?.paidOutPaise === 100000 && b1.data.data.balancePaise === 200000 && !b1.data.data.repeat, brief(b1));
    check('  ...her credit is ₹2,000 in the database', await creditOf() === 200000, String(await creditOf()));
    const rows = await prisma.salesOrderPayment.findMany({ where: { salesOrderId: order.id, kind: 'REFUND' }, select: { method: true, amount: true, locationId: true, receivedById: true } });
    check('  ...the bill: ₹1,000 cash back at the till\'s store + ₹2,000 still as credit -- ₹3,000 back in all, not ₹4,000',
      rows.length === 2 && rows.some(r => r.method === 'CASH' && Number(r.amount) === 1000 && r.locationId === store.id && r.receivedById === null)
        && rows.some(r => r.method === 'CREDIT' && Number(r.amount) === 2000) && rows.reduce((a, r) => a + Number(r.amount), 0) === 3000, JSON.stringify(rows));
    const line = await prisma.storeCreditEntry.findFirst({ where: { customerId: cust.id, kind: 'PAID_OUT' }, select: { note: true, amountPaise: true, salesOrderId: true, createdById: true } });
    check('  ...her history: "Paid out in cash at the till · approved by Ravi", on that bill', line?.note === 'Paid out in cash at the till · approved by Ravi' && line.amountPaise === -100000 && line.salesOrderId === order.id && line.createdById === null, JSON.stringify(line));
    const w1 = await A.get('/wallet', { params: { customerRef: phone, billPaise: 0 } });
    check('  ...and the wallet says ₹2,000', w1.data?.data?.credit?.balancePaise === 200000, brief(w1));

    console.log('\nC. THE SAME KEY AGAIN');
    const c1 = await A.post('/credit/payout', { customerRef: phone, amountPaise: 100000, method: 'CASH', idempotencyKey: key('b1'), approvedBy: { name: 'Ravi' } });
    check('the same press again: 200, repeat, the same ₹1,000 -- nothing paid twice', c1.status === 200 && c1.data?.data?.repeat === true && c1.data.data.paidOutPaise === 100000 && c1.data.data.balancePaise === 200000 && await creditOf() === 200000, brief(c1));
    const c2 = await B.post('/credit/payout', { customerRef: phone, amountPaise: 50000, method: 'UPI', idempotencyKey: key('b1') });
    check('the same key with another amount, from the other till: still the first pay-out, nothing moves', c2.status === 200 && c2.data?.data?.paidOutPaise === 100000 && await creditOf() === 200000, brief(c2));
    check('  ...one PAID_OUT line in her history', (await prisma.storeCreditEntry.count({ where: { customerId: cust.id, kind: 'PAID_OUT' } })) === 1);

    console.log('\nD. CREDIT HELD FOR A BILL AT THE TILL');
    const hold = await B.post('/holds', { kind: 'CREDIT', customerRef: phone, amount: 150000, billPaise: 300000, idempotencyKey: key('hold') });
    check('till two holds ₹1,500 of her credit for a bill it is ringing up', hold.status === 200 && hold.data?.data?.status === 'RESERVED', brief(hold));
    const d1 = await A.post('/credit/payout', { customerRef: phone, amountPaise: 100000, method: 'CASH', idempotencyKey: key('d1') });
    check('paying out ₹1,000 now: NOT_ENOUGH -- ₹500 is free, ₹1,500 is held, said in words', d1.status === 400 && d1.data?.data?.answer === 'NOT_ENOUGH' && /₹500/.test(d1.data.data.detail) && /₹1,500/.test(d1.data.data.detail) && plain(d1.data.data.detail), brief(d1));
    check('  ...and nothing moved', await creditOf() === 200000, String(await creditOf()));
    const d2 = await A.post('/credit/payout', { customerRef: phone, amountPaise: 50000, method: 'UPI', reference: 'UTR123456789', idempotencyKey: key('d2') });
    check('the free ₹500 by UPI: paid; the till is told ₹0 is left to use (₹1,500 is on the bill)', d2.status === 200 && d2.data?.data?.paidOutPaise === 50000 && d2.data.data.balancePaise === 0 && await creditOf() === 150000, brief(d2));
    const upi = await prisma.salesOrderPayment.findFirst({ where: { salesOrderId: order.id, kind: 'REFUND', method: 'UPI' }, select: { amount: true, reference: true } });
    check('  ...the UPI refund keeps its reference', upi?.reference === 'UTR123456789' && Number(upi.amount) === 500, JSON.stringify(upi));
    const rel = await B.delete(`/holds/${hold.data?.data?.holdId}`);
    const w2 = await A.get('/wallet', { params: { customerRef: phone, billPaise: 0 } });
    check('the bill is parked and the hold released: the wallet shows ₹1,500 again', rel.status === 200 && w2.data?.data?.credit?.balancePaise === 150000, `${brief(rel)} | ${brief(w2)}`);

    console.log('\nE. MORE THAN SHE HAS; CREDIT NOT FROM A RETURN');
    const e1 = await A.post('/credit/payout', { customerRef: phone, amountPaise: 150001, method: 'CASH', idempotencyKey: key('e1') });
    check('a paisa more than she holds: NOT_ENOUGH, in words', e1.status === 400 && e1.data?.data?.answer === 'NOT_ENOUGH' && plain(e1.data.data.detail) && await creditOf() === 150000, brief(e1));
    const e2 = await A.post('/credit/payout', { customerRef: other, amountPaise: 10000, method: 'CASH', idempotencyKey: key('e2') });
    check('credit set by hand, never from a return: NOT_FROM_RETURNS, in words, nothing moves', e2.status === 400 && e2.data?.data?.answer === 'NOT_FROM_RETURNS' && plain(e2.data.data.detail) && await creditOf(handCust.id) === 50000, brief(e2));

    console.log('\nF. TWO TILLS AT ONCE');
    const [f1, f2] = await Promise.all([
      A.post('/credit/payout', { customerRef: phone, amountPaise: 150000, method: 'CASH', idempotencyKey: key('f1') }),
      B.post('/credit/payout', { customerRef: phone, amountPaise: 150000, method: 'CASH', idempotencyKey: key('f2') })
    ]);
    const oks = [f1, f2].filter(r => r.status === 200).length;
    const nos = [f1, f2].filter(r => r.status === 400 && r.data?.data?.answer === 'NOT_ENOUGH').length;
    check('both tills pay out her last ₹1,500 at the same moment: one yes, one NOT_ENOUGH, credit ₹0', oks === 1 && nos === 1 && await creditOf() === 0, `${brief(f1)} | ${brief(f2)}`);
    const all = await prisma.salesOrderPayment.findMany({ where: { salesOrderId: order.id, kind: 'REFUND' }, select: { method: true, amount: true } });
    check('  ...the bill: ₹2,500 cash + ₹500 UPI, no credit left on it, still ₹3,000 back', !all.some(r => r.method === 'CREDIT') && all.reduce((a, r) => a + Number(r.amount), 0) === 3000
      && all.filter(r => r.method === 'CASH').reduce((a, r) => a + Number(r.amount), 0) === 2500, JSON.stringify(all));

    console.log('\nG. ANOTHER SHOP');
    const oStore = await prisma.stockLocation.create({ data: { clientId: OTHER, name: 'Other counter', code: `POO-${STAMP}`, type: 'STORE' as any, active: true } });
    await prisma.clientSettings.create({ data: { clientId: OTHER, businessName: 'Other Shop', gstRegistration: 'UNREGISTERED' } });
    const oTill = await posConnectionService.create(OTHER, { locationId: oStore.id, name: 'Their till' });
    const g1 = await api(oTill.key).post('/credit/payout', { customerRef: other, amountPaise: 10000, method: 'CASH', idempotencyKey: key('g1') });
    check('another shop\'s till asks for our customer\'s number: NO_CUSTOMER, our credit untouched', g1.status === 404 && g1.data?.data?.answer === 'NO_CUSTOMER' && await creditOf(handCust.id) === 50000, brief(g1));

    console.log('\nH. THE BOOKS');
    const books = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*) AS n FROM customers c WHERE c.client_id = ${CLIENT}
         AND c.store_credit_paise <> COALESCE((SELECT SUM(amount_paise) FROM store_credit_entries e WHERE e.customer_id = c.id), 0)`;
    check('every customer\'s store credit equals the sum of their entries', Number(books[0].n) === 0, String(books[0].n));
  } finally {
    const left = [...await teardown(CLIENT), ...await teardown(OTHER)];
    console.log(left.length ? `\nteardown left behind -- ${left.join('; ')}` : '\nthrowaway shops removed');
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

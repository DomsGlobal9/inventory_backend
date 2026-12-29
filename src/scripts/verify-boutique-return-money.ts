/**
 * The money of returns finished in Boutique, the small cases (29 Dec 2026): cloth by the metre, a damaged piece, part or
 * all of the money already given back, Razorpay down and disconnected, two returns of one order at once, the same
 * request sent twice, another shop. The main path is in verify-boutique-counts-returns.ts.
 *
 * Throwaway accounts only (rmtest-*); everything it makes is removed. Local only. Start the server under test with
 * RAZORPAY_API_URL=http://127.0.0.1:18399/ (the stand-in Razorpay below).
 */
import fs from 'node:fs';
import http from 'node:http';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { shopCheckout } from '../services/online-shop';
import { dispatchService } from '../services/dispatch.service';
import { encryptCredential } from '../lib/credentialEncryption';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
const privateKey = fs.readFileSync(`${process.env.BOUTIQUE_KEY_DIR}/private.pem`, 'utf8');

const S = Date.now().toString(36);
const TEN = `rmtest-${S}`, TEN2 = `rmtest-${S}-b`;
let bad = 0, good = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};
const ALL = ['products:write', 'stock:write', 'orders:write'];
const pass = (tenant: string, can: string[]) => jwt.sign({ sub: 'crm-b', scope: ['modules:boutique'], tenant, onBehalfOf: { userId: 'u1', name: 'Lakshmi', can } },
  privateKey, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-boutique-test', keyid: 'btq-1', expiresIn: '5m' });
let n = 0;
async function call(method: string, p: string, body?: unknown, o: { tenant?: string; can?: string[] } = {}) {
  const r = await axios.request({ method, url: `${BASE}/internal/boutique${p}`, data: body, validateStatus: () => true, timeout: 90_000,
    headers: { Authorization: `Bearer ${pass(o.tenant ?? TEN, o.can ?? ALL)}`, ...(method !== 'GET' ? { 'Idempotency-Key': `rm-${S}-${++n}` } : {}) } });
  return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined };
}
const stockOf = async (clientId: string, code: string) => (await prisma.inventoryStock.findMany({ where: { clientId, variant: { boutiqueRef: code } } })).reduce((s, x) => s + x.quantity, 0);

async function main() {
  const link = await call('POST', '/link', { shopName: 'Return Money' });
  const clientId = link.data.clientId as string;
  await call('POST', '/link', { shopName: 'Other' }, { tenant: TEN2 });
  const store = (await prisma.stockLocation.findFirst({ where: { clientId, active: true } }))!;
  const SILK = `${S}-SK`, BL = `${S}-BL`;
  await call('PUT', `/items/${SILK}`, { name: 'Kanchi silk', kind: 'FABRIC', unit: 'METER', sellingPrice: 450, sellInShop: true });
  await call('PUT', `/items/${BL}`, { name: 'Ready blouse', category: 'FINISHED', unit: 'PIECE', sellingPrice: 1499, sellInShop: true });
  await call('POST', '/movements', { itemCode: SILK, kind: 'PURCHASE', quantity: 50 });
  await call('POST', '/movements', { itemCode: BL, kind: 'PURCHASE', quantity: 50 });
  await prisma.onlineShop.create({ data: { clientId, slug: `rmshop-${S}`, isLive: true, acceptsOrders: true, payOnDelivery: true, locationIds: [store.id], deliverPincodes: [] } as any });
  const keyId = `rzp_live_${S}RMTEST`;
  const connect = () => prisma.shopPaymentAccount.create({ data: { clientId, keyId, keySecretEncrypted: encryptCredential('S3cretS3cretS3cretS3cret'), webhookSecretEncrypted: encryptCredential('whsec-0123456789'), webhookToken: `rmtest-${S}`, mode: 'LIVE', status: 'OK' } });
  await connect();

  /** A sent online order, paid online for `paise`. quantity in the shop's own count (cloth in cm). */
  let o = 0;
  const paidOrder = async (code: string, quantity: number, paise: number) => {
    const k = ++o;
    await shopCheckout.place(clientId, { placementKey: `rm-${S}-place-${k}`, lines: [{ variantCode: `BV-${code}`, quantity }], name: 'Asha', phone: '9848012399', email: '', address: 'Flat 4, Road 3, Hyderabad', pincode: '500034', payWay: 'ON_DELIVERY' } as any);
    const so = (await prisma.salesOrder.findFirst({ where: { clientId, sourceSystem: 'SCALEEZY_SHOP' }, include: { items: true }, orderBy: { createdAt: 'desc' } }))!;
    await dispatchService.createDispatch(clientId, so.id, [{ salesOrderItemId: so.items[0].id, quantity: so.items[0].quantity }]);
    await prisma.onlinePayment.create({ data: { clientId, token: `rmtest-${S}-${k}`, placementKey: `rm-${S}-paid-${k}`, keyId, gatewayOrderId: `order_${S}_${k}`, gatewayPaymentId: `pay_${S}_${k}`, amountPaise: paise, status: 'PAID', inputHash: 'x', quoteId: 'x', salesOrderId: so.id, paidAt: new Date() } });
    return { number: so.orderNumber, pay: `pay_${S}_${k}` };
  };
  const checked = async (number: string, code: string, quantity: number, disposition = 'RESTOCK') => {
    const r = await call('POST', `/orders/${number}/returns`, { lines: [{ itemCode: code, quantity }], reason: 'DEFECTIVE' });
    if (r.status !== 201) throw new Error(`return not made: ${r.status} ${r.message}`);
    await call('POST', `/returns/${r.data.id}/receive`, {});
    await call('POST', `/returns/${r.data.id}/inspect`, { lines: [{ itemCode: code, disposition }] });
    return r.data.id as string;
  };
  const finish = (id: string) => call('POST', `/returns/${id}/complete`, {});
  const state = async (id: string, want: string) => { let v: any; for (let i = 0; i < 24; i++) { v = (await call('GET', `/returns/${id}`)).data; if (v?.money?.state === want) break; await new Promise(r => setTimeout(r, 250)); } return v?.money; };
  const sent = (pay: string) => razorpay.refunds.filter(r => r.payment === pay).reduce((t, r) => t + r.amount, 0);

  console.log('\nCLOTH AND DAMAGED PIECES');
  const cloth = await paidOrder(SILK, 500, 225000);
  const c0 = await stockOf(clientId, SILK);
  const c1 = await checked(cloth.number, SILK, 2.5);
  const cno = await finish(c1);
  check('cut cloth is not taken back unless the product allows it: 409 in words, no money, no stock', cno.status === 409 && /cut cloth/.test(cno.message ?? '') && sent(cloth.pay) === 0 && (await stockOf(clientId, SILK)) === c0, [cno.status, cno.message]);
  await prisma.product.updateMany({ where: { clientId, variants: { some: { boutiqueRef: SILK } } }, data: { cutReturnable: true } });
  await finish(c1);
  const cm = await state(c1, 'BACK');
  check('2.5 m of a 5 m cloth order: Rs 1,125 goes back and 2.5 m is on sale again', cm?.state === 'BACK' && sent(cloth.pay) === 112500 && (await stockOf(clientId, SILK)) === c0 + 250, [cm, sent(cloth.pay), c0, await stockOf(clientId, SILK)]);
  const dam = await paidOrder(BL, 1, 149900);
  const d0 = await stockOf(clientId, BL);
  const d1 = await checked(dam.number, BL, 1, 'DAMAGED');
  await finish(d1);
  check('a damaged piece: the money goes back, the piece does not go on sale', (await state(d1, 'BACK'))?.state === 'BACK' && sent(dam.pay) === 149900 && (await stockOf(clientId, BL)) === d0, [sent(dam.pay), d0, await stockOf(clientId, BL)]);

  console.log('\nMONEY ALREADY GIVEN BACK');
  const part = await paidOrder(BL, 2, 299800);
  const pr = await call('POST', `/orders/${part.number}/refund`, { amount: 2000, reason: 'Late' });
  const p1 = await checked(part.number, BL, 1);
  const pf = await finish(p1);
  check('Rs 2,000 of Rs 2,998 already refunded, then a Rs 1,499 return: finished, nothing more sent, and the note says what is left', pr.status === 200 && pf.status === 200 && pf.data?.status === 'COMPLETED' && sent(part.pay) === 200000 && pf.data?.money?.state === 'OWED' && /998/.test(pf.data?.moneyNote ?? ''), [pr.status, pr.message, pf.data?.money, pf.data?.moneyNote, sent(part.pay)]);
  const full = await paidOrder(BL, 1, 149900);
  const fr = await call('POST', `/orders/${full.number}/refund`, { amount: 1499, reason: 'Goodwill' });
  const f1 = await checked(full.number, BL, 1);
  const ff = await finish(f1);
  check('everything already refunded: finished, never paid twice, and nothing is called owed', fr.status === 200 && ff.status === 200 && sent(full.pay) === 149900 && ff.data?.money?.state === 'BACK' && !ff.data?.moneyNote, [ff.data?.money, ff.data?.moneyNote, sent(full.pay)]);

  console.log('\nRAZORPAY DOWN, AND DISCONNECTED');
  const down = await paidOrder(BL, 1, 149900);
  const w1 = await checked(down.number, BL, 1);
  razorpay.down = true; razorpay.asked = 0;
  const wf = await finish(w1);
  for (let i = 0; i < 20 && !razorpay.asked; i++) await new Promise(r => setTimeout(r, 250));
  const wm = await state(w1, 'GOING_BACK');
  razorpay.down = false;
  await finish(w1);
  check('Razorpay down: finished, the money says GOING_BACK, and pressing again makes no second refund', wf.status === 200 && wm?.state === 'GOING_BACK' && (await prisma.onlineRefund.count({ where: { clientId, onceKey: { startsWith: `RETURN:${w1}` } } })) === 1 && sent(down.pay) === 0, [wf.status, wm, sent(down.pay)]);
  const { sweep } = await import('../services/payments/online-payment.service');
  await prisma.$executeRaw`UPDATE online_refunds SET updated_at = now() - interval '1 hour', created_at = now() - interval '1 hour' WHERE client_id = ${clientId} AND status = 'REQUESTING'`;
  await sweep(50, [clientId]);
  check('when Razorpay is back, the regular check sends it once', (await state(w1, 'BACK'))?.state === 'BACK' && sent(down.pay) === 149900, [await state(w1, 'BACK'), sent(down.pay)]);
  const gone = await paidOrder(BL, 1, 149900);
  const g1 = await checked(gone.number, BL, 1);
  await prisma.shopPaymentAccount.deleteMany({ where: { clientId } });
  const gf = await finish(g1);
  check('Razorpay disconnected: finished, and the money says OWED', gf.status === 200 && (await state(g1, 'OWED'))?.state === 'OWED' && sent(gone.pay) === 0, [gf.status, gf.message, await state(g1, 'OWED')]);
  await connect();
  await finish(g1);
  check('connected again and finished again: the money goes', (await state(g1, 'BACK'))?.state === 'BACK' && sent(gone.pay) === 149900, sent(gone.pay));

  console.log('\nTWO AT ONCE, SENT TWICE, ANOTHER SHOP');
  const two = await paidOrder(BL, 2, 299800);
  const t1 = await checked(two.number, BL, 1), t2 = await checked(two.number, BL, 1);
  const tf = await Promise.all([finish(t1), finish(t2)]);
  check('two returns of one order finished together: each paid once, Rs 2,998 in all', (await state(t1, 'BACK'))?.state === 'BACK' && (await state(t2, 'BACK'))?.state === 'BACK' && sent(two.pay) === 299800, [tf.map(x => [x.status, x.message, x.data?.moneyNote]), sent(two.pay)]);
  const same = await paidOrder(BL, 1, 149900);
  const s1 = await checked(same.number, BL, 1);
  check('another shop cannot finish it (404)', (await call('POST', `/returns/${s1}/complete`, {}, { tenant: TEN2 })).status === 404);
  const send = () => axios.post(`${BASE}/internal/boutique/returns/${s1}/complete`, {}, { validateStatus: () => true, headers: { Authorization: `Bearer ${pass(TEN, ALL)}`, 'Idempotency-Key': `rm-${S}-same-key` } });
  const a = await send(), b = await send();
  await state(s1, 'BACK');
  check('the same request sent twice: the same answer, paid once', a.status === 200 && b.status === 200 && b.headers['idempotent-replay'] === 'true' && sent(same.pay) === 149900, [a.status, b.status, sent(same.pay)]);
  const rej = await paidOrder(BL, 1, 149900);
  const r1 = await checked(rej.number, BL, 1);
  await call('POST', `/returns/${r1}/reject`, {});
  const rf = await finish(r1);
  check('a refused return cannot be finished afterwards, and pays nothing', rf.status >= 400 && rf.status < 500 && sent(rej.pay) === 0, [rf.status, rf.message]);
}

/** The stand-in Razorpay: takes refunds, or refuses them; remembers each by our id, as Razorpay does. */
const razorpay = { refuse: false, down: false, asked: 0, refunds: [] as { id: string; amount: number; payment: string; notes: any; receipt: any }[] };
const standIn = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    const m = String(req.url).match(/^\/payments\/([^/?]+)\/refunds?/);
    if (!m) return send(404, { error: { description: 'Not found' } });
    if (req.method === 'GET') return send(200, { items: razorpay.refunds.filter(r => r.payment === m[1]).map(r => ({ ...r, status: 'processed' })) });
    razorpay.asked++;
    if (razorpay.down) return send(503, { error: { description: 'Service unavailable' } });
    if (razorpay.refuse) return send(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'Your account does not have enough balance' } });
    const body = JSON.parse(raw || '{}');
    const row = { id: `rfnd_${S}_${razorpay.refunds.length + 1}`, amount: body.amount, payment: m[1], notes: body.notes, receipt: body.receipt };
    razorpay.refunds.push(row);
    return send(200, { ...row, status: 'processed' });
  });
});

async function cleanup() {
  const ids = (await prisma.boutiqueLink.findMany({ where: { tenant: { startsWith: 'rmtest-' } }, select: { clientId: true } })).map(l => l.clientId);
  if (!ids.length) return;
  await prisma.moduleEvent.deleteMany({ where: { clientId: { in: ids } } }).catch(() => undefined);
  const tables = await prisma.$queryRaw<{ table_name: string }[]>`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'client_id'`;
  await prisma.$executeRawUnsafe(`DELETE FROM sales_return_items WHERE sales_return_id IN (SELECT id FROM sales_returns WHERE client_id = ANY($1))`, ids).catch(() => undefined);
  await prisma.$executeRawUnsafe(`DELETE FROM stock_count_items WHERE stock_count_id IN (SELECT id FROM stock_counts WHERE client_id = ANY($1))`, ids).catch(() => undefined);
  for (let round = 0; round < 10; round++) {
    let left = 0;
    for (const t of tables) { try { await prisma.$executeRawUnsafe(`DELETE FROM "${t.table_name}" WHERE client_id = ANY($1)`, ids); } catch { left++; } }
    if (!left) break;
  }
  console.log(`\ncleaned up ${ids.length} clients`);
}

new Promise<void>((ok, no) => { standIn.once('error', no); standIn.listen(18399, '127.0.0.1', () => ok()); })
  .then(main)
  .catch(e => { bad++; console.error('CRASH', e); })
  .finally(async () => { await cleanup().catch(e => console.error('cleanup failed', e)); console.log(`${good} passed, ${bad} problems`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

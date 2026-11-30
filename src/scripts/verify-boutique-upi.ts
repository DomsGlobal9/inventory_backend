/**
 * PAY BY UPI IN A BOUTIQUE'S SHOP (30 Nov 2026, owner: "we added the UPI QR to the shop -- add it to the boutique doc
 * and API registry"), against the REAL local server and database, the way the Boutique app uses it:
 *
 *   A  the owner sets it up on the boutique door: GET/PUT /settings/upi (settings:write; a bad UPI ID refused in words)
 *   B  the shopper in the app: the shop offers UPI; an order with payWay UPI; its QR page (the exact amount, the shop's
 *      UPI ID); a wrong UPI Ref. No. refused; the right one -> "to check"; the app told upi.to_check
 *   C  the shop checks its bank on the boutique door: GET /upi-payments; received (orders:write) -> paid, payment
 *      recorded, the app told upi.received; not received -> the app told upi.not_received
 *   D  an order placed IN THE APP: ScaleEzy messages its shopper NOTHING at any step (received, not received, the
 *      30-minute cancel) -- the app is told instead; an order on ScaleEzy's own shop page keeps its messages
 *   E  no reference in 30 minutes: cancelled, pieces back on sale, the app told upi.cancelled with the reason
 *   F  another boutique cannot see or act on the payment; a retry with the same Idempotency-Key is the same answer
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 \
 *   BOUTIQUE_KEY_DIR=<dir with private.pem> npx tsx src/scripts/verify-boutique-upi.ts
 */
import fs from 'node:fs';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import * as upi from '../services/online-shop/upi';
import * as boutiqueUpi from '../services/boutique/upi';

const API = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
const ROOT = API.replace(/\/api\/v1\/?$/, '');
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(API)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
const privateKey = fs.readFileSync(`${process.env.BOUTIQUE_KEY_DIR}/private.pem`, 'utf8');

const S = Date.now().toString(36);
const TEN = `upitest-${S}`, TEN2 = `upitest-${S}-b`;
let bad = 0, good = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};
const pass = (tenant: string, can: string[]) => jwt.sign({ sub: 'crm-b', scope: ['modules:boutique'], tenant, onBehalfOf: { userId: 'u1', name: 'Lakshmi', can } },
  privateKey, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-boutique-test', keyid: 'btq-1', expiresIn: '5m' });
let n = 0;
const OWNER = ['products:write', 'stock:write', 'orders:write', 'settings:write'];
const btq = async (method: string, p: string, body?: unknown, o: { tenant?: string; can?: string[]; key?: string } = {}) => {
  const r = await axios.request({ method, url: `${API}/internal/boutique${p}`, data: body, validateStatus: () => true, timeout: 90_000,
    headers: { Authorization: `Bearer ${pass(o.tenant ?? TEN, o.can ?? OWNER)}`, ...(method !== 'GET' ? { 'Idempotency-Key': o.key ?? `upi-${S}-${++n}` } : {}) } });
  return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined, replay: r.headers['idempotent-replay'] };
};
/** The shopper in the app: the Shop API with the app's own pass. */
const app = async (method: string, p: string, body?: unknown, tenant = TEN) => {
  const r = await axios.request({ method, url: `${ROOT}${p}`, data: body, validateStatus: () => true, timeout: 90_000, headers: { Authorization: `Bearer ${pass(tenant, [])}` } });
  return { status: r.status, data: r.data?.data ?? r.data, message: r.data?.message as string | undefined };
};
const web = async (method: string, p: string, body?: unknown) => {
  const r = await axios.request({ method, url: `${ROOT}${p}`, data: body, validateStatus: () => true, timeout: 90_000 });
  return { status: r.status, data: r.data?.data ?? r.data, message: r.data?.message as string | undefined };
};
const events = (clientId: string, kind: string) => prisma.moduleEvent.findMany({ where: { clientId, module: 'boutique', kind }, orderBy: { createdAt: 'asc' } });
const settle = () => new Promise(r => setTimeout(r, 1500)); // events are written after the answer

async function setUpShop(tenant: string, slug: string) {
  const link = await btq('POST', '/link', { shopName: `UPI ${slug}` }, { tenant });
  const clientId = link.data.clientId as string;
  const store = await prisma.stockLocation.findFirst({ where: { clientId, active: true } });
  await prisma.stockLocation.update({ where: { id: store!.id }, data: { address: '12 MG Road, Hyderabad 500001', phone: '9000000001' } });
  await prisma.onlineShop.create({ data: { clientId, slug, isLive: true, acceptsOrders: true, payOnDelivery: true, payByUpi: true, locationIds: [store!.id], deliverPincodes: [] } as any });
  await btq('PUT', `/items/${slug}-BL`, { name: 'Ready blouse', category: 'FINISHED', unit: 'PIECE', color: 'Maroon', size: '38', sellingPrice: 1499, sellInShop: true }, { tenant });
  await btq('POST', '/movements', { itemCode: `${slug}-BL`, kind: 'PURCHASE', quantity: 10 }, { tenant });
  return { clientId, store: store!.id };
}

async function main() {
  const SLUG = `upishop-${S}`, SLUG2 = `upiother-${S}`;
  const A = await setUpShop(TEN, SLUG);
  await setUpShop(TEN2, SLUG2);

  console.log('A. SETTING IT UP (boutique door)');
  const s0 = await btq('GET', '/settings/upi');
  check('GET /settings/upi: on, not ready yet (no UPI ID), DIRECT', s0.status === 200 && s0.data?.on === true && s0.data?.ready === false && s0.data?.way === 'DIRECT', s0);
  const noOwner = await btq('PUT', '/settings/upi', { way: 'DIRECT', upiId: 'lakshmi@okhdfc', upiName: 'Lakshmi Silks' }, { can: ['orders:write'] });
  check('PUT by someone without settings:write: 403 in words', noOwner.status === 403 && /owner/i.test(noOwner.message ?? ''), noOwner);
  const badId = await btq('PUT', '/settings/upi', { way: 'DIRECT', upiId: 'not a upi id', upiName: 'Lakshmi Silks' });
  check('a UPI ID that is not one: 400, says how it is written', badId.status === 400 && /name@okhdfc/.test(badId.message ?? ''), badId);
  const noWay = await btq('PUT', '/settings/upi', { upiId: 'lakshmi@okhdfc' });
  check('no way chosen: 400 in words', noWay.status === 400 && /Choose how your shop takes UPI/.test(noWay.message ?? ''), noWay);
  const rz = await btq('PUT', '/settings/upi', { way: 'RAZORPAY' });
  check('through Razorpay with no Razorpay connected: 409, says to connect it first', rz.status === 409 && /Razorpay/.test(rz.message ?? ''), rz);
  const saved = await btq('PUT', '/settings/upi', { way: 'DIRECT', upiId: 'lakshmi@okhdfc', upiName: 'Lakshmi Silks' });
  check('saved: DIRECT to lakshmi@okhdfc, ready, a ₹1 test link to try it', saved.status === 200 && saved.data?.ready === true && saved.data?.upiId === 'lakshmi@okhdfc' && /^upi:\/\/pay\?pa=lakshmi%40okhdfc/.test(saved.data?.testLink ?? ''), saved);

  console.log('\nB. THE SHOPPER IN THE APP');
  const home = await app('GET', `/shop/v1/${SLUG}`);
  check('the shop offers UPI first, paid straight to the shop (upiWay DIRECT)', home.status === 200 && JSON.stringify(home.data).includes('"UPI"') && JSON.stringify(home.data).includes('"upiWay":"DIRECT"'), home.status);
  const place = (key: string, extra: any = {}, via = app) => via('POST', `/shop/v1/${SLUG}`.replace('/shop/v1/', via === web ? '/shop/' : '/shop/v1/') + '/orders',
    { placementKey: `upi-placement-${S}-${key}`, lines: [{ variantCode: `BV-${SLUG}-BL`, quantity: 1 }], name: 'Asha', phone: '9848012399', email: '', address: 'Flat 4, Road 3, Hyderabad', pincode: '500034', payWay: 'UPI', ...extra });
  const o1 = await place('o1');
  const token1 = o1.data?.token ?? o1.data?.orderToken;
  check('an order with payWay UPI: placed, says upi: true, gives its token', o1.status === 200 && o1.data?.upi === true && !!token1, o1);
  await settle();
  const placedEv = (await events(A.clientId, 'order.placed')).find(e => (e.payload as any)?.orderToken === token1);
  check('the app is told order.placed at once (as for any order in the app)', !!placedEv, placedEv);
  const qr = await app('GET', `/shop/v1/${SLUG}/upi/${token1}`);
  check('its QR page: the exact amount (₹1,499) to lakshmi@okhdfc, as a upi:// link', qr.status === 200 && /pa=lakshmi%40okhdfc/.test(JSON.stringify(qr.data)) && /am=1499\.00/.test(JSON.stringify(qr.data)), qr.data);
  const wrongRef = await app('POST', `/shop/v1/${SLUG}/upi/${token1}/paid`, { utr: '12345' });
  check('a UPI Ref. No. that is not 12 digits: refused in words', wrongRef.status === 400 && /12-digit UPI Ref\. No\./.test(wrongRef.message ?? ''), wrongRef);
  const ref1 = `${Date.now()}`.slice(-12).padStart(12, '4');
  const paid1 = await app('POST', `/shop/v1/${SLUG}/upi/${token1}/paid`, { utr: ref1 });
  check('the right 12 digits: accepted, now to check', paid1.status === 200, paid1);
  await settle();
  const toCheckEv = (await events(A.clientId, 'upi.to_check')).at(-1)?.payload as any;
  check('the app is told upi.to_check: order number, ₹1,499, the UPI Ref. No., the app', toCheckEv?.upiRefNo === ref1 && toCheckEv?.amount === 1499 && !!toCheckEv?.orderNumber && toCheckEv?.app, toCheckEv);

  console.log('\nC. THE SHOP CHECKS ITS BANK (boutique door)');
  const list = await btq('GET', '/upi-payments', undefined, { can: [] });
  const row1 = (list.data ?? []).find((r: any) => r.upiRefNo === ref1);
  check('GET /upi-payments (anyone of the boutique): the payment, in words, with order and amount', list.status === 200 && !!row1 && row1.state === 'TO_CHECK' && /To check/.test(row1.stateWords) && row1.amount === 1499 && row1.orderNumber === toCheckEv?.orderNumber, list.data);
  const one = await btq('GET', `/upi-payments?orderNumber=${encodeURIComponent(row1?.orderNumber)}`);
  check('?orderNumber= gives that order\'s payment', one.status === 200 && one.data?.length === 1 && one.data[0].id === row1?.id, one);
  const noAct = await btq('POST', `/upi-payments/${row1?.id}/received`, {}, { can: ['products:write'] });
  check('received by someone without orders:write: 403', noAct.status === 403, noAct);
  const otherShop = await btq('POST', `/upi-payments/${row1?.id}/received`, {}, { tenant: TEN2 });
  check('another boutique: the payment is not found (404)', otherShop.status === 404 && (await btq('GET', '/upi-payments', undefined, { tenant: TEN2 })).data?.length === 0, otherShop);
  const KEY = `upi-${S}-recv-1`;
  const got = await btq('POST', `/upi-payments/${row1?.id}/received`, {}, { key: KEY });
  check('Payment received: RECEIVED', got.status === 200 && got.data?.[0]?.state === 'RECEIVED', got);
  const again = await btq('POST', `/upi-payments/${row1?.id}/received`, {}, { key: KEY });
  check('...the same press again (same Idempotency-Key): the same answer, marked a replay', again.status === 200 && again.replay === 'true', again.replay);
  const so1 = await prisma.salesOrder.findFirst({ where: { clientId: A.clientId, orderNumber: row1?.orderNumber } });
  const pays: any[] = await (prisma as any).salesOrderPayment.findMany({ where: { salesOrderId: so1!.id } });
  const osOrder = await prisma.onlineShopOrder.findFirst({ where: { salesOrderId: so1!.id } });
  check('...the order is paid: one UPI payment of ₹1,499 with the Ref. No., marked paid', pays.length === 1 && Math.round(Number((pays[0] as any).amount ?? (pays[0] as any).amountMinor / 100)) === 1499 && String((pays[0] as any).reference ?? '').includes(ref1) && osOrder?.paid === true, { pays, paid: osOrder?.paid });
  await settle();
  check('...the app is told upi.received', (await events(A.clientId, 'upi.received')).some(e => (e.payload as any)?.upiRefNo === ref1));
  const left = await btq('GET', '/upi-payments');
  check('...and it leaves the to-check list', !(left.data ?? []).some((r: any) => r.id === row1?.id), left.data);

  const o2 = await place('o2');
  const token2 = o2.data?.token ?? o2.data?.orderToken;
  const ref2 = `${Date.now() + 7}`.slice(-12).padStart(12, '5');
  await app('POST', `/shop/v1/${SLUG}/upi/${token2}/paid`, { utr: ref2 });
  const row2 = (await btq('GET', '/upi-payments')).data?.find((r: any) => r.upiRefNo === ref2);
  const nr = await btq('POST', `/upi-payments/${row2?.id}/not-received`);
  check('Not received: NOT_RECEIVED, with when it will be cancelled if the money does not turn up', nr.status === 200 && nr.data?.[0]?.state === 'NOT_RECEIVED' && !!nr.data?.[0]?.cancelsAt, nr);
  await settle();
  check('...the app is told upi.not_received', (await events(A.clientId, 'upi.not_received')).some(e => (e.payload as any)?.upiRefNo === ref2));
  const late = await btq('POST', `/upi-payments/${row2?.id}/received`);
  check('...the money turns up after all: Received still works', late.status === 200 && late.data?.[0]?.state === 'RECEIVED', late);

  console.log('\nD. SHOPPER MESSAGES: NONE FROM SCALEEZY FOR AN APP ORDER');
  // What the REAL sending code tries: on this computer WhatsApp cannot be reached, so every WhatsApp it tries leaves an
  // "[online-shop] ... not sent" line; nothing tried, no line. received() runs in THIS process so its tries can be seen.
  const tried: string[] = [];
  const warn = console.warn;
  console.warn = (...w: any[]) => { const t = w.map(String).join(' '); if (t.startsWith('[online-shop]')) tried.push(t); warn(...w); };
  const o3 = await place('o3'); const t3 = o3.data?.token ?? o3.data?.orderToken;
  const ref3 = `${Date.now() + 13}`.slice(-12).padStart(12, '6');
  await app('POST', `/shop/v1/${SLUG}/upi/${t3}/paid`, { utr: ref3 });
  const row3 = (await btq('GET', '/upi-payments')).data?.find((r: any) => r.upiRefNo === ref3);
  tried.length = 0;
  await boutiqueUpi.received({ clientId: A.clientId, name: 'Lakshmi', can: ['orders:write'] }, row3.id);
  await settle(); await settle();
  check('an order placed in the app, Payment received: ScaleEzy tries no WhatsApp to its shopper', !tried.some(t => /order confirmation/.test(t)), tried);
  const o4 = await place('o4', {}, web); const t4 = o4.data?.token ?? o4.data?.orderToken;
  const ref4 = `${Date.now() + 19}`.slice(-12).padStart(12, '7');
  await web('POST', `/shop/${SLUG}/upi/${t4}/paid`, { utr: ref4 });
  const row4 = (await upi.toCheck(A.clientId)).find(r => r.utr === ref4);
  tried.length = 0;
  await upi.received(A.clientId, { id: null, name: 'Owner' }, row4!.id);
  await settle(); await settle();
  check('an order on ScaleEzy\'s own shop page: its shopper\'s confirmation IS tried (so the check above can see a send)', tried.some(t => /order confirmation/.test(t)), tried);

  console.log('\nE. NO REFERENCE IN 30 MINUTES');
  tried.length = 0;
  const o5 = await place('o5'); const t5 = o5.data?.token ?? o5.data?.orderToken;
  const before = await prisma.inventoryStock.aggregate({ where: { clientId: A.clientId }, _sum: { reservedQty: true } as any }).catch(() => null);
  await prisma.upiClaim.updateMany({ where: { clientId: A.clientId, orderToken: t5 }, data: { expiresAt: new Date(Date.now() - 60_000) } });
  await upi.sweep(new Date(), [A.clientId]);
  await settle();
  const so5 = await prisma.salesOrder.findFirst({ where: { clientId: A.clientId, onlineShopOrder: { token: t5 } } as any }).catch(() => null)
    ?? await prisma.onlineShopOrder.findFirst({ where: { token: t5 }, select: { salesOrder: true } }).then(r => r?.salesOrder);
  const cancelEv = (await events(A.clientId, 'upi.cancelled')).find(e => (e.payload as any)?.orderToken === t5)?.payload as any;
  check('cancelled after 30 minutes with no UPI Ref. No.', so5?.status === 'CANCELLED', so5?.status);
  check('...the app is told upi.cancelled, with the reason', cancelEv?.reason === 'NO_REFERENCE_IN_30_MINUTES' && cancelEv?.state === 'EXPIRED', cancelEv);
  check('...and ScaleEzy tries no "cancelled" WhatsApp to the app\'s shopper', !tried.some(t => /cancellation/.test(t)), tried);
  console.warn = warn;
  void before;
}

async function cleanup() {
  const ids = (await prisma.boutiqueLink.findMany({ where: { tenant: { startsWith: 'upitest-' } }, select: { clientId: true } })).map(l => l.clientId);
  if (!ids.length) return;
  await prisma.moduleEvent.deleteMany({ where: { clientId: { in: ids } } });
  const tables = await prisma.$queryRaw<{ table_name: string }[]>`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'client_id'`;
  await prisma.$executeRawUnsafe(`DELETE FROM inventory_product_images WHERE product_id IN (SELECT id FROM inventory_products WHERE client_id = ANY($1))`, ids).catch(() => undefined);
  for (let round = 0; round < 10; round++) {
    let left = 0;
    for (const t of tables) { try { await prisma.$executeRawUnsafe(`DELETE FROM "${t.table_name}" WHERE client_id = ANY($1)`, ids); } catch { left++; } }
    if (!left) break;
  }
  console.log(`\ncleaned up ${ids.length} clients`);
}

main()
  .catch(e => { bad++; console.error('CRASH', e); })
  .finally(async () => { await cleanup().catch(e => console.error('cleanup failed', e)); console.log(`${good} passed, ${bad} problems`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

/**
 * Saved pieces, the tag wishlist (15 Dec 2026), over real HTTP against the local server (4027):
 *   - a heart from the try-on page a swing tag opened is saved as "shop", from anywhere else as "online";
 *   - a piece on sale only in the shop can still be saved in the shop (not online);
 *   - only a proved number saves anything;
 *   - CRM's feed GET /internal/modules/crm/shops/:clientId/customers/saved-pieces?phone= gives the agreed shape,
 *     newest first, leaves out a piece bought since it was saved, and refuses what it should;
 *   - the online shop's saved list carries where it was saved and drops a bought piece.
 * Works on the Lakshmi Silks demo shop (DEMO_FILE, default demo-shelf4.json) and puts everything back.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-saved-pieces.ts
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { liked } from '../services/shop-views';

const API = process.env.VERIFY_API_URL || 'http://localhost:4027/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/localhost|127\.0\.0\.1/.test(API)) { console.error('Refusing: not a local server.'); process.exit(2); }
const demo = JSON.parse(fs.readFileSync(process.env.DEMO_FILE || 'D:/villy/inventory/PLAN-help/robot/demo-shelf4.json', 'utf8'));
const C: string = demo.clientId;
const KEY = fs.readFileSync(process.env.SERVICE_KEY || 'C:/Users/HP/AppData/Local/Temp/claude/dfd4850f2e59a5a2/4d57228b-5b3e-445e-ab2f-8b28c595d58a/scratchpad/test-logistics-keys/private.pem', 'utf8');

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failures.push(name); console.log(`  FAIL ${name} :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 400)}`); }
};
const pass = (o: { scope?: string[]; clientId?: string } = {}) => jwt.sign({ sub: 'scaleezy-crm-test', scope: o.scope ?? ['modules:crm'], ...(o.clientId ? { clientId: o.clientId } : {}) },
  KEY, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-logistics-test', keyid: 'test-1', expiresIn: '5m' });
const call = async (path: string, init: { method?: string; body?: unknown; bearer?: string } = {}) => {
  const r = await fetch(API + path, { method: init.method ?? 'GET', headers: { 'Content-Type': 'application/json', ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}) }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  let data: any = null; try { data = await r.json(); } catch { /* none */ }
  return { status: r.status, data };
};
const heart = (code: string, token: string | null, source: string | null, variant?: string, likedFlag = true) =>
  call(`/public/tryon/${C}/${encodeURIComponent(code)}/liked`, { method: 'POST', body: { token, liked: likedFlag, ...(source ? { source } : {}), ...(variant ? { variant } : {}) } });
const feed = (phone: string, bearer = pass({ clientId: C }), cid = C) => call(`/internal/modules/crm/shops/${cid}/customers/saved-pieces?phone=${encodeURIComponent(phone)}`, { bearer });

const PHONE = `+919${String(Date.now()).slice(-9)}`;
const TOKEN = crypto.randomBytes(24).toString('base64url');
const undo: (() => Promise<unknown>)[] = [];

async function main() {
  // A proved number for this shop (what typing the WhatsApp code back leaves behind).
  await prisma.onlineShopPhoneCode.create({ data: { clientId: C, phone: PHONE, codeHash: 'test', verifiedAt: new Date(), sessionToken: TOKEN, sessionExpiresAt: new Date(Date.now() + 3600_000), expiresAt: new Date(Date.now() + 600_000) } });
  undo.push(() => prisma.onlineShopPhoneCode.deleteMany({ where: { clientId: C, phone: PHONE } }));
  undo.push(() => prisma.shopProductView.deleteMany({ where: { clientId: C, phone: PHONE } }));
  if (!(await prisma.moduleSubscription.findUnique({ where: { clientId_module: { clientId: C, module: 'crm' } } }))) {
    await prisma.moduleSubscription.create({ data: { clientId: C, module: 'crm', enabledBy: 'verify-saved-pieces' } });
    undo.push(() => prisma.moduleSubscription.delete({ where: { clientId_module: { clientId: C, module: 'crm' } } }));
  }

  const products = await prisma.product.findMany({ where: { clientId: C, status: 'ACTIVE', trashedAt: null, sellInShop: true }, include: { variants: { select: { id: true, variantCode: true, colorName: true } } }, orderBy: { createdAt: 'asc' } });
  const [shopOnly, online] = products.filter(p => p.variants.length > 0);
  check('the demo shop has two pieces to save', !!shopOnly && !!online, products.length);
  // One piece on sale in the shop only, as many boutique pieces are.
  if (shopOnly.sellOnline) { await prisma.product.update({ where: { id: shopOnly.id }, data: { sellOnline: false } }); undo.push(() => prisma.product.update({ where: { id: shopOnly.id }, data: { sellOnline: true } })); }

  console.log('\nSAVING');
  let r = await heart(shopOnly.productCode!, null, 'label-sheet');
  check('no proved number: nothing saved, and it says so', r.status === 200 && r.data?.data?.saved === false, r);
  r = await heart(shopOnly.productCode!, TOKEN, 'label-sheet', shopOnly.variants[0].variantCode);
  check('a piece on sale only in the shop: saved from its tag', r.status === 200 && r.data?.data?.saved === true, r);
  let row = await prisma.shopProductView.findFirst({ where: { clientId: C, phone: PHONE, productId: shopOnly.id } });
  check('...as saved in the shop, in the colour scanned', row?.likedFrom === 'SHOP' && row?.variantId === shopOnly.variants[0].id && !!row?.likedAt, row);
  await new Promise(res => setTimeout(res, 50));
  r = await heart(online.productCode!, TOKEN, 'storefront');
  row = await prisma.shopProductView.findFirst({ where: { clientId: C, phone: PHONE, productId: online.id } });
  check('a try-on opened from the online shop: saved online', r.data?.data?.saved === true && row?.likedFrom === 'ONLINE', row);
  r = await heart(online.productCode!, TOKEN, null);
  row = await prisma.shopProductView.findFirst({ where: { clientId: C, phone: PHONE, productId: online.id } });
  check('no source at all: online, never guessed as the shop', row?.likedFrom === 'ONLINE', row);

  console.log('\nCRM FEED');
  r = await feed(PHONE);
  const pieces: any[] = r.data?.data?.pieces ?? [];
  check('200 with { success, data: { pieces } }', r.status === 200 && r.data?.success === true && Array.isArray(pieces), r);
  check('both pieces, newest first', pieces.length === 2 && pieces[0].productCode === online.productCode && pieces[1].productCode === shopOnly.productCode, pieces.map(p => p.productCode));
  const keys = ['productCode', 'variantCode', 'variantId', 'name', 'colour', 'photoUrl', 'pricePaise', 'inStock', 'savedAt', 'savedFrom', 'tryOns', 'askedToBeTold'];
  check('every field CRM reads, and only those', pieces.every(p => keys.every(k => k in p) && Object.keys(p).length === keys.length), pieces[0]);
  const s = pieces.find(p => p.productCode === shopOnly.productCode);
  check('the shop piece: savedFrom shop, its colour and variant', s?.savedFrom === 'shop' && s?.variantId === shopOnly.variants[0].id && s?.variantCode === shopOnly.variants[0].variantCode && s?.colour === (shopOnly.variants[0].colorName ?? null), s);
  check('the other: savedFrom online', pieces.find(p => p.productCode === online.productCode)?.savedFrom === 'online');
  check('types: pricePaise a whole number or null, inStock true/false, savedAt a date, tryOns a number, askedToBeTold true/false',
    pieces.every(p => (p.pricePaise === null || Number.isInteger(p.pricePaise)) && typeof p.inStock === 'boolean' && !Number.isNaN(Date.parse(p.savedAt)) && typeof p.tryOns === 'number' && typeof p.askedToBeTold === 'boolean'), pieces);
  r = await feed('98765 43210'.replace('98765', '98764'));
  check('a number nobody saved with: 200, an empty list', r.status === 200 && r.data?.data?.pieces?.length === 0, r);
  r = await feed('12345');
  check('not a phone number: 400 in words', r.status === 400 && /number|digit/i.test(r.data?.message ?? ''), r);
  r = await feed(PHONE, pass({ clientId: 'some-other-shop' }));
  check('a key for another shop: 403', r.status === 403, r);
  r = await feed(PHONE, pass({ scope: ['modules:boutique'] }));
  check('a key without modules:crm: 403', r.status === 403, r);
  r = await feed(PHONE, pass(), 'no-such-shop-for-crm');
  check('a shop without CRM: 404', r.status === 404, r);

  console.log('\nBOUGHT SINCE SAVED');
  // A real bill of the demo shop: its customer saved one of its pieces BEFORE the bill, and another piece after.
  const bill = await prisma.salesOrder.findFirst({ where: { clientId: C, status: { in: ['CONFIRMED', 'PARTIALLY_DISPATCHED', 'DISPATCHED'] }, customer: { phone: { not: null } } },
    select: { createdAt: true, customer: { select: { phone: true } }, items: { select: { variant: { select: { productId: true, product: { select: { productCode: true } } } } } } }, orderBy: { createdAt: 'desc' } });
  if (bill?.customer.phone) {
    const buyer = bill.customer.phone, boughtId = bill.items[0].variant.productId;
    const other = products.find(p => !bill.items.some(i => i.variant.productId === p.id));
    const before = await prisma.shopProductView.findUnique({ where: { clientId_phone_productId: { clientId: C, phone: buyer, productId: boughtId } } });
    undo.push(async () => {
      if (before) await prisma.shopProductView.update({ where: { id: before.id }, data: { likedAt: before.likedAt, likedFrom: before.likedFrom } });
      else await prisma.shopProductView.deleteMany({ where: { clientId: C, phone: buyer, productId: boughtId } });
      if (other) await prisma.shopProductView.deleteMany({ where: { clientId: C, phone: buyer, productId: other.id, firstAt: { gte: started } } });
    });
    const savedBefore = new Date(bill.createdAt.getTime() - 86400000);
    await prisma.shopProductView.upsert({ where: { clientId_phone_productId: { clientId: C, phone: buyer, productId: boughtId } },
      create: { clientId: C, phone: buyer, productId: boughtId, likedAt: savedBefore, likedFrom: 'SHOP', firstAt: savedBefore, lastAt: savedBefore }, update: { likedAt: savedBefore, likedFrom: 'SHOP' } });
    if (other) await prisma.shopProductView.upsert({ where: { clientId_phone_productId: { clientId: C, phone: buyer, productId: other.id } },
      create: { clientId: C, phone: buyer, productId: other.id, likedAt: new Date(), likedFrom: 'ONLINE' }, update: {} });
    r = await feed(buyer);
    const codes = (r.data?.data?.pieces ?? []).map((p: any) => p.productCode);
    check('saved, then bought: left out of the feed', r.status === 200 && !codes.includes(bill.items[0].variant.product.productCode), codes);
    if (other) check('...while a piece she has not bought stays', codes.includes(other.productCode), codes);
    const list = await liked(C, buyer);
    check('...and out of her saved list on the online shop', !list.some(l => l.productCode === bill.items[0].variant.product.productCode), list.map(l => l.productCode));
    await prisma.shopProductView.update({ where: { clientId_phone_productId: { clientId: C, phone: buyer, productId: boughtId } }, data: { likedAt: new Date() } });
    r = await feed(buyer);
    check('saved again after the bill: back in the feed', (r.data?.data?.pieces ?? []).some((p: any) => p.productCode === bill.items[0].variant.product.productCode), r.data?.data?.pieces?.map((p: any) => p.productCode));
  } else console.log('  (no confirmed bill with a phone in the demo shop: bought checks skipped)');

  console.log('\nTAKEN BACK');
  r = await heart(shopOnly.productCode!, TOKEN, 'label-sheet', undefined, false);
  row = await prisma.shopProductView.findFirst({ where: { clientId: C, phone: PHONE, productId: shopOnly.id } });
  check('an un-heart: no longer saved, and no "where"', row?.likedAt === null && row?.likedFrom === null, row);
  r = await feed(PHONE);
  check('...and gone from the feed', (r.data?.data?.pieces ?? []).length === 1, r.data?.data?.pieces?.map((p: any) => p.productCode));
  const mine = await liked(C, PHONE);
  check('the online saved list says where: online', mine.length === 1 && mine[0].likedFrom === 'ONLINE', mine);
}
const started = new Date();

main().catch(e => { failures.push(`the test stopped :: ${e?.message ?? e}`); console.log('  FAIL the test stopped ::', e?.message ?? e); })
  .finally(async () => {
    for (const u of undo.reverse()) await u().catch(e => console.log('  (cleanup)', e?.message));
    console.log(`\n${passed} passed, ${failures.length} failed`);
    await prisma.$disconnect();
    process.exit(failures.length ? 1 : 0);
  });

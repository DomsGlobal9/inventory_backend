/**
 * Saved pieces, the worst cases (16 Dec 2026, owner: "test all worst case, edge case, small small tiny bugs"), over real
 * HTTP against the local server (4027) on the Lakshmi Silks demo shop. Each check states what SHOULD happen.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-saved-pieces-worst.ts
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { liked } from '../services/shop-views';

const API = process.env.VERIFY_API_URL || 'http://localhost:4027/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
const demo = JSON.parse(fs.readFileSync(process.env.DEMO_FILE || 'D:/villy/inventory/PLAN-help/robot/demo-shelf4.json', 'utf8'));
const C: string = demo.clientId;
const OTHER = 'verify-suites-tenant';
const KEY = fs.readFileSync(process.env.SERVICE_KEY || 'C:/Users/HP/AppData/Local/Temp/claude/dfd4850f2e59a5a2/4d57228b-5b3e-445e-ab2f-8b28c595d58a/scratchpad/test-logistics-keys/private.pem', 'utf8');

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failures.push(name); console.log(`  FAIL ${name} :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 400)}`); }
};
const pass = (cid = C) => jwt.sign({ sub: 'scaleezy-crm-test', scope: ['modules:crm'], clientId: cid }, KEY, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-logistics-test', keyid: 'test-1', expiresIn: '5m' });
const call = async (path: string, init: { method?: string; body?: unknown; bearer?: string } = {}) => {
  const r = await fetch(API + path, { method: init.method ?? 'GET', headers: { 'Content-Type': 'application/json', ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}) }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  let data: any = null; try { data = await r.json(); } catch { /* none */ }
  return { status: r.status, data };
};
const heart = (cid: string, code: string, body: Record<string, unknown>) => call(`/public/tryon/${encodeURIComponent(cid)}/${encodeURIComponent(code)}/liked`, { method: 'POST', body });
const feed = (q: string, cid = C) => call(`/internal/modules/crm/shops/${cid}/customers/saved-pieces?${q}`, { bearer: pass(cid) });
const row = (phone: string, productId: string) => prisma.shopProductView.findUnique({ where: { clientId_phone_productId: { clientId: C, phone, productId } } });

const stamp = String(Date.now()).slice(-8);
const PHONE = `+9190${stamp}`;
const TOKEN = crypto.randomBytes(24).toString('base64url');
const OLD_TOKEN = crypto.randomBytes(24).toString('base64url');
const OLD_PHONE = `+9191${stamp}`;
const undo: (() => Promise<unknown>)[] = [];

async function main() {
  await prisma.onlineShopPhoneCode.create({ data: { clientId: C, phone: PHONE, codeHash: 'test', verifiedAt: new Date(), sessionToken: TOKEN, sessionExpiresAt: new Date(Date.now() + 3600_000), expiresAt: new Date(Date.now() + 600_000) } });
  await prisma.onlineShopPhoneCode.create({ data: { clientId: C, phone: OLD_PHONE, codeHash: 'test', verifiedAt: new Date(Date.now() - 86400_000 * 40), sessionToken: OLD_TOKEN, sessionExpiresAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() - 1000) } });
  undo.push(() => prisma.onlineShopPhoneCode.deleteMany({ where: { clientId: C, phone: { in: [PHONE, OLD_PHONE] } } }));
  undo.push(() => prisma.shopProductView.deleteMany({ where: { clientId: C, phone: { in: [PHONE, OLD_PHONE] } } }));
  if (!(await prisma.moduleSubscription.findUnique({ where: { clientId_module: { clientId: C, module: 'crm' } } }))) {
    await prisma.moduleSubscription.create({ data: { clientId: C, module: 'crm', enabledBy: 'verify-saved-pieces-worst' } });
    undo.push(() => prisma.moduleSubscription.delete({ where: { clientId_module: { clientId: C, module: 'crm' } } }));
  }
  const products = await prisma.product.findMany({ where: { clientId: C, status: 'ACTIVE', trashedAt: null, sellInShop: true }, include: { variants: { select: { id: true, variantCode: true, colorName: true } } }, orderBy: { createdAt: 'asc' } });
  const [a, b, c] = products.filter(p => p.variants.length);
  const otherShopVariant = await prisma.productVariant.findFirst({ where: { clientId: OTHER }, select: { variantCode: true } });

  console.log('\nWHO MAY SAVE');
  let r = await heart(C, a.productCode!, { token: OLD_TOKEN, liked: true, source: 'label-sheet' });
  check('an expired proof saves nothing', r.status === 200 && r.data?.data?.saved === false && !(await row(OLD_PHONE, a.id))?.likedAt, r);
  r = await heart(OTHER, a.productCode!, { token: TOKEN, liked: true });
  check("this shop's proof on another shop saves nothing there", r.data?.data?.saved === false, r);
  r = await heart(C, a.productCode!, { token: 'x'.repeat(40), liked: true });
  check('a made-up token saves nothing', r.data?.data?.saved === false, r);
  r = await heart(C, a.productCode!, { token: { $ne: null }, liked: true });
  check('a token that is not text: nothing saved, no crash', r.status === 200 && r.data?.data?.saved === false, r);

  console.log('\nODD INPUT');
  r = await heart(C, 'NO-SUCH-CODE', { token: TOKEN, liked: true });
  check('a code that does not exist: nothing saved, no crash', r.status === 200 && r.data?.data?.saved === false, r);
  r = await heart(C, a.productCode!, { token: TOKEN, liked: true, variant: otherShopVariant?.variantCode ?? 'V-ELSEWHERE', source: 'label-sheet' });
  let ra = await row(PHONE, a.id);
  check("another shop's (or no) colour code: saved for the piece, no colour taken from elsewhere", r.data?.data?.saved === true && ra?.variantId === null, ra);
  r = await heart(C, b.productCode!, { token: TOKEN, liked: true, source: "label-sheet'; drop table x;--" });
  check('a strange source is just online, never the shop, no crash', r.status === 200 && (await row(PHONE, b.id))?.likedFrom === 'ONLINE', await row(PHONE, b.id));
  r = await heart(C, c.productCode!, { token: TOKEN, liked: true, source: ['label-sheet'] });
  check('a source that is a list is online too', r.status === 200 && (await row(PHONE, c.id))?.likedFrom === 'ONLINE', await row(PHONE, c.id));
  r = await heart(C, c.productCode!, { token: TOKEN, liked: 'no' });
  check('liked: "no" (not false) still counts as a heart, as the page sends booleans only', (await row(PHONE, c.id))?.likedAt !== null);

  console.log('\nSAVED ONCE, TAPPED AGAIN');
  await heart(C, a.productCode!, { token: TOKEN, liked: false });
  await heart(C, a.productCode!, { token: TOKEN, liked: true, source: 'label-sheet', variant: a.variants[0].variantCode });
  ra = await row(PHONE, a.id);
  const firstAt = ra?.likedAt?.getTime();
  await new Promise(res => setTimeout(res, 1100));
  r = await heart(C, a.productCode!, { token: TOKEN, liked: true, source: 'storefront', variant: a.variants[0].variantCode });
  ra = await row(PHONE, a.id);
  check('hearted again while already saved: still "saved in the shop", on the first date', ra?.likedFrom === 'SHOP' && ra?.likedAt?.getTime() === firstAt, { ra, firstAt });
  if (a.variants[1]) {
    await heart(C, a.productCode!, { token: TOKEN, liked: true, source: 'label-sheet', variant: a.variants[1].variantCode });
    ra = await row(PHONE, a.id);
    check('another colour hearted: that colour is shown, the first date kept', ra?.variantId === a.variants[1].id && ra?.likedAt?.getTime() === firstAt, ra);
  }
  await Promise.all(Array.from({ length: 12 }, (_, i) => heart(C, b.productCode!, { token: TOKEN, liked: i % 2 === 0 })));
  const rows = await prisma.shopProductView.count({ where: { clientId: C, phone: PHONE, productId: b.id } });
  check('12 taps at the same moment: one row, no error', rows === 1);
  r = await heart(C, b.productCode!, { token: TOKEN, liked: false });
  r = await heart(C, b.productCode!, { token: TOKEN, liked: false });
  check('un-heart twice: fine, still not saved', r.status === 200 && (await row(PHONE, b.id))?.likedAt === null);

  console.log('\nCRM FEED, ODD NUMBERS');
  for (const form of [PHONE, PHONE.slice(3), `0${PHONE.slice(3)}`, `91${PHONE.slice(3)}`, `+91 ${PHONE.slice(3, 8)} ${PHONE.slice(8)}`]) {
    r = await feed(`phone=${encodeURIComponent(form)}`);
    check(`the number written as "${form}" finds her`, r.status === 200 && (r.data?.data?.pieces?.length ?? 0) >= 1, r);
  }
  r = await feed('');
  check('no number: 400 in words', r.status === 400 && typeof r.data?.message === 'string' && !/went wrong/i.test(r.data.message), r);
  r = await feed('phone=abc');
  check('letters: 400 in words', r.status === 400 && !/went wrong/i.test(r.data?.message ?? ''), r);
  r = await feed(`phone=${encodeURIComponent(PHONE)}&phone=${encodeURIComponent(PHONE)}`);
  check('the number sent twice: a clear answer, never a 500', r.status === 200 || r.status === 400, r);
  r = await feed(`phone[$gt]=1`);
  check('an object for a number: 400, never a 500', r.status === 400, r);

  console.log('\nWHAT THE FEED LEAVES OUT');
  const many = products.filter(p => p.variants.length).slice(0, 25);
  for (const p of many) await prisma.shopProductView.upsert({ where: { clientId_phone_productId: { clientId: C, phone: PHONE, productId: p.id } }, create: { clientId: C, phone: PHONE, productId: p.id, likedAt: new Date(), likedFrom: 'ONLINE' }, update: { likedAt: new Date() } });
  r = await feed(`phone=${encodeURIComponent(PHONE)}`);
  const got = r.data?.data?.pieces ?? [];
  check('never more than 20', got.length <= 20, got.length);
  check('newest first', got.every((p: any, i: number) => i === 0 || Date.parse(got[i - 1].savedAt) >= Date.parse(p.savedAt)), got.map((p: any) => p.savedAt));
  await prisma.shopProductView.update({ where: { clientId_phone_productId: { clientId: C, phone: PHONE, productId: c.id } }, data: { likedAt: new Date(Date.now() - 181 * 86400000) } });
  r = await feed(`phone=${encodeURIComponent(PHONE)}`);
  check('saved over 180 days ago: left out', !(r.data?.data?.pieces ?? []).some((p: any) => p.productCode === c.productCode));
  await prisma.product.update({ where: { id: b.id }, data: { trashedAt: new Date() } }); undo.push(() => prisma.product.update({ where: { id: b.id }, data: { trashedAt: null } }));
  await prisma.shopProductView.update({ where: { clientId_phone_productId: { clientId: C, phone: PHONE, productId: b.id } }, data: { likedAt: new Date() } });
  r = await feed(`phone=${encodeURIComponent(PHONE)}`);
  check('a piece moved to the bin: left out', !(r.data?.data?.pieces ?? []).some((p: any) => p.productCode === b.productCode));
  check("...and out of her online saved list", !(await liked(C, PHONE)).some(l => l.productCode === b.productCode));

  console.log('\nBOUGHT OR NOT');
  const draft = await prisma.salesOrder.findFirst({ where: { clientId: C, status: { in: ['DRAFT', 'CANCELLED'] }, customer: { phone: { not: null } } }, select: { status: true, createdAt: true, customer: { select: { phone: true } }, items: { select: { variant: { select: { productId: true, product: { select: { productCode: true } } } } } } } });
  if (draft?.customer.phone) {
    const pid = draft.items[0].variant.productId, ph = draft.customer.phone;
    const before = await prisma.shopProductView.findUnique({ where: { clientId_phone_productId: { clientId: C, phone: ph, productId: pid } } });
    await prisma.shopProductView.upsert({ where: { clientId_phone_productId: { clientId: C, phone: ph, productId: pid } }, create: { clientId: C, phone: ph, productId: pid, likedAt: new Date(draft.createdAt.getTime() - 60000), likedFrom: 'SHOP' }, update: { likedAt: new Date(draft.createdAt.getTime() - 60000), likedFrom: 'SHOP' } });
    undo.push(async () => { if (before) await prisma.shopProductView.update({ where: { id: before.id }, data: { likedAt: before.likedAt, likedFrom: before.likedFrom } }); else await prisma.shopProductView.deleteMany({ where: { clientId: C, phone: ph, productId: pid } }); });
    r = await feed(`phone=${encodeURIComponent(ph)}`);
    check(`a ${draft.status.toLowerCase()} bill is not a purchase: the piece stays saved`, (r.data?.data?.pieces ?? []).some((p: any) => p.productCode === draft.items[0].variant.product.productCode), r.data?.data?.pieces?.map((p: any) => p.productCode));
  } else console.log('  (no draft or cancelled bill in the demo shop: skipped)');
}

main().catch(e => { failures.push(`the test stopped :: ${e?.message ?? e}`); console.log('  FAIL the test stopped ::', e?.message ?? e); })
  .finally(async () => {
    for (const u of undo.reverse()) await u().catch(e => console.log('  (cleanup)', e?.message));
    console.log(`\n${passed} passed, ${failures.length} failed`);
    await prisma.$disconnect();
    process.exit(failures.length ? 1 : 0);
  });

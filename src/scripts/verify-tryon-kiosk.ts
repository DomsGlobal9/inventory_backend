/**
 * The shop-floor try-on kiosk (TryOn2Buy), 2 Dec 2026 (services/tryon-kiosk, routes/service-tryon-kiosk). LOCAL ONLY,
 * against the real local server, with a pass signed by the kiosk TEST key (dev-keys/kiosk-test.pem, registered on
 * 4036 as tryon/kiosk-test-1, held to the scope "tryon-kiosk"):
 *
 *   A. off by default: the shop sees on:false, the link cannot be made, the door answers 403 KIOSK_OFF
 *   B. the switch (Platform Console's service) on; the link: a sales person cannot make one (owner/admin only)
 *   C. verify: unknown 404, expired 404, a pass without the scope 403, a pass over 10 minutes 401; a good one
 *      answers the shop, burns the token (second use 410), and two at once give exactly one 200
 *   D. the catalogue: try-on garments only (saree, kurti; a dupatta is not), published only (no draft, no binned),
 *      till-only pieces included, colours with stock only (none in stock -> the piece is not there), the garment
 *      photo the tag fitting room uses (the colour's FRONT view), the shop's part photos by slot, a flat-lay never
 *      the display photo, cloth by the metre left out; filters, counts, pages
 *   E. allowance: check says allowed; usage counts ONCE per requestId (a retry 200 and nothing more); a bad
 *      requestId 400; another shop's piece 404; at the monthly limit check is 403 LIMIT
 *   F. hearts: on, on, off -> daily total 1
 *   G. walls: a pass naming another shop with the kiosk off is refused; switched off again -> 403 at once
 *
 *   DATABASE_URL/DIRECT_URL=local VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-tryon-kiosk.ts
 */
import fs from 'fs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop } from './lib/throwaway-shop';
import { productImportService, ImportRow } from '../services/product-import.service';
import { setKioskOn } from '../services/tryon-kiosk';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
const DOOR = `${BASE}/service/tryon`;
const KEY = fs.readFileSync('dev-keys/kiosk-test.pem', 'utf8');
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 500)}`}`); };
const pass = (o: { clientId?: string; scope?: string[]; life?: number; kid?: string } = {}) => jwt.sign(
  { sub: 'tryon-kiosk', scope: o.scope ?? ['tryon-kiosk'], ...(o.clientId ? { clientId: o.clientId } : {}) },
  KEY, { algorithm: 'RS256', keyid: o.kid ?? 'kiosk-test-1', issuer: 'tryon', audience: 'inventory', expiresIn: o.life ?? 300 }
);
const call = async (path: string, init: { method?: string; body?: unknown; token?: string | null; cookie?: string } = {}) => {
  const r = await fetch(path.startsWith('http') ? path : `${DOOR}${path}`, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...(init.cookie ? { Cookie: `token=${init.cookie}`, Origin: 'http://localhost:5183' } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined
  });
  let j: any = null; try { j = await r.json(); } catch { /* not json */ }
  return { status: r.status, body: j };
};
const HELD = ['product:view', 'product:create', 'product:update', 'cost:manage', 'inventory:adjust', 'inventory:view', 'product:delete'];
let n = 0;
const R = (o: Partial<ImportRow>): ImportRow => ({ rowNumber: ++n + 1, ...o } as ImportRow);
const img = (productId: string, url: string, o: Record<string, unknown> = {}) => prisma.productImage.create({ data: { productId, url, imageType: 'GALLERY', ...o } as any });

async function run() {
  const shop = await makeThrowawayShop('Kiosk');
  const other = await makeThrowawayShop('KioskOther');
  const C = shop.clientId;
  try {
    // A small shop: a saree in Red (stock) + Green (no stock), a till-only kurti, a dupatta, a draft saree, cloth.
    const rows = [
      R({ productKey: 'k-saree', title: 'Kiosk Silk Saree', category: 'WOMEN', dressType: 'Saree', basePrice: 9000, size: 'Free Size', color: 'Red', quantity: 2 }),
      R({ productKey: 'k-saree', size: 'Free Size', color: 'Green', quantity: 0 }),
      R({ productKey: 'k-kurti', title: 'Kiosk Cotton Kurti', category: 'WOMEN', dressType: 'Kurti', basePrice: 1200, size: 'M', quantity: 3 }),
      R({ productKey: 'k-kurti', size: 'S', quantity: 1 }),
      R({ productKey: 'k-kurti', size: 'L', quantity: 0 }),
      R({ productKey: 'k-dupatta', title: 'Kiosk Dupatta', category: 'WOMEN', dressType: 'Dupatta', basePrice: 700, size: 'Free Size', color: 'Pink', quantity: 4 }),
      R({ productKey: 'k-draft', title: 'Kiosk Draft Saree', category: 'WOMEN', dressType: 'Saree', basePrice: 5000, size: 'Free Size', color: 'Blue', quantity: 1 }),
      R({ productKey: 'k-cloth', title: 'Kiosk Cloth', category: 'WOMEN', dressType: 'Saree', basePrice: 400, size: 'Free Size', color: 'White', quantity: 9 })
    ];
    const plan: any = await productImportService.plan(C, rows, HELD);
    const done: any = await productImportService.apply(C, rows, HELD, undefined, plan.fingerprint);
    const prods = await prisma.product.findMany({ where: { id: { in: done.productIds } }, select: { id: true, title: true, productCode: true, variants: { select: { id: true, variantCode: true, colorName: true } } } });
    const P = (t: string) => prods.find(p => p.title === t)!;
    const saree = P('Kiosk Silk Saree'), kurti = P('Kiosk Cotton Kurti'), dupatta = P('Kiosk Dupatta'), draft = P('Kiosk Draft Saree'), cloth = P('Kiosk Cloth');
    const red = saree.variants.find(v => v.colorName === 'Red')!, green = saree.variants.find(v => v.colorName === 'Green')!;
    await prisma.product.updateMany({ where: { id: { in: [saree.id, kurti.id, dupatta.id, cloth.id] } }, data: { status: 'ACTIVE' } });
    await prisma.product.update({ where: { id: kurti.id }, data: { sellOnline: false } });
    await prisma.product.update({ where: { id: cloth.id }, data: { soldBy: 'METRE' as any } });
    await img(saree.id, 'https://img.test/red-own.jpg', { variantId: red.id, isPrimary: true });
    await img(saree.id, 'https://img.test/red-front.jpg', { variantId: red.id, view: 'front', generated: true, orderIndex: 1 });
    await img(saree.id, 'https://img.test/red-blouse.jpg', { variantId: red.id, slot: 'blouse', imageType: 'RAW_UPLOAD' });
    await img(saree.id, 'https://img.test/red-drape.jpg', { variantId: red.id, slot: 'saree', imageType: 'RAW_UPLOAD' });
    await img(saree.id, 'https://img.test/green.jpg', { variantId: green.id });
    await img(kurti.id, 'https://img.test/kurti.jpg', { isPrimary: true });
    await img(dupatta.id, 'https://img.test/dupatta.jpg');
    await img(draft.id, 'https://img.test/draft.jpg');
    await img(cloth.id, 'https://img.test/cloth.jpg');

    console.log('A. OFF BY DEFAULT');
    const st0 = await call(`${BASE}/services/tryon-kiosk`, { cookie: shop.tokens.SUPER_ADMIN });
    check('the shop sees the kiosk off (nothing to show)', st0.status === 200 && st0.body?.data?.on === false, st0);
    const l0 = await call(`${BASE}/services/tryon-kiosk/link`, { method: 'POST', cookie: shop.tokens.SUPER_ADMIN, body: {} });
    check(`no link while it is off (${l0.status} ${l0.body?.error})`, l0.status === 403 && l0.body?.error === 'KIOSK_OFF', l0);
    const c0 = await call('/catalogue', { token: pass({ clientId: C }) });
    check(`the door answers 403 KIOSK_OFF (${c0.status})`, c0.status === 403 && c0.body?.error === 'KIOSK_OFF', c0);

    console.log('B. SWITCHED ON; THE LINK');
    await setKioskOn(C, true, 'verify');
    const st1 = await call(`${BASE}/services/tryon-kiosk`, { cookie: shop.tokens.SUPER_ADMIN });
    check('on: the shop sees it, not linked yet', st1.body?.data?.on === true && st1.body?.data?.linked === false, st1);
    const ls = await call(`${BASE}/services/tryon-kiosk/link`, { method: 'POST', cookie: shop.tokens.SALES, body: {} });
    check(`a sales person cannot make a link (${ls.status})`, ls.status === 403, ls);
    const c1 = await call('/catalogue', { token: pass({ clientId: C }) });
    check(`on but not linked: 403 KIOSK_NOT_LINKED (${c1.status})`, c1.status === 403 && c1.body?.error === 'KIOSK_NOT_LINKED', c1);
    const l1 = await call(`${BASE}/services/tryon-kiosk/link`, { method: 'POST', cookie: shop.tokens.SUPER_ADMIN, body: {} });
    const url = String(l1.body?.data?.url ?? '');
    const token = new URL(url).searchParams.get('link') ?? '';
    check(`the owner gets a one-time link to TryOn2Buy (${url.slice(0, 48)}…)`, l1.status === 200 && url.startsWith('https://www.tryon2buy.com/vendor/kiosk?link=') && token.length >= 30, l1);

    console.log('C. VERIFYING THE LINK');
    check('an unknown token: 404', (await call('/kiosk-link/verify', { token: pass(), body: { token: 'x'.repeat(32) } })).status === 404);
    check('a pass without the kiosk scope: refused', [401, 403].includes((await call('/kiosk-link/verify', { token: pass({ scope: ['product:view'] }), body: { token } })).status));
    check('a pass over 10 minutes: 401', (await call('/kiosk-link/verify', { token: pass({ life: 3600 }), body: { token } })).status === 401);
    check('no pass: 401', (await call('/kiosk-link/verify', { body: { token } })).status === 401);
    const v1 = await call('/kiosk-link/verify', { token: pass(), body: { token } });
    check(`a good one answers the shop (${JSON.stringify(v1.body?.data)?.slice(0, 120)})`, v1.status === 200 && v1.body?.data?.clientId === C && 'shopName' in v1.body.data && 'slug' in v1.body.data && !!v1.body.data.linkedBy, v1);
    const v2 = await call('/kiosk-link/verify', { token: pass(), body: { token } });
    check(`used again: 410 (${v2.body?.message})`, v2.status === 410, v2);
    // Verified is not linked: only the module's confirm (after it accepted) links the shop.
    const notYet = await call('/catalogue', { token: pass({ clientId: C }) });
    check(`verified but not confirmed: still KIOSK_NOT_LINKED (${notYet.status})`, notYet.status === 403 && notYet.body?.error === 'KIOSK_NOT_LINKED', notYet);
    check('confirm with a token nobody verified: 404', (await call('/kiosk-link/confirm', { token: pass(), body: { token: 'y'.repeat(32) } })).status === 404);
    const cf1 = await call('/kiosk-link/confirm', { token: pass(), body: { token } });
    const cf2 = await call('/kiosk-link/confirm', { token: pass(), body: { token } });
    check(`confirm links the shop; a second confirm answers the same (${cf1.status}, ${cf2.status})`, cf1.status === 200 && cf1.body?.data?.linked === true && cf2.status === 200, { cf1: cf1.body, cf2: cf2.body });
    const l2 = await call(`${BASE}/services/tryon-kiosk/link`, { method: 'POST', cookie: shop.tokens.SUPER_ADMIN, body: {} });
    const t2 = new URL(l2.body.data.url).searchParams.get('link')!;
    const both = await Promise.all([1, 2, 3].map(() => call('/kiosk-link/verify', { token: pass(), body: { token: t2 } })));
    check(`three at once: exactly one 200 (${both.map(b => b.status).join(', ')})`, both.filter(b => b.status === 200).length === 1 && both.filter(b => b.status === 410).length === 2, both.map(b => b.status));
    // That second link was verified but NOT confirmed (the module refused it): the shop keeps its first link.
    const kNow = await prisma.tryOnKiosk.findUnique({ where: { clientId: C }, select: { linkedAt: true } });
    const firstConfirm = await prisma.tryOnKioskLink.findFirst({ where: { clientId: C, confirmedAt: { not: null } }, select: { confirmedAt: true } });
    check('a verified-but-refused second link does not change who linked the shop', !!kNow?.linkedAt && kNow.linkedAt.getTime() === firstConfirm?.confirmedAt?.getTime());
    const l3 = await call(`${BASE}/services/tryon-kiosk/link`, { method: 'POST', cookie: shop.tokens.SUPER_ADMIN, body: {} });
    const t3 = new URL(l3.body.data.url).searchParams.get('link')!;
    await prisma.tryOnKioskLink.updateMany({ where: { clientId: C, usedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    check('an expired one: 404', (await call('/kiosk-link/verify', { token: pass(), body: { token: t3 } })).status === 404);
    check('the shop now shows it linked', (await call(`${BASE}/services/tryon-kiosk`, { cookie: shop.tokens.SUPER_ADMIN })).body?.data?.linked === true);

    console.log('D. THE CATALOGUE');
    const cat = await call('/catalogue', { token: pass({ clientId: C }) });
    const items = cat.body?.data?.items ?? [];
    const codes = items.map((i: any) => i.title);
    check(`only try-on garments, published, by the piece: ${codes.join(', ')}`, cat.status === 200 && codes.length === 2 && codes.includes('Kiosk Silk Saree') && codes.includes('Kiosk Cotton Kurti'), cat.body);
    const s = items.find((i: any) => i.title === 'Kiosk Silk Saree');
    check(`the saree: only Red (Green has no stock) (${s?.colours?.map((c: any) => c.name).join(', ')})`, s?.colours?.length === 1 && s.colours[0].name === 'Red' && s.colours[0].variantCode === red.variantCode, s);
    const g = s?.colours?.[0]?.garment;
    check(`the garment is what the tag fitting room uses: SAREE + the Red FRONT view (${g?.front})`, g?.category === 'SAREE' && g?.front === 'https://img.test/red-front.jpg', g);
    check(`the shop's part photos by slot (${JSON.stringify(g?.parts)})`, g?.parts?.blouse === 'https://img.test/red-blouse.jpg' && g?.parts?.saree === 'https://img.test/red-drape.jpg', g);
    check(`the display photo is the colour's own, never a flat-lay (${s?.colours?.[0]?.photo})`, s?.colours?.[0]?.photo === 'https://img.test/red-own.jpg', s?.colours?.[0]);
    const k = items.find((i: any) => i.title === 'Kiosk Cotton Kurti');
    check(`the till-only kurti (no colours) is ONE entry, KURTHI, sizes in stock only (${k?.colours?.map((c: any) => c.sizes.join('+')).join(' / ')})`,
      k?.colours?.length === 1 && k.colours[0].garment?.category === 'KURTHI' && [...k.colours[0].sizes].sort().join(',') === 'M,S', k);
    const counts = cat.body?.data?.counts;
    check(`counts (${JSON.stringify(counts)})`, counts?.dressTypes?.Saree === 1 && counts?.dressTypes?.Kurti === 1 && counts?.colours?.Red === 1 && !counts?.dressTypes?.Dupatta, counts);
    check('filter by type', (await call('/catalogue?dressType=kurti', { token: pass({ clientId: C }) })).body?.data?.items?.map((i: any) => i.title).join() === 'Kiosk Cotton Kurti');
    check('filter by colour', (await call('/catalogue?colour=red', { token: pass({ clientId: C }) })).body?.data?.items?.map((i: any) => i.title).join() === 'Kiosk Silk Saree');
    const p1 = await call('/catalogue?pageSize=1&page=2', { token: pass({ clientId: C }) });
    check('pages: page 2 of size 1 has one, total 2', p1.body?.data?.items?.length === 1 && p1.body?.data?.total === 2, p1.body?.data);
    await prisma.product.update({ where: { id: kurti.id }, data: { trashedAt: new Date(), status: 'TRASHED' as any } });
    check('a binned piece leaves the catalogue', !(await call('/catalogue', { token: pass({ clientId: C }) })).body?.data?.items?.some((i: any) => i.title === 'Kiosk Cotton Kurti'));

    console.log('E. THE ALLOWANCE');
    const ok = await call('/usage/check', { token: pass({ clientId: C }), body: {} });
    check(`check: allowed (${JSON.stringify(ok.body?.data)})`, ok.status === 200 && ok.body?.data?.allowed === true, ok);
    const rid = crypto.randomUUID();
    const before = await prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM tryon_kiosk_uses WHERE client_id = ${C}`;
    const u1 = await call('/usage', { token: pass({ clientId: C }), body: { requestId: rid, productCode: saree.productCode, variant: red.variantCode } });
    const u2 = await call('/usage', { token: pass({ clientId: C }), body: { requestId: rid, productCode: saree.productCode, variant: red.variantCode } });
    const after = await prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM tryon_kiosk_uses WHERE client_id = ${C}`;
    check(`usage counted once for one requestId (first ${u1.body?.data?.counted}, retry ${u2.body?.data?.counted})`, u1.status === 200 && u2.status === 200 && u1.body.data.counted === true && u2.body.data.counted === false && after[0].n - before[0].n === 1, { u1: u1.body, u2: u2.body });
    const day = await prisma.$queryRaw<{ completed: number }[]>`SELECT completed FROM garment_tryon_days WHERE client_id = ${C} AND product_id = ${saree.id} AND place = 'KIOSK'`;
    check('the per-garment count has 1 KIOSK try-on of the Red saree', day[0]?.completed === 1, day);
    check('a requestId that is not a uuid: 400', (await call('/usage', { token: pass({ clientId: C }), body: { requestId: 'abc', productCode: saree.productCode } })).status === 400);
    const otherCode = (await prisma.product.findFirst({ where: { clientId: other.clientId }, select: { productCode: true } }))?.productCode ?? 'NOPE';
    check("another shop's piece: 404", (await call('/usage', { token: pass({ clientId: C }), body: { requestId: crypto.randomUUID(), productCode: otherCode } })).status === 404);
    await prisma.clientServiceLimit.upsert({ where: { uq_client_service_limit: { clientId: C, service: 'SHOPPER_TRYON' } }, create: { clientId: C, service: 'SHOPPER_TRYON', monthlyLimit: 1, updatedByAdmin: 'verify' }, update: { monthlyLimit: 1 } });
    const lim = await call('/usage/check', { token: pass({ clientId: C }), body: {} });
    check(`at the monthly limit: 403 LIMIT, in words ("${lim.body?.message}")`, lim.status === 403 && lim.body?.error === 'LIMIT' && /used its/.test(lim.body?.message ?? ''), lim);

    console.log('F. HEARTS');
    for (const liked of [true, true, false]) await call('/liked', { token: pass({ clientId: C }), body: { productCode: saree.productCode, variant: red.variantCode, liked } });
    const h = await prisma.$queryRaw<{ hearts: number }[]>`SELECT hearts FROM tryon_kiosk_heart_days WHERE client_id = ${C} AND product_id = ${saree.id}`;
    check(`on, on, off -> 1 heart today (${h[0]?.hearts})`, h[0]?.hearts === 1, h);

    console.log('G. THE WALLS');
    check('a pass naming a shop with the kiosk off: 403', (await call('/catalogue', { token: pass({ clientId: other.clientId }) })).status === 403);
    check('an unknown kiosk route: 404 in words', (await call('/generate', { token: pass({ clientId: C }), body: {} })).status === 404);
    await setKioskOn(C, false, 'verify');
    const off = await call('/catalogue', { token: pass({ clientId: C }) });
    check(`switched off again: 403 at once (${off.status})`, off.status === 403 && off.body?.error === 'KIOSK_OFF', off);
    check('and the shop sees it off', (await call(`${BASE}/services/tryon-kiosk`, { cookie: shop.tokens.SUPER_ADMIN })).body?.data?.on === false);
  } finally {
    await prisma.$executeRaw`DELETE FROM tryon_kiosk_heart_days WHERE client_id IN (${shop.clientId}, ${other.clientId})`;
    await prisma.tryOnKioskUse.deleteMany({ where: { clientId: { in: [shop.clientId, other.clientId] } } });
    await prisma.tryOnKioskLink.deleteMany({ where: { clientId: { in: [shop.clientId, other.clientId] } } });
    await prisma.tryOnKiosk.deleteMany({ where: { clientId: { in: [shop.clientId, other.clientId] } } });
    await prisma.clientServiceLimit.deleteMany({ where: { clientId: shop.clientId } });
    await shop.remove(); await other.remove();
  }
}

run().catch(e => { bad++; console.error('STOPPED:', e); }).finally(async () => { console.log(`${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

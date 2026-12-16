/**
 * Fabric details in Inventory itself (16 Dec 2026): products saved from our own screens, the online shop's product
 * page and the till's catalogue. LOCAL ONLY, against the real local server (cookie sign-in, as the screens do):
 *   A. a fabric shop saves a saree with its details and a type; the words come back as keys and labels
 *   B. one detail changed, one cleared, the rest kept; the form's columns (saree type, border...) keep the details in step,
 *      and a shop's own free text in a column is never rewritten
 *   C. a new kind drops the old kind's type; a length out of range is refused in words
 *   D. a shop that does NOT sell fabric: saving still works, no lists are given to it
 *   E. what a shopper reads (moreDetails on one product) and what the till reads (moreDetails, kindType, fabricDetails)
 *
 *   DATABASE_URL/DIRECT_URL=local VERIFY_API_URL=http://localhost:4027/api/v1 npx tsx src/scripts/verify-fabric-details-inventory.ts
 */
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import { storefrontCatalogueService } from '../services/storefront-catalogue.service';
import { listForPos } from '../services/pos/pos-catalogue.service';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4027/api/v1';
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ` :: ${JSON.stringify(d)?.slice(0, 600)}`}`); };
const words = (m: unknown) => typeof m === 'string' && m.length > 10 && !/prisma|undefined|stack|TypeError|\bat \w+ \(/i.test(m);

async function call(token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(BASE + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Cookie: `token=${token}`, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } });
  let j: any = null; try { j = await r.json(); } catch { /* none */ }
  return { status: r.status, data: j?.data, message: j?.message ?? j?.error?.message };
}
const saree = (extra: Record<string, unknown> = {}) => ({
  title: 'Kanchi pattu saree', category: 'WOMEN', productType: 'UNSTITCHED', dressType: 'Saree', basePrice: 18500, status: 'ACTIVE',
  fabric: 'Pure silk (mulberry)', weave: 'Kanchipuram', border: 'Temple (gopuram / muggu)', occasions: ['Wedding / muhurtham'], ...extra
});

async function run() {
  const made: string[] = [];
  try {
    const shop = await makeThrowawayShop('FabricInv'); made.push(shop.clientId);
    await prisma.clientSettings.upsert({ where: { clientId: shop.clientId }, create: { clientId: shop.clientId, fabricsOn: true, sells: 'BOTH' } as any, update: { fabricsOn: true, sells: 'BOTH' } as any });
    const T = shop.tokens.SUPER_ADMIN;
    await call(T, 'GET', '/catalog/config');   // the screens' first read gives the lists

    console.log('A. A SAREE WITH ITS DETAILS, FROM OUR OWN SCREENS');
    const a = await call(T, 'POST', '/products', saree({ fabricDetails: { weaving: 'Handloom', zari: 'Pure / real zari', zariColour: 'Gold', pallu: 'Rich / grand pallu', borderWidth: 'Broad (over 4 in)', sareeLengthM: 5.5, blouseLengthM: 0.8, silkMarkNo: 'SM 0042 1187' } }));
    const id = a.data?.id;
    check(`saved (${a.status})`, a.status === 201 && !!id, a);
    const p1: any = await prisma.product.findUnique({ where: { id } });
    const fd = p1?.fabricDetails ?? {};
    check('the details are stored as keys (HANDLOOM, PURE, GOLD, RICH, BROAD) with the numbers and the Silk Mark number', fd.weaving?.key === 'HANDLOOM' && fd.zari?.key === 'PURE' && fd.zariColour?.key === 'GOLD' && fd.pallu?.key === 'RICH' && fd.borderWidth?.key === 'BROAD' && fd.sareeLengthM === 5.5 && fd.blouseLengthM === 0.8 && fd.silkMarkNo === 'SM 0042 1187', fd);
    // This shop's starting list already has its own words (Silk, Temple border, Butta): those are used, never doubled.
    const own = async (type: string, key: string) => (await prisma.clientCatalogItem.findFirst({ where: { clientId: shop.clientId, type, value: key } }))?.metadata as any;
    const mat = await own('MATERIAL', fd.material?.key), brdRow = await own('BORDER', fd.border?.key);
    check('the columns the form sent are carried into the details, in the shop\'s own words where it has them (its Silk, its Temple border)', fd.weave?.key === 'KANCHIPURAM' && (fd.material?.key === 'PURE_SILK' || mat?.sameAs === 'PURE_SILK') && (fd.border?.key === 'TEMPLE' || brdRow?.sameAs === 'TEMPLE') && fd.occasions?.[0]?.key === 'WEDDING', { fd, mat, brdRow });
    check('the Fabric column keeps exactly what the form sent', p1.fabric === 'Pure silk (mulberry)', p1.fabric);
    const got = await call(T, 'GET', `/products/${id}`);
    check('reading the product gives fabricDetails back to the screen', got.status === 200 && got.data?.fabricDetails?.zari?.key === 'PURE', got.data?.fabricDetails);

    console.log('B. CHANGE ONE, CLEAR ONE, KEEP THE REST; COLUMNS IN STEP');
    const b1 = await call(T, 'PATCH', `/products/${id}`, { fabricDetails: { pallu: 'Contrast pallu', zariColour: null } });
    const p2: any = await prisma.product.findUnique({ where: { id } });
    check(`pallu CONTRAST, zari colour gone, the rest kept (${b1.status})`, b1.status === 200 && p2.fabricDetails.pallu?.key === 'CONTRAST' && !('zariColour' in p2.fabricDetails) && p2.fabricDetails.zari?.key === 'PURE' && p2.fabricDetails.silkMarkNo === 'SM 0042 1187', p2.fabricDetails);
    await call(T, 'PATCH', `/products/${id}`, { weave: 'Banarasi' });
    const p3: any = await prisma.product.findUnique({ where: { id } });
    check('changing the Saree type on the form changes the details too (KANCHIPURAM -> BANARASI), nothing else moves', p3.weave === 'Banarasi' && p3.fabricDetails.weave?.key === 'BANARASI' && p3.fabricDetails.pallu?.key === 'CONTRAST', { weave: p3.weave, fd: p3.fabricDetails.weave });
    await call(T, 'PATCH', `/products/${id}`, { craft: 'Hand painted kalamkari with mirror and stone work done by our own artisans in Machilipatnam' });
    const p4: any = await prisma.product.findUnique({ where: { id } });
    check("a long craft text of the shop's own is kept exactly in its column", p4.craft === 'Hand painted kalamkari with mirror and stone work done by our own artisans in Machilipatnam', p4.craft);
    await call(T, 'PATCH', `/products/${id}`, { fabricDetails: { body: 'buttis' } });
    const p5: any = await prisma.product.findUnique({ where: { id } });
    const bodyRow = await own('PATTERN', p5.fabricDetails.body?.key);
    check('a detail sent as a spelling ("buttis") fills the Pattern column with the shop\'s own word for it', !!p5.pattern && (p5.fabricDetails.body?.key === 'BUTTAS' || bodyRow?.sameAs === 'BUTTAS') && (await prisma.clientCatalogItem.findFirst({ where: { clientId: shop.clientId, type: 'PATTERN', value: p5.fabricDetails.body?.key } }))?.label === p5.pattern, { pattern: p5.pattern, body: p5.fabricDetails.body });

    console.log('C. KIND TYPES AND LENGTHS');
    const brd = await call(T, 'POST', '/products', { title: 'Temple zari border', category: 'WOMEN', productType: 'UNSTITCHED', basePrice: 12000, status: 'ACTIVE', soldBy: 'METRE', kind: 'BORDER', kindType: 'Ganga Jamuna' });
    const pb: any = brd.data?.id ? await prisma.product.findUnique({ where: { id: brd.data.id } }) : null;
    check(`a border by the metre with its type: GANGA_JAMUNA (${brd.status})`, brd.status === 201 && pb?.kindType?.key === 'GANGA_JAMUNA', { s: brd.status, m: brd.message, kt: pb?.kindType });
    if (pb) {
      await call(T, 'PATCH', `/products/${pb.id}`, { kind: 'LACE_TRIM' });
      const pb2: any = await prisma.product.findUnique({ where: { id: pb.id } });
      check('a new kind drops the old kind\'s type', pb2.kind === 'LACE_TRIM' && pb2.kindType === null, { kind: pb2.kind, kt: pb2.kindType });
    }
    const len = await call(T, 'PATCH', `/products/${id}`, { fabricDetails: { sareeLengthM: 40 } });
    check(`a 40 m saree is refused in words (${len.status})`, len.status === 400 && words(len.message) && /between 1 and 12/.test(len.message), len);
    const zc = await call(T, 'PATCH', `/products/${id}`, { fabricDetails: { zariColour: 'Purple' } });
    check(`a zari colour not in the shop's list is refused, naming the list (${zc.status})`, zc.status === 400 && /not one of/.test(zc.message ?? ''), zc);
    const kt = await call(T, 'PATCH', `/products/${id}`, { kindType: 'Temple' });
    check(`a type on a product with no kind is refused in words (${kt.status})`, kt.status === 400 && words(kt.message), kt);

    console.log('D. A SHOP THAT DOES NOT SELL FABRIC');
    const plain = await makeThrowawayShop('NoFabric'); made.push(plain.clientId);
    const pl = await call(plain.tokens.SUPER_ADMIN, 'POST', '/products', saree());
    await call(plain.tokens.SUPER_ADMIN, 'GET', '/catalog/config');
    const given = await prisma.clientCatalogItem.count({ where: { clientId: plain.clientId, type: { in: ['KIND_TYPE', 'PALLU', 'ZARI', 'WEAVING', 'BORDER_WIDTH', 'ZARI_COLOUR'] } } });
    const pp: any = pl.data?.id ? await prisma.product.findUnique({ where: { id: pl.data.id } }) : null;
    check(`saving works as before, nothing fabric is added to the product or the shop's lists (${pl.status}, ${given} rows)`, pl.status === 201 && given === 0 && pp?.fabricDetails === null && pp?.weave === 'Kanchipuram', { s: pl.status, given, fd: pp?.fabricDetails });

    console.log('E. WHAT A SHOPPER AND THE TILL READ');
    const loc = await prisma.stockLocation.findMany({ where: { clientId: shop.clientId }, select: { id: true } });
    const one = await storefrontCatalogueService.getProduct({ clientId: shop.clientId, locationIds: loc.map(l => l.id) } as any, p5.productCode, { withLengths: true });
    const md = Object.fromEntries((one?.moreDetails ?? []).map(d => [d.label, d.value]));
    check('the shop page gets "more details" in words: saree type, border width, pallu, zari, lengths, Silk Mark, occasion', md['Saree type'] === 'Banarasi' && md['Pallu'] === 'Contrast pallu' && md['Zari'] === 'Pure / real zari' && !!md['Pattern'] && md['Border width'] === 'Broad (over 4 in)' && md['Saree length'] === '5.5 m' && md['Blouse piece'] === '0.8 m' && md['Silk Mark'] === 'SM 0042 1187' && md['Occasion'] === 'Wedding / muhurtham', md);
    const order = (one?.moreDetails ?? []).map(d => d.label);
    check('in a sensible order (saree type before pallu before Silk Mark)', order.indexOf('Saree type') < order.indexOf('Pallu') && order.indexOf('Pallu') < order.indexOf('Silk Mark'), order);
    const list = await storefrontCatalogueService.listProducts({ clientId: shop.clientId, locationIds: loc.map(l => l.id) } as any, { limit: 10 });
    check('lists and other websites\' feeds are unchanged (no moreDetails there)', list.products.length > 0 && list.products.every((x: any) => x.moreDetails === undefined));
    const pos = await listForPos({ clientId: shop.clientId, locationIds: loc.map(l => l.id) } as any, { limit: 50 }, { units: true });
    const sp: any = pos.products.find((x: any) => x.productCode === p5.productCode);
    check('the till gets moreDetails, fabricDetails (keys and labels) and kindType for each product', !!sp && sp.moreDetails.some((d: any) => d.label === 'Silk Mark') && sp.fabricDetails?.zari?.key === 'PURE' && sp.fabricDetails.zari.label && 'kindType' in sp, { md: sp?.moreDetails?.length, fd: sp?.fabricDetails?.zari });
    const tb: any = pos.products.find((x: any) => x.productCode !== p5.productCode && x.kind === 'LACE_TRIM');
    check('a product with no details reads empty, never missing', !tb || (Array.isArray(tb.moreDetails) && tb.kindType === null));
  } finally {
    for (const c of made) await removeShop(c).catch(e => console.log('  (could not remove', c, e?.message, ')'));
    console.log(`  removed ${made.length} test shop(s)`);
  }
}

run().catch(e => { bad++; console.error('STOPPED:', e); }).finally(async () => { console.log(`${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

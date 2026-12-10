/**
 * Low stock warnings only for what CAME DOWN to its number (10 Dec 2026, the owner: "some shops have one piece of each, we
 * should not warn"), on a LOCAL server with throwaway shops:
 *   A. a shop with one piece of everything: no warning, not even when it sells; it shows as sold out
 *   B. 20 pieces: warned at 5, says so at 0, quiet again when more arrives; a wrong (negative) count is always said
 *   C. one piece, then bought in quantity: counts from then on
 *   D. every screen agrees: products list, inventory, dashboard, running low, order suggestions, the bell
 *   E. the shop's number: moves the products that follow it, not the one with its own; 0 = never; new products start with it
 *   F. one product's own number, and back to the shop's; cloth by the metre is left alone
 *   G. who may change it, and what is refused
 *   H. a product deleted forever leaves no warning behind
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4067/api/v1 npx tsx src/scripts/verify-low-stock.ts
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { inventoryMutationService } from '../services/inventory-mutation.service';
import { makeThrowawayShop, type Throwaway } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4067/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)?.slice(0, 600)}`); };
const S = Date.now().toString(36);

async function main() {
  const shop: Throwaway = await makeThrowawayShop('LowA'), other = await makeThrowawayShop('LowB');
  const C = shop.clientId;
  const call = async (method: string, p: string, data?: unknown, token = shop.tokens.SUPER_ADMIN) => {
    const r = await axios.request({ method, url: `${BASE}${p}`, data, validateStatus: () => true, timeout: 90_000, headers: { Cookie: `token=${token}`, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } });
    return { status: r.status, data: r.data?.data, body: r.data, message: r.data?.message as string | undefined };
  };
  let n = 0;
  /** A product as the Add product screen makes one: no number sent. */
  const product = async (title: string, quantity: number, soldBy = 'PIECE') => {
    const p = await prisma.product.create({ data: { clientId: C, productCode: `LOW-${S}-${++n}`, slug: `low-${S}-${n}`, title: `${title} ${S}`, category: 'WOMEN', productType: 'READY_TO_WEAR', dressType: 'Saree', basePrice: 1000, status: 'ACTIVE', publishedAt: new Date(), sellInShop: true, soldBy } as any });
    const r = await call('POST', `/products/${p.id}/variants/bulk`, { variants: [{ sku: `LOW-${S}-${n}`, size: 'Free Size', colorName: 'Red', hexCode: '#ff0000', quantity }], locationId: shop.locationId });
    const v = await prisma.productVariant.findFirst({ where: { productId: p.id } });
    if (!v) throw new Error(`no variant: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    return { pid: p.id, vid: v.id, title: p.title };
  };
  const move = (vid: string, quantityDelta: number, extra: Record<string, unknown> = {}) => inventoryMutationService.applyMovement({ clientId: C, variantId: vid, locationId: shop.locationId, quantityDelta, movementType: 'ADJUSTMENT', reason: 'MANUAL_ADJUSTMENT', createdBy: null, ...extra } as any);
  const open = async (vid: string) => (await prisma.inventoryAlert.findMany({ where: { variantId: vid, isResolved: false }, select: { type: true, currentQuantity: true } })).map(a => `${a.type}:${a.currentQuantity}`).join();
  const level = async (vid: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id: vid }, select: { reorderLevel: true, mostStock: true } }));
  /** What each screen says about one product. */
  const screens = async (x: { pid: string; vid: string; title: string }) => {
    const has = (o: unknown) => JSON.stringify(o ?? null).includes(x.vid) || JSON.stringify(o ?? null).includes(x.title);
    const [low, out, inv, over, running, order, bell] = await Promise.all([
      call('GET', '/products?facets=1&stock=low&limit=100'), call('GET', '/products?facets=1&stock=out&limit=100'),
      call('GET', `/inventory/variants?search=${encodeURIComponent(x.title)}&limit=20`), call('GET', '/dashboard/overview'), call('GET', '/analytics/running-low'), call('GET', '/reorder/suggestions').then(r => r.status === 200 ? r : call('GET', '/reorder')), call('GET', '/inventory/alerts')
    ]);
    const row = (inv.data?.items ?? inv.data ?? []).find?.((i: any) => JSON.stringify(i).includes(x.vid));
    return { statuses: [low, out, inv, over, running, order, bell].map(r => r.status).join(), low: has(low.data), out: has(out.data), inventory: row?.inventoryStatus ?? row?.status, dashboard: has(over.data?.stock?.toRestock), running: has(running.data), order: has(order.data), bell: has(bell.data) };
  };

  try {
    console.log('A. ONE PIECE OF EVERYTHING');
    const one = await product('One saree', 1);
    check('it follows the shop, and one piece was the most there ever was', (await level(one.vid)).reorderLevel === 5 && (await level(one.vid)).mostStock === 1, await level(one.vid));
    check('no warning', await open(one.vid) === '', await open(one.vid));
    let s = await screens(one);
    check('no screen calls it low, and nobody is told to buy more', !s.low && s.inventory === 'HEALTHY' && !s.dashboard && !s.running && !s.order && !s.bell, s);
    await move(one.vid, -1);
    check('sold: still no warning', await open(one.vid) === '', await open(one.vid));
    s = await screens(one);
    check('it shows as sold out, and on no list of what to buy', s.out && s.inventory === 'OUT_OF_STOCK' && !s.dashboard && !s.running && !s.order && !s.bell, s);
    const few = await product('Three sarees', 3); await move(few.vid, -2);
    check('3 pieces, 2 sold: no warning either', await open(few.vid) === '', await open(few.vid));

    console.log('B. TWENTY PIECES');
    const many = await product('Cotton blouse', 20);
    check('20: quiet', await open(many.vid) === '' && (await level(many.vid)).mostStock === 20, await level(many.vid));
    await move(many.vid, -14); check('6 left: still quiet', await open(many.vid) === '');
    await move(many.vid, -1); check('5 left: warned', await open(many.vid) === 'LOW_STOCK:5', await open(many.vid));
    s = await screens(many); check('every screen says so', s.low && s.inventory === 'LOW_STOCK' && s.dashboard && s.running && s.order && s.bell, s);
    await move(many.vid, -5); check('0 left: the warning says out of stock', await open(many.vid) === 'OUT_OF_STOCK:0', await open(many.vid));
    s = await screens(many); check('still on the lists of what to buy', s.out && s.dashboard && s.running && s.order && s.bell, s);
    await move(many.vid, 30); check('30 arrive: quiet again', await open(many.vid) === '', await open(many.vid));
    const wrong = await product('Wrong count', 1); await move(wrong.vid, -2, { allowNegative: true });
    check('a count below nothing is always said, whatever there was', await open(wrong.vid) === 'OUT_OF_STOCK:-1', await open(wrong.vid));

    console.log('C. ONE PIECE, THEN BOUGHT IN QUANTITY');
    await move(one.vid, 20); check('20 bought: quiet', await open(one.vid) === '' && (await level(one.vid)).mostStock === 20);
    await move(one.vid, -15); check('down to 5: warned now', await open(one.vid) === 'LOW_STOCK:5', await open(one.vid));

    console.log('E. THE SHOP\'S NUMBER');
    const own = await product('Own number', 40);
    let r = await call('PATCH', `/low-stock/products/${own.pid}`, { at: 15 }); check('one product gets 15 of its own', r.status === 200 && (await level(own.vid)).reorderLevel === 15, r);
    const cloth = await product('Silk cloth', 5000, 'METRE'); check('cloth starts at 10 m, not 5 cm', (await level(cloth.vid)).reorderLevel === 1000, await level(cloth.vid));
    const ten = await product('Ten now', 20); await move(ten.vid, -12); check('8 left of 20, at 5: quiet', await open(ten.vid) === '');
    r = await call('PATCH', '/low-stock', { at: 10 }); check('5 changed to 10', r.status === 200 && r.data?.at === 10 && (await call('GET', '/low-stock')).data?.at === 10, r);
    check('8 left is warned about at once', await open(ten.vid) === 'LOW_STOCK:8', await open(ten.vid));
    check('the one with its own number, and the cloth, did not move', (await level(own.vid)).reorderLevel === 15 && (await level(cloth.vid)).reorderLevel === 1000);
    check('a piece that never had 10 is still left alone', await open(few.vid) === '');
    const fresh = await product('New one', 12); check('a new product starts with 10', (await level(fresh.vid)).reorderLevel === 10, await level(fresh.vid));
    r = await call('PATCH', '/low-stock', { at: 0 }); check('Never: every warning goes', r.status === 200 && await open(ten.vid) === '' && await open(one.vid) === '', [await open(ten.vid), await open(one.vid)]);
    await move(own.vid, -27); check('...but the product with its own number still speaks', await open(own.vid) === 'LOW_STOCK:13', await open(own.vid));
    check('a new product is not warned about', (await level((await product('Newer', 30)).vid)).reorderLevel === 0);
    r = await call('PATCH', '/low-stock', { at: 5 }); check('back to 5: warned at 5 again, not at 8', await open(one.vid) === 'LOW_STOCK:5' && await open(ten.vid) === '', [await open(one.vid), await open(ten.vid)]);

    console.log('F. ONE PRODUCT');
    await call('PATCH', `/low-stock/products/${ten.pid}`, { at: 9 }); check('its own number 9 with 8 left: warned', await open(ten.vid) === 'LOW_STOCK:8', await open(ten.vid));
    await call('PATCH', `/low-stock/products/${ten.pid}`, { at: 0 }); check('never for this one: quiet', await open(ten.vid) === '');
    r = await call('PATCH', `/low-stock/products/${ten.pid}`, { at: null }); check('back to the shop\'s number', r.data?.at === 5 && (await level(ten.vid)).reorderLevel === 5, r);
    r = await call('PATCH', `/low-stock/products/${cloth.pid}`, { at: null }); check('cloth goes back to 10 m', r.data?.at === 1000, r);

    console.log('G. WHAT IS REFUSED');
    for (const at of [-1, 2.5, '7', 10000, undefined]) { r = await call('PATCH', '/low-stock', { at }); check(`"${JSON.stringify(at)}" is refused in words`, r.status === 400 && !!r.message && !/prisma|NaN|undefined/i.test(r.message), r); }
    r = await call('PATCH', `/low-stock/products/${ten.pid}`, { at: 3 }, other.tokens.SUPER_ADMIN); check('another shop cannot touch it', r.status === 404 && (await level(ten.vid)).reorderLevel === 5, r);
    r = await call('PATCH', '/low-stock', { at: 3 }, shop.tokens.SALES); check('a salesperson cannot change it', r.status === 403, r);
    check('nor somebody signed out', (await call('PATCH', '/low-stock', { at: 3 }, 'x')).status === 401);
    check('the shop is still on 5', (await call('GET', '/low-stock')).data?.at === 5);

    console.log('H. A PRODUCT DELETED FOREVER TAKES ITS WARNINGS WITH IT');
    const gone = await product('Going away', 20), stays = await product('Staying', 20);
    for (const x of [gone, stays]) await move(x.vid, -17);
    const note = await prisma.inventoryAlert.create({ data: { clientId: C, type: 'ONLINE_ORDER', severity: 'INFO', title: 'New order', message: 'One order' } as any });
    await prisma.inventoryAlertRead.create({ data: { alertId: (await prisma.inventoryAlert.findFirstOrThrow({ where: { variantId: gone.vid, isResolved: false } })).id, userId: (await prisma.user.findFirstOrThrow({ where: { clientId: C } })).id } });
    await call('POST', '/products/bulk-trash', { ids: [gone.pid] });
    r = await call('POST', '/products/bulk-delete-forever', { ids: [gone.pid] }); check('it is deleted, though its warning was read', r.status === 200 && !(await prisma.product.findUnique({ where: { id: gone.pid } })), r);
    const left = await prisma.inventoryAlert.findMany({ where: { clientId: C, isResolved: false }, select: { type: true, variantId: true, id: true } });
    check('no warning is left without its product', !left.some(a => !a.variantId && /STOCK/.test(a.type)), left);
    check("the other product's warning, and the online order, stay", left.some(a => a.variantId === stays.vid) && left.some(a => a.id === note.id), left);
    const bell = await call('GET', '/inventory/alerts'); check('the bell names a product on every stock warning', bell.status === 200 && ((l: any[]) => l.length > 0 && l.every(a => a.variantName))((Array.isArray(bell.data) ? bell.data : Object.values(bell.data ?? {}).flat()).filter((a: any) => /STOCK/.test(a?.type))), bell.data);
  } finally { await shop.remove().catch(() => undefined); await other.remove().catch(() => undefined); }
}
main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.message ?? e); }).finally(async () => {
  console.log(`\n${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0);
});

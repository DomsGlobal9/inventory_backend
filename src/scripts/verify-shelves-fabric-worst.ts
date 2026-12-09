/**
 * Shelves: the cases no other shelf suite covers (9 Dec 2026, owner: "test every flow of shelves, worst cases,
 * interfering flows"), through the real API on the LOCAL database, against a throwaway area in the local test shop.
 *
 *   A  fabric sold by the metre on shelves (stored in cm): put away 12.5 m, move 2.75 m, a till sale of 1.25 m
 *      takes it off the floor shelf, a count of 8.5 m, and every shelf screen's numbers say pieces and metres apart
 *   B  an order cancelled in the middle of a pick walk: it leaves the pick list, its pieces are free again, and the
 *      shelves are untouched (nothing left a shelf, because nothing was sent)
 *   C  a product archived while its pieces are on a shelf: still found, marked archived, still movable
 *   D  after everything: the shelf rule (no shelf above its location, none below zero) and the ledger add up
 *
 *   DATABASE_URL=<local> ROLE_TOKENS=<local-role-tokens.json> IDS=<local-ids.json> TEST_API_URL=http://localhost:4027/api/v1 \
 *     npx tsx src/scripts/verify-shelves-fabric-worst.ts
 */
import fs from 'node:fs';
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { inventoryMutationService } from '../services/inventory-mutation.service';
import { salesOrderService } from '../services/sales-order.service';

if (!/localhost:55433|127\.0\.0\.1:55433/.test(process.env.DATABASE_URL ?? '')) {
  console.error('Refusing: this suite runs on the local database only (DATABASE_URL must be localhost:55433).');
  process.exit(1);
}
const API = process.env.TEST_API_URL || 'http://localhost:4027/api/v1';
const tokens: Record<string, string> = JSON.parse(fs.readFileSync(process.env.ROLE_TOKENS!, 'utf8'));
const ids = JSON.parse(fs.readFileSync(process.env.IDS!, 'utf8'));
const C: string = ids.clientId, LOC: string = ids.locationId;
const STAMP = Date.now();

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failed++; console.log(`  FAIL ${name} -- ${detail}`); }
};
const owner = axios.create({ baseURL: `${API}/shelves`, headers: { Cookie: `token=${tokens.SUPER_ADMIN}` }, validateStatus: () => true });
const brief = (r: any) => `${r.status} ${JSON.stringify(r.data).slice(0, 260)}`;
const msg = (r: any) => String(r.data?.message ?? r.data?.error ?? '');
const data = (r: any) => r.data?.data ?? r.data;

async function item(title: string, stock: number, soldBy = 'PIECE') {
  const product = await prisma.product.create({ data: { clientId: C, productCode: `FW-${STAMP}-${title}`, slug: `fw-${STAMP}-${title}`.toLowerCase(), title: `${title} ${STAMP}`, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, basePrice: 1000, status: 'ACTIVE' as any, soldBy } as any });
  const v = await prisma.productVariant.create({ data: { clientId: C, productId: product.id, sku: `FW-${STAMP}-${title}`, variantCode: `FWV-${STAMP}-${title}`, colorName: 'Maroon', size: 'Free', sellingPrice: soldBy === 'METRE' ? 4.5 : 1000, costPrice: soldBy === 'METRE' ? 2.5 : 500 } as any });
  if (stock > 0) await inventoryMutationService.applyMovement({ clientId: C, variantId: v.id, locationId: LOC, movementType: 'IN', reason: 'PURCHASE_RECEIPT', quantityDelta: stock, unitCost: soldBy === 'METRE' ? 2.5 : 500, notes: 'verify-shelves-fabric-worst', createdBy: 'verify-shelves-fabric-worst' } as any);
  return { variantId: v.id, productId: product.id };
}
const onShelf = async (spotId: string, variantId: string) => (await prisma.spotStock.findUnique({ where: { spotId_variantId: { spotId, variantId } } }))?.quantity ?? 0;
const stockOf = async (variantId: string) => (await prisma.inventoryStock.findUnique({ where: { variantId_locationId: { variantId, locationId: LOC } } }));
const findNode = (nodes: any[], id: string): any => { for (const n of nodes ?? []) { if (n.id === id) return n; const f = findNode(n.children, id); if (f) return f; } return null; };

/** The shelf rule and the ledger, for one item: shelves within the location's stock, none below zero, ledger = stock. */
async function rulesHold(variantId: string, label: string) {
  const s = await stockOf(variantId);
  const shelves = await prisma.spotStock.findMany({ where: { clientId: C, locationId: LOC, variantId } });
  const onShelves = shelves.reduce((t, x) => t + x.quantity, 0);
  const [ledger] = await prisma.$queryRaw<{ total: bigint }[]>`
    SELECT COALESCE(SUM(quantity), 0) AS total FROM inventory_transactions WHERE variant_id = ${variantId} AND location_id = ${LOC}`;
  const legs = await prisma.$queryRaw<{ spot_id: string; legs: bigint }[]>`
    SELECT spot_id, SUM(quantity) AS legs FROM inventory_transaction_spots WHERE client_id = ${C} AND variant_id = ${variantId} AND spot_id IS NOT NULL GROUP BY spot_id`;
  const legOf = new Map(legs.map(l => [l.spot_id, Number(l.legs)]));
  check(`${label}: no shelf below zero`, shelves.every(x => x.quantity >= 0), JSON.stringify(shelves.map(x => x.quantity)));
  check(`${label}: shelves (${onShelves}) never hold more than the store (${s?.quantity})`, onShelves <= Math.max(0, s?.quantity ?? 0));
  check(`${label}: the ledger adds up to the stock (${ledger?.total} = ${s?.quantity})`, Number(ledger?.total ?? 0) === (s?.quantity ?? 0));
  check(`${label}: every shelf's movement history adds up to what it holds`, shelves.every(x => (legOf.get(x.spotId) ?? 0) === x.quantity), JSON.stringify(shelves.map(x => [x.quantity, legOf.get(x.spotId) ?? 0])));
}

async function main() {
  console.log(`\nShelves: fabric, cancelled picks, archived pieces -- LOCAL database (${C})\n`);
  const area = data(await owner.post(`/locations/${LOC}/spots`, { kind: 'AREA', code: `FW${STAMP % 100000}`, isShopFloor: true }));
  const floor = data(await owner.post(`/locations/${LOC}/spots`, { parentId: area.id, kind: 'SHELF', code: '1' }));
  const floor2 = data(await owner.post(`/locations/${LOC}/spots`, { parentId: area.id, kind: 'SHELF', code: '2' }));
  if (!floor?.id || !floor2?.id) throw new Error(`could not make test shelves: ${JSON.stringify(area)} ${JSON.stringify(floor)}`);

  console.log('A. FABRIC SOLD BY THE METRE');
  const silk = await item('Silk', 1850, 'METRE');             // 18.50 m
  const saree = await item('Saree', 3);
  const pa = await owner.post('/putaway', { locationId: LOC, variantId: silk.variantId, spotId: floor.id, quantity: 1250 });
  check('put away 12.5 m (1250 cm) of silk on a floor shelf', pa.status < 300 && await onShelf(floor.id, silk.variantId) === 1250, brief(pa));
  await owner.post('/putaway', { locationId: LOC, variantId: saree.variantId, spotId: floor.id, quantity: 3 });
  const tooMuch = await owner.post('/putaway', { locationId: LOC, variantId: silk.variantId, spotId: floor.id, quantity: 700 });
  check('putting away 7 m when only 6 m are waiting: refused in words, nothing changes', tooMuch.status >= 400 && msg(tooMuch).length > 0 && await onShelf(floor.id, silk.variantId) === 1250, brief(tooMuch));

  const where = data(await owner.get(`/variants/${silk.variantId}`, { params: { locationId: LOC } }));
  check('Where is it tells the screen the silk is sold by the metre', where?.soldBy === 'METRE' || where?.item?.soldBy === 'METRE', JSON.stringify(where).slice(0, 200));
  const contents = data(await owner.get(`/spots/${floor.id}`));
  check('the shelf says 3 pieces and 1250 cm of fabric, apart (not "1253 pieces")', contents?.total === 3 && contents?.cm === 1250, JSON.stringify({ total: contents?.total, cm: contents?.cm }));
  check('  ...and each line on the shelf carries how it is sold', (contents?.items ?? []).some((i: any) => i.soldBy === 'METRE') && (contents?.items ?? []).some((i: any) => i.soldBy === 'PIECE'), JSON.stringify(contents?.items?.map((i: any) => i.soldBy)));
  const tree = data(await owner.get(`/locations/${LOC}/spots`));
  const node = findNode(tree?.spots, floor.id);
  check('the rack tree counts the shelf as 3 pieces + 1250 cm, apart', node?.pieces === 3 && node?.cm === 1250 && node?.branchCm === 1250, JSON.stringify({ pieces: node?.pieces, cm: node?.cm, branchCm: node?.branchCm }));
  check('  ...and the store totals keep fabric out of "pieces"', typeof tree?.pieces?.cm?.onShelves === 'number' && tree.pieces.cm.onShelves >= 1250, JSON.stringify(tree?.pieces));

  const mv = await owner.post('/move', { locationId: LOC, variantId: silk.variantId, fromSpotId: floor.id, toSpotId: floor2.id, quantity: 275 });
  check('move 2.75 m to the next shelf', mv.status < 300 && await onShelf(floor.id, silk.variantId) === 975 && await onShelf(floor2.id, silk.variantId) === 275, brief(mv));

  let saleErr = '';
  try {
    await inventoryMutationService.applyMovement({ clientId: C, variantId: silk.variantId, locationId: LOC, movementType: 'OUT', reason: 'SALE', quantityDelta: -125, notes: 'verify-shelves-fabric-worst: till cut 1.25 m', createdBy: 'verify-shelves-fabric-worst' } as any);
  } catch (e: any) { saleErr = e?.message ?? String(e); }
  const s1 = await onShelf(floor.id, silk.variantId), s2 = await onShelf(floor2.id, silk.variantId);
  check('a till sale of 1.25 m goes through', saleErr === '', saleErr);
  check('  ...the store drops to 17.25 m', (await stockOf(silk.variantId))?.quantity === 1725, String((await stockOf(silk.variantId))?.quantity));
  check(`  ...shelves still within the store (${s1 + s2} cm on shelves, 600 cm waiting first)`, s1 + s2 <= 1725, `${s1} + ${s2}`);

  const cnt = await owner.post(`/spots/${floor.id}/count`, { counts: [{ variantId: silk.variantId, counted: 850 }, { variantId: saree.variantId, counted: 3 }], complete: false });
  check('a count of 8.5 m of silk on the shelf is taken as 850 cm', cnt.status === 200 && await onShelf(floor.id, silk.variantId) === 850, brief(cnt));
  await rulesHold(silk.variantId, 'silk');

  console.log('\nB. AN ORDER CANCELLED IN THE MIDDLE OF A PICK WALK');
  const kurti = await item('Kurti', 4);
  await owner.post('/putaway', { locationId: LOC, variantId: kurti.variantId, spotId: floor2.id, quantity: 4 });
  const order: any = await salesOrderService.createFullOrder(C, LOC, { customer: { id: ids.customerId, shippingAddress: 'x' }, channel: 'ONLINE', sourceSystem: 'SCALEEZY_SHOP', externalOrderId: `FW-${STAMP}`, items: [{ variantId: kurti.variantId, quantity: 2 }] }, 'ONLINE');
  await salesOrderService.confirmOrder(C, order.id);
  const held = (await stockOf(kurti.variantId))?.reservedQuantity ?? (await stockOf(kurti.variantId) as any)?.reserved ?? null;
  const pl1 = data(await owner.get('/pick/list', { params: { locationId: LOC, orderIds: order.id } }));
  check('(set-up) the confirmed order is on the pick list with 2 kurtis', JSON.stringify(pl1 ?? {}).includes(`FW-${STAMP}-Kurti`), JSON.stringify(pl1).slice(0, 200));
  await salesOrderService.cancelOrder(C, order.id);
  const waiting = data(await owner.get('/pick/orders', { params: { locationId: LOC } }));
  check('cancelled while picking: it is no longer among the orders waiting to be picked', !JSON.stringify(waiting ?? {}).includes(order.orderNumber), JSON.stringify(waiting).slice(0, 200));
  const pl2 = await owner.get('/pick/list', { params: { locationId: LOC, orderIds: order.id } });
  check('  ...asking for its pick list now picks nothing (or says it is cancelled)', pl2.status >= 400 || !JSON.stringify(data(pl2) ?? {}).includes(`FW-${STAMP}-Kurti`), brief(pl2));
  const after = await stockOf(kurti.variantId) as any;
  check('  ...its 2 kurtis are free again (nothing held for it)', held === null || (after?.reservedQuantity ?? after?.reserved ?? 0) === 0, JSON.stringify(after));
  check('  ...and the shelf still holds all 4 (nothing left the shelf)', await onShelf(floor2.id, kurti.variantId) === 4);
  await rulesHold(kurti.variantId, 'kurti');

  console.log('\nC. A PRODUCT ARCHIVED WHILE ITS PIECES ARE ON A SHELF');
  const dupatta = await item('Dupatta', 2);
  await owner.post('/putaway', { locationId: LOC, variantId: dupatta.variantId, spotId: floor.id, quantity: 2 });
  await prisma.product.update({ where: { id: dupatta.productId }, data: { status: 'ARCHIVED' as any } });
  const found = data(await owner.get('/find', { params: { q: `FW-${STAMP}-Dupatta` } }));
  const hit = (found?.items ?? []).find((i: any) => i.sku === `FW-${STAMP}-Dupatta`);
  check('Where is it still finds the archived dupatta, marked archived', !!hit && hit.archived === true, JSON.stringify(found).slice(0, 220));
  const mvA = await owner.post('/move', { locationId: LOC, variantId: dupatta.variantId, fromSpotId: floor.id, toSpotId: floor2.id, quantity: 2 });
  check('  ...and its pieces can still be moved (they are still somewhere)', mvA.status < 300 && await onShelf(floor2.id, dupatta.variantId) === 2, brief(mvA));
  await rulesHold(dupatta.variantId, 'dupatta');

  console.log('\nE. REFILL THE FLOOR: FABRIC KEPT BY LENGTH, PIECES BY COUNT');
  const backArea = data(await owner.post(`/locations/${LOC}/spots`, { kind: 'AREA', code: `FB${STAMP % 100000}`, isShopFloor: false }));
  const back = data(await owner.post(`/locations/${LOC}/spots`, { parentId: backArea.id, kind: 'SHELF', code: '1' }));
  const georgette = await item('Georgette', 550, 'METRE');     // 5.5 m
  const blouse = await item('Blouse', 5);
  await owner.post('/putaway', { locationId: LOC, variantId: georgette.variantId, spotId: floor.id, quantity: 50 });    // 0.5 m on the floor
  await owner.post('/putaway', { locationId: LOC, variantId: georgette.variantId, spotId: back.id, quantity: 500 });   // 5 m in the back
  await owner.post('/putaway', { locationId: LOC, variantId: blouse.variantId, spotId: floor.id, quantity: 1 });
  await owner.post('/putaway', { locationId: LOC, variantId: blouse.variantId, spotId: back.id, quantity: 4 });
  const lineOf = (r: any, v: string) => (data(r)?.lines ?? []).filter((l: any) => l.variantId === v).reduce((t: number, l: any) => t + l.quantity, 0);
  const r1 = await owner.get(`/locations/${LOC}/refill`);
  check('default: carry 1.5 m of georgette (0.5 m on the floor, 2 m wanted), not 1.5 cm', r1.status === 200 && lineOf(r1, georgette.variantId) === 150, brief(r1));
  check('  ...and 1 blouse (1 on the floor, 2 wanted): pieces keep their own number', lineOf(r1, blouse.variantId) === 1, brief(r1));
  check('  ...the screen is told the shop sells fabric, and the 2 m used', data(r1)?.sellsFabric === true && data(r1)?.minFabricCm === 200, JSON.stringify({ s: data(r1)?.sellsFabric, m: data(r1)?.minFabricCm }));
  const r2 = await owner.get(`/locations/${LOC}/refill`, { params: { minMetres: 1 } });
  check('keep 1 m of fabric: carry 0.5 m of georgette', lineOf(r2, georgette.variantId) === 50, brief(r2));
  const r3 = await owner.get(`/locations/${LOC}/refill`, { params: { minMetres: 0.1 } });
  check('keep 0.1 m: refused in words (at least 0.25 m)', r3.status === 400 && /0\.25/.test(msg(r3)), brief(r3));
  await rulesHold(georgette.variantId, 'georgette');

  console.log('\nD. THE WHOLE TEST AREA AFTER ALL OF IT');
  for (const v of [silk, saree, kurti, dupatta]) await rulesHold(v.variantId, `item ${v.variantId.slice(0, 6)}`);
}

main()
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => {
    console.log(`\nRESULT: ${passed} passed | ${failed} failed`);
    await prisma.$disconnect();
    process.exit(failed ? 1 : 0);
  });

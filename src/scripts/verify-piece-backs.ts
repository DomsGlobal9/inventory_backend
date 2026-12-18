/**
 * Back in stock (services/piece-backs) on the LOCAL database, against real stock movements, orders and the CRM feed.
 * A throwaway shop with CRM on; removed at the end.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-piece-backs.ts
 */
import { prisma } from '../lib/prisma';
import { makeThrowawayShop } from './lib/throwaway-shop';
import { scanShop, forgetPieceBacksOf } from '../services/piece-backs';

if (!/localhost:55433/.test(process.env.DATABASE_URL || '')) { console.error('refusing: LOCAL database only'); process.exit(1); }
let passed = 0, failed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failed++; failures.push(name); console.log(`  FAIL ${name}${detail === undefined ? '' : ' :: ' + JSON.stringify(detail).slice(0, 400)}`); }
};
const DAY = 86_400_000;

(async () => {
  const shop = await makeThrowawayShop('PieceBacks');
  const C = shop.clientId, L = shop.locationId;
  try {
    const { inventoryMutationService } = await import('../services/inventory-mutation.service');
    const { salesOrderService } = await import('../services/sales-order.service');
    await prisma.moduleSubscription.upsert({ where: { clientId_module: { clientId: C, module: 'crm' } }, create: { clientId: C, module: 'crm' } as any, update: {} });
    const S = Date.now();
    const product = await prisma.product.create({ data: { clientId: C, productCode: `PB-${S}`, slug: `pb-${S}`, title: 'Kanchi silk saree', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, basePrice: 12000, status: 'ACTIVE' as any, publishedAt: new Date(), sellInShop: true } as any });
    const mk = (colour: string, n: number) => prisma.productVariant.create({ data: { clientId: C, productId: product.id, variantCode: `PBV-${colour}-${S}`, sku: `PBS-${colour}-${S}`, colorName: colour, size: 'Free Size', sellingPrice: 12500 } as any });
    const red = await mk('Red', 0), green = await mk('Green', 0);
    await prisma.productImage.create({ data: { productId: product.id, variantId: red.id, url: 'https://example.invalid/red.webp', imageType: 'COVER' as any, isPrimary: true, orderIndex: 0 } as any }).catch(() => null);
    const move = (variantId: string, delta: number, reason = delta > 0 ? 'PURCHASE_RECEIPT' : 'ADJUSTMENT') =>
      inventoryMutationService.applyMovement({ clientId: C, locationId: L, variantId, movementType: delta > 0 ? 'IN' : 'OUT', reason, quantityDelta: delta, unitCost: 8000, notes: 'verify-piece-backs', createdBy: 'verify' } as any);
    await move(green.id, 2);
    const events = async (kind?: string) => prisma.moduleEvent.findMany({ where: { clientId: C, module: 'crm', sourceTable: 'piece_backs', ...(kind ? { kind } : {}) }, orderBy: { createdAt: 'asc' } });
    const rows = () => prisma.pieceBack.findMany({ where: { clientId: C }, orderBy: { createdAt: 'asc' } });

    // People: A hearted Red in the shop 12 days ago; B hearted Red online 20 days ago and asked about it 5 days ago;
    // D hearted Red and then bought it; E hearted the whole product (no colour); F asked 200 days ago (too old).
    const at = (days: number) => new Date(Date.now() - days * DAY);
    const A = '+919000100001', B = '919000100002', D = '9000100004', E = '+919000100005', F = '+919000100006';
    await prisma.shopProductView.create({ data: { clientId: C, productId: product.id, phone: A, likedAt: at(12), likedFrom: 'SHOP', variantId: red.id, tryOns: 2 } as any });
    await prisma.shopProductView.create({ data: { clientId: C, productId: product.id, phone: B, likedAt: at(20), likedFrom: 'ONLINE', variantId: red.id } as any });
    const ask = await prisma.shopInterest.create({ data: { clientId: C, productId: product.id, variantId: red.id, phone: B, createdAt: at(5) } as any });
    await prisma.shopProductView.create({ data: { clientId: C, productId: product.id, phone: D, likedAt: at(30), likedFrom: 'SHOP', variantId: red.id } as any });
    await prisma.shopProductView.create({ data: { clientId: C, productId: product.id, phone: E, likedAt: at(3), likedFrom: 'ONLINE', variantId: null } as any });
    await prisma.shopInterest.create({ data: { clientId: C, productId: product.id, variantId: red.id, phone: F, createdAt: at(200) } as any });
    const dCust = await prisma.customer.create({ data: { clientId: C, customerCode: `PBD-${S}`, name: 'Divya', phone: '+919000100004' } as any });
    // D bought one Red 20 days ago (a piece the shop had then).
    await move(red.id, 1);
    const old = await salesOrderService.createFullOrder(C, L, { customer: { id: dCust.id }, channel: 'MANUAL', items: [{ variantId: red.id, quantity: 1 }] } as any, 'MANUAL' as any);
    await salesOrderService.confirmOrder(C, old.id);
    await prisma.salesOrder.update({ where: { id: old.id }, data: { createdAt: at(20) } });
    // D's order stays confirmed: it holds that one Red, so Red's FREE stock is 0 now.

    console.log('\n1. THE FIRST LOOK ONLY REMEMBERS');
    let r = await scanShop(C);
    check('first scan: nothing made, Red remembered at 0, the whole product at 2', r.made === 0 && (await prisma.pieceStockSeen.findMany({ where: { clientId: C } })).length >= 2, r);

    console.log('\n2. RED IS BACK');
    await move(red.id, 3);
    r = await scanShop(C);
    const after = await rows();
    const by = (p: string) => after.find(x => x.phone.replace(/\D/g, '').endsWith(p.replace(/\D/g, '').slice(-10)));
    check('back: one line each for A and B; none for D (bought), E (whole product still in stock), F (asked 200 days ago)', r.made === 2 && !!by(A) && !!by(B) && !by(D) && !by(E) && !by(F), { made: r.made, phones: after.map(x => x.phone) });
    const a = by(A)!, b = by(B)!;
    check('A: saved in the shop 12 days ago, Red, 2 try-ons, 3 left, at Main Store, ₹12,500, photo', a.wantedHow === 'saved_shop' && a.colour === 'Red' && a.tryOns === 2 && a.leftQty === 3 && !!a.storeName && a.pricePaise === 1250000 && !!a.photoUrl && Math.abs(a.wantedAt.getTime() - at(12).getTime()) < 120000, a);
    check('B (hearted online 20 days ago, asked 5 days ago): ONE line, the earliest -- saved_online, with the ask\'s id kept', b.wantedHow === 'saved_online' && b.interestId === ask.id && after.filter(x => x.phone === b.phone).length === 1, b);
    check('phones in +91 form; size empty (one size only)', a.phone === '+919000100001' && b.phone === '+919000100002' && a.size === null, [a.phone, b.phone, a.size]);
    const created = await events('piece_back.created');
    const pay = created[0]?.payload as any;
    check('CRM got piece_back.created for each, with every field it asked for', created.length === 2 && ['id', 'client_id', 'phone', 'customer_id', 'product_id', 'product_code', 'colour', 'size', 'title', 'price_paise', 'photo_url', 'store_name', 'left', 'wanted_how', 'wanted_at', 'interest_id', 'try_ons', 'back_at', 'closed_at', 'closed_why', 'updated_at'].every(k => k in (pay ?? {})), pay);
    r = await scanShop(C);
    check('scan again: nothing new (a return is seen once)', r.made === 0 && (await rows()).length === 2, r);

    console.log('\n3. LEFT, BOUGHT, SOLD OUT');
    await move(red.id, -1);
    r = await scanShop(C);
    check('one taken off: the lines say 2 left', (await rows()).every(x => x.leftQty === 2), (await rows()).map(x => x.leftQty));
    const aCust = await prisma.customer.create({ data: { clientId: C, customerCode: `PBA-${S}`, name: 'Anitha', phone: A } as any });
    const buy = await salesOrderService.createFullOrder(C, L, { customer: { id: aCust.id }, channel: 'ONLINE', items: [{ variantId: red.id, quantity: 1 }] } as any, 'ONLINE' as any);
    await salesOrderService.confirmOrder(C, buy.id);
    r = await scanShop(C);
    const aNow = (await rows()).find(x => x.id === a.id)!;
    check('A bought a Red: A\'s line closes, "bought"; B\'s stays open', r.bought === 1 && aNow.closedWhy === 'bought' && !!aNow.closedAt && !(await rows()).find(x => x.id === b.id)!.closedAt, { r, a: aNow.closedWhy });
    // The last free Red: held for A's order (reserved) + 1 more taken off.
    await move(red.id, -1);
    r = await scanShop(C);
    const bNow = (await rows()).find(x => x.id === b.id)!;
    check('Red free stock 0 (the one left is held for an order): B\'s line closes, "sold_out"', r.soldOut === 1 && bNow.closedWhy === 'sold_out', { r, b: bNow.closedWhy, free: await prisma.inventoryStock.findFirst({ where: { variantId: red.id } }) });
    check('CRM got the updates (left, bought, sold out)', (await events('piece_back.updated')).length >= 3, (await events('piece_back.updated')).map(e => (e.payload as any).closed_why));

    console.log('\n4. BACK AGAIN, AND THE WHOLE PRODUCT');
    await move(red.id, 2);
    r = await scanShop(C);
    const again = (await rows()).filter(x => !x.closedAt && x.colour === 'Red');
    check('Red back again: a NEW line for B; none for A (bought since)', r.made === 1 && again.length === 1 && again[0].id !== b.id && again[0].phone === b.phone, again.map(x => x.phone));
    // Everything goes, then Green comes back: E (hearted the whole product) gets a line with no colour.
    const redStock = await prisma.inventoryStock.findFirst({ where: { variantId: red.id, locationId: L } });
    await move(red.id, -(Number(redStock!.quantity) - Number(redStock!.reservedQty)));
    await move(green.id, -2);
    r = await scanShop(C);
    await move(green.id, 1);
    r = await scanShop(C);
    const e = (await rows()).find(x => x.phone === E && !x.closedAt);
    check('the whole product back (Green): E\'s line, colour empty', !!e && e.colour === null && e.wantedHow === 'saved_online', e ?? r);

    console.log('\n5. A CUSTOMER ERASED');
    const before = (await rows()).filter(x => x.phone === E).length;
    await prisma.$transaction(tx => forgetPieceBacksOf(tx, C, E, null));
    check('their lines go, and CRM hears piece_back.deleted', before > 0 && (await rows()).filter(x => x.phone === E).length === 0 && (await events('piece_back.deleted')).length === before, { before, deleted: (await events('piece_back.deleted')).length });
    const otherModules = await prisma.moduleEvent.count({ where: { clientId: C, sourceTable: 'piece_backs', NOT: { module: 'crm' } } });
    check('the feed goes to CRM only', otherModules === 0, otherModules);
  } catch (err: any) {
    console.error(err);
    check(`the suite reached the end (stopped at: ${String(err?.message ?? err).split('\n')[0]})`, false);
  } finally {
    await prisma.pieceStockSeen.deleteMany({ where: { clientId: C } }).catch(() => null);
    await shop.remove();
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failures.length) console.log('FAILED: ' + failures.join(' | '));
    await prisma.$disconnect();
    process.exit(failed ? 1 : 0);
  }
})();

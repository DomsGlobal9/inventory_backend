/**
 * NEW ITEMS ON A PURCHASE ORDER (22 Dec 2026, owner: "add new item in PO too, and test all related scenarios").
 * Against the REAL local server and database, a throwaway shop:
 *
 *   A  an order with two new items and one existing: products made as drafts, tagged to the order, no stock yet
 *   B  a wrong new item (no name / no selling price / who it is for): refused in words, no product, no PO number used
 *   C  a person who may not add products: refused in words, nothing made
 *   D  sent and received: the new pieces come into stock at the price paid
 *   E  a draft edited: a new item added, an earlier new item taken off -> the one taken off goes to the bin
 *   F  a draft cancelled: its never-stocked new products go to the bin (restorable); a received one stays
 *   G  the same existing item twice is refused; a line with neither an item nor a new item is refused
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-po-new-items.ts
 */
import axios, { AxiosInstance } from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import { purchaseOrderService } from '../services/purchase-order.service';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }

let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 600)}`}`);
};
const brief = (r: any) => `${r.status} ${JSON.stringify(r.data).slice(0, 400)}`;
const plain = (m: unknown) => typeof m === 'string' && /[a-z]{4}/i.test(m) && !/prisma|Invalid `|constraint|P20\d\d|undefined|NaN|[0-9a-f]{8}-[0-9a-f]{4}-/i.test(m);
const api = (token: string, locationId?: string): AxiosInstance => axios.create({
  baseURL: BASE, headers: { Authorization: `Bearer ${token}`, ...(locationId ? { 'x-location-id': locationId } : {}) }, validateStatus: () => true, timeout: 120_000
});
const S = Date.now().toString(36);

async function main() {
  const shop = await makeThrowawayShop('PoNew');
  const C = shop.clientId;
  const own = api(shop.tokens.SUPER_ADMIN, shop.locationId);
  const sup = await prisma.supplier.create({ data: { clientId: C, supplierCode: `SUP-PN-${S}`, name: 'Srinivasa Textiles' } });
  const p0 = await prisma.product.create({ data: { clientId: C, productCode: `PNP-${S}`, slug: `pnp-${S}`, title: 'Old cotton saree', category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, basePrice: 1500, status: 'ACTIVE' as any } as any });
  const old = await prisma.productVariant.create({ data: { clientId: C, productId: p0.id, variantCode: `V-PN-${S}`, sku: `PN-${S}`, sellingPrice: 1500 } as any });
  const prod = (title: string) => prisma.product.findFirst({ where: { clientId: C, title }, include: { variants: true } });
  const count = (title: string) => prisma.product.count({ where: { clientId: C, title } });
  const poCount = () => prisma.purchaseOrder.count({ where: { clientId: C } });
  const stockOf = async (variantId: string) => (await prisma.inventoryStock.aggregate({ where: { variantId }, _sum: { quantity: true } }))._sum.quantity ?? 0;

  try {
    console.log('A  two new + one existing');
    const r = await own.post('/purchase-orders', { supplierId: sup.id, locationId: shop.locationId, items: [
      { newItem: { title: 'Pochampally ikat saree', color: 'Teal', sellingPrice: 6500, category: 'WOMEN' }, orderedQty: 4, unitPrice: 4200 },
      { newItem: { title: 'Kalamkari dupatta', sellingPrice: 1200, size: 'Free' }, orderedQty: 6, unitPrice: 700 },
      { variantId: old.id, orderedQty: 2, unitPrice: 900 }
    ] });
    check('created (201)', r.status === 201, brief(r));
    const po = r.data?.data;
    check('three lines, total ₹22,800', po?.items?.length === 3 && Number(po?.totalAmount) === 22800, { n: po?.items?.length, t: po?.totalAmount });
    const ik = await prod('Pochampally ikat saree');
    check('Pochampally ikat saree: a DRAFT product, Teal, sells for ₹6,500', ik?.status === 'DRAFT' && ik?.variants[0]?.colorName === 'Teal' && Number(ik?.variants[0]?.sellingPrice) === 6500, ik);
    check('tagged to the order', ik?.importKey === `po:${po?.poNumber}:1`, ik?.importKey);
    check('no stock yet (goods not come)', ik ? (await stockOf(ik.variants[0].id)) === 0 : false);
    const line = po?.items?.find((i: any) => i.variantId === ik?.variants[0]?.id);
    check('the order line carries its name, colour and SKU', line?.productTitle === 'Pochampally ikat saree' && line?.color === 'Teal' && /^PRD-/.test(line?.sku ?? ''), line);
    const link = ik ? await prisma.supplierProduct.findFirst({ where: { clientId: C, supplierId: sup.id, variantId: ik.variants[0].id } }) : null;
    check('linked to the supplier at the price paid', link && Number(link.costPrice) === 4200, link);
    const kd = await prod('Kalamkari dupatta');
    check('Kalamkari dupatta: size Free, no colour', kd?.variants[0]?.size === 'Free' && !kd?.variants[0]?.colorName, kd?.variants[0]);

    console.log('B  wrong new items make nothing');
    const before = await poCount();
    const cases: [string, any, RegExp][] = [
      ['no name', { title: '', sellingPrice: 900 }, /give new item 1 a name/i],
      ['no selling price', { title: 'Gollabhama saree X' }, /selling price/i],
      ['who it is for: wrong', { title: 'Gollabhama saree Y', sellingPrice: 900, category: 'PETS' }, /women, men, kids or everyone/i]
    ];
    for (const [name, item, says] of cases) {
      const x = await own.post('/purchase-orders', { supplierId: sup.id, items: [{ newItem: item, orderedQty: 1, unitPrice: 500 }] });
      check(`${name}: refused in words`, x.status === 400 && says.test(x.data?.message) && plain(x.data?.message), brief(x));
      if (item.title) check(`${name}: no product left behind`, (await count(item.title)) === 0);
    }
    const missing = await own.post('/purchase-orders', { supplierId: sup.id, items: [{ newItem: { title: 'Venkatagiri Z', sellingPrice: 900 }, orderedQty: 1, unitPrice: 500 }, { variantId: 'not-a-real-item', orderedQty: 1, unitPrice: 1 }] });
    check('an unknown existing item beside a new one: refused', missing.status === 404, brief(missing));
    check('...and the new product rolled back', (await count('Venkatagiri Z')) === 0);
    check('no order was made by any refused try', (await poCount()) === before);
    const next = await own.post('/purchase-orders', { supplierId: sup.id, items: [{ variantId: old.id, orderedQty: 1, unitPrice: 900 }] });
    const n1 = Number(String(po?.poNumber).replace(/\D/g, '')), n2 = Number(String(next.data?.data?.poNumber).replace(/\D/g, ''));
    check('no PO number was used up by them (next is the very next number)', next.status === 201 && n2 === n1 + 1, { a: po?.poNumber, b: next.data?.data?.poNumber });

    console.log('C  a person who may not add products');
    let said = '';
    try { await purchaseOrderService.createPO(C, { supplierId: sup.id, items: [{ newItem: { title: 'Narayanpet saree', sellingPrice: 2500 }, orderedQty: 1, unitPrice: 1500 }] } as any, shop.locationId, { mayAddProducts: false }); }
    catch (e: any) { said = `${e.statusCode} ${e.message}`; }
    check('refused (403) in words', /^403 /.test(said) && /Add products/.test(said), said);
    check('no Narayanpet product', (await count('Narayanpet saree')) === 0);

    console.log('G  duplicates and empty lines');
    const twice = await own.post('/purchase-orders', { supplierId: sup.id, items: [{ variantId: old.id, orderedQty: 1, unitPrice: 9 }, { variantId: old.id, orderedQty: 1, unitPrice: 9 }] });
    check('the same existing item twice: refused', twice.status === 400 && /twice/.test(twice.data?.message), brief(twice));
    const none = await own.post('/purchase-orders', { supplierId: sup.id, items: [{ orderedQty: 1, unitPrice: 9 }] });
    check('a line with no item: refused in words', none.status === 400 && /new item/i.test(none.data?.message), brief(none));

    console.log('D  sent and received');
    const sent = await own.put(`/purchase-orders/${po.id}/status`, { status: 'SENT' });
    check('marked sent', sent.status === 200, brief(sent));
    const ikLine = po.items.find((i: any) => i.variantId === ik!.variants[0].id);
    const rec = await own.post(`/purchase-orders/${po.id}/receive`, { receipts: [{ poItemId: ikLine.id, quantityReceived: 4 }], locationId: shop.locationId, receivedByName: 'Ramesh' });
    check('received', rec.status === 200 || rec.status === 201, brief(rec));
    check('4 Pochampally sarees in stock', (await stockOf(ik!.variants[0].id)) === 4);
    const tx = await prisma.inventoryTransaction.findFirst({ where: { variantId: ik!.variants[0].id } });
    check('stock came in at the price paid (₹4,200)', tx && Number(tx.unitCost) === 4200, tx);

    console.log('F  cancelling: the received one stays, the never-stocked one goes to the bin');
    const cancel = await own.put(`/purchase-orders/${po.id}/status`, { status: 'CANCELLED' });
    check('cancelled (part received, closed short)', cancel.status === 200, brief(cancel));
    check('it names what went to the bin: Kalamkari dupatta only', JSON.stringify(cancel.data?.data?.binnedNewProducts) === JSON.stringify(['Kalamkari dupatta']), cancel.data?.data?.binnedNewProducts);
    const kd2 = await prod('Kalamkari dupatta');
    check('Kalamkari dupatta is in the bin (restorable)', kd2?.status === 'TRASHED' && !!kd2?.trashedAt && kd2?.previousStatus === 'DRAFT', kd2);
    check('Pochampally (it has stock) is not', (await prod('Pochampally ikat saree'))?.trashedAt == null);
    check('the existing product is untouched', (await prisma.product.findUnique({ where: { id: p0.id } }))?.trashedAt == null);

    console.log('E  editing a draft');
    const d = await own.post('/purchase-orders', { supplierId: sup.id, items: [
      { newItem: { title: 'Uppada pattu saree', sellingPrice: 9000 }, orderedQty: 1, unitPrice: 6000 },
      { variantId: old.id, orderedQty: 1, unitPrice: 900 }
    ] });
    const draft = d.data?.data;
    check('a draft with a new item', d.status === 201 && (await count('Uppada pattu saree')) === 1, brief(d));
    const ed = await own.put(`/purchase-orders/${draft.id}/lines`, { items: [
      { variantId: old.id, orderedQty: 3, unitPrice: 900 },
      { newItem: { title: 'Mangalagiri cotton saree', color: 'Mustard', sellingPrice: 1800 }, orderedQty: 5, unitPrice: 1100 }
    ] });
    check('edited (Uppada taken off, Mangalagiri added)', ed.status === 200 && ed.data?.data?.items?.length === 2, brief(ed));
    check('Mangalagiri cotton saree is a product, tagged #2 of this order', (await prod('Mangalagiri cotton saree'))?.importKey === `po:${draft.poNumber}:2`, (await prod('Mangalagiri cotton saree'))?.importKey);
    check('Uppada pattu saree (taken off, never stocked) went to the bin, and is named', (await prod('Uppada pattu saree'))?.status === 'TRASHED' && JSON.stringify(ed.data?.data?.binnedNewProducts) === JSON.stringify(['Uppada pattu saree']), ed.data?.data?.binnedNewProducts);
    check('total recounted: ₹8,200', Number(ed.data?.data?.totalAmount) === 8200, ed.data?.data?.totalAmount);
    const c2 = await own.put(`/purchase-orders/${draft.id}/status`, { status: 'CANCELLED' });
    check('cancelling the draft bins Mangalagiri too', c2.status === 200 && (await prod('Mangalagiri cotton saree'))?.status === 'TRASHED', brief(c2));
    const restore = await own.post(`/products/${(await prod('Mangalagiri cotton saree'))!.id}/restore`);
    check('a binned one can be restored from the bin (back to draft)', (restore.status === 200 || restore.status === 201) && (await prod('Mangalagiri cotton saree'))?.status === 'DRAFT', brief(restore));
  } finally {
    await removeShop(C).catch(e => console.error('cleanup failed', e));
    await prisma.$disconnect();
  }
  console.log(`\n${good} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

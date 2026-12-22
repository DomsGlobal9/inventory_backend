/**
 * NEW ITEMS ON CREDIT (22 Dec 2026, owner: "if we take completely new things from the supplier, then how?").
 * "Receive on credit" may now carry new items (name, selling price, colour, size, who it is for) instead of products
 * already in the shop. Against the REAL local server and database, every case:
 *
 *   A  all new + one existing in one delivery: products made as drafts, stock in at the agreed cost, the lines right
 *   B  a wrong quantity / no name / no selling price: refused in words, and NO product left behind
 *   C  a new item beside an item holding the shop's own stock: the whole delivery refused, the new product rolled back
 *   D  the same save twice (a retry): one delivery, one product
 *   E  a supplier who is paid first: refused, nothing made
 *   F  a person who may not add products: refused in words, nothing made
 *   G  the new piece sells at the till: the supplier is owed the agreed price for it
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-credit-new-items.ts
 */
import crypto from 'node:crypto';
import axios, { AxiosInstance } from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import * as credit from '../services/supplier-credit';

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
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function main() {
  const shop = await makeThrowawayShop('CreditNew');
  const C = shop.clientId;
  const own = api(shop.tokens.SUPER_ADMIN, shop.locationId);
  const ravi = await prisma.supplier.create({ data: { clientId: C, supplierCode: `SUP-R-${S}`, name: 'Ravi Silks', buyingTerms: 'ON_CREDIT', creditDays: 60 } as any });
  const paidFirst = await prisma.supplier.create({ data: { clientId: C, supplierCode: `SUP-P-${S}`, name: 'Paid First Co' } });
  const mk = async (title: string, ownStock = 0) => {
    const p = await prisma.product.create({ data: { clientId: C, productCode: `CNP-${S}-${title.slice(0, 3)}`, slug: `cnp-${S}-${title.replace(/\W/g, '').toLowerCase()}`, title, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, basePrice: 4000, status: 'ACTIVE' as any } as any });
    const v = await prisma.productVariant.create({ data: { clientId: C, productId: p.id, variantCode: `V-${title.slice(0, 3)}-${S}`, sku: `${title.slice(0, 3).toUpperCase()}-${S}`, sellingPrice: 4000 } as any });
    if (ownStock) await prisma.inventoryStock.create({ data: { clientId: C, variantId: v.id, locationId: shop.locationId, quantity: ownStock } });
    return v;
  };
  const existing = await mk('Old design saree');
  const mine = await mk('Own stock saree', 3);
  const products = (title: string) => prisma.product.count({ where: { clientId: C, title } });
  const stockOf = async (variantId: string) => (await prisma.inventoryStock.aggregate({ where: { variantId }, _sum: { quantity: true } }))._sum.quantity ?? 0;

  try {
    console.log('A  all new + one existing');
    const rid = crypto.randomUUID();
    const body = {
      supplierId: ravi.id, dueDate: day(45), requestId: rid, challanNo: 'DC-9',
      lines: [
        { newItem: { title: 'Kanchi pattu saree', color: 'Dark Red', size: '', sellingPrice: 12000, category: 'WOMEN', dressType: 'Saree' }, quantity: 3, agreedPrice: 8000 },
        { newItem: { title: 'Cotton kurta', sellingPrice: 900, category: 'MEN', size: 'L' }, quantity: 2, agreedPrice: 500 },
        { variantId: existing.id, quantity: 1, agreedPrice: 2500 }
      ]
    };
    const r = await own.post('/supplier-credit/deliveries', body);
    check('saved (201)', r.status === 201, brief(r));
    const d = r.data?.data;
    check('three lines on the delivery', d?.lines?.length === 3, d?.lines);
    const kp = await prisma.product.findFirst({ where: { clientId: C, title: 'Kanchi pattu saree' }, include: { variants: true } });
    check('Kanchi pattu saree is a product, a DRAFT, for women, dress style Saree', kp?.status === 'DRAFT' && kp?.category === 'WOMEN' && kp?.dressType === 'Saree', kp);
    const kv = kp?.variants?.[0];
    check('its item: Dark Red, Free Size, sells for 12,000, SKU in the usual form', kv?.colorName === 'Dark Red' && kv?.size === 'Free Size' && Number(kv?.sellingPrice) === 12000 && /^PRD-.+-DRED-FREESIZE$/.test(kv?.sku ?? ''), kv);
    check('3 pieces in stock', kv ? (await stockOf(kv.id)) === 3 : false);
    const mv = kv ? await prisma.inventoryTransaction.findFirst({ where: { variantId: kv.id, referenceType: 'CONSIGNMENT' } }) : null;
    check('stock came in at the agreed cost (8,000), marked as the credit delivery', mv && Number(mv.unitCost) === 8000 && mv.reason === 'SUPPLIER_DELIVERY', mv);
    const ck = await prisma.product.findFirst({ where: { clientId: C, title: 'Cotton kurta' }, include: { variants: true } });
    check('Cotton kurta: for men, size L, no colour, 2 in stock', ck?.category === 'MEN' && ck?.variants[0]?.size === 'L' && !ck?.variants[0]?.colorName && (await stockOf(ck!.variants[0].id)) === 2, ck);
    check('the existing item: 1 in stock', (await stockOf(existing.id)) === 1);
    check('no HSN guessed (the shop confirms it)', kp?.hsnCode == null && kp?.taxRateBps == null);

    console.log('D  the same save twice');
    const again = await own.post('/supplier-credit/deliveries', body);
    check('answered with the same delivery', again.status === 200 && again.data?.data?.id === d?.id && again.data?.data?.repeat === true, brief(again));
    check('still one Kanchi pattu saree product', (await products('Kanchi pattu saree')) === 1);

    console.log('B  wrong lines make nothing');
    const cases: [string, any, RegExp][] = [
      ['no quantity', { newItem: { title: 'Mysore silk A', sellingPrice: 5000 }, quantity: 0, agreedPrice: 3000 }, /how many pieces/i],
      ['part piece', { newItem: { title: 'Mysore silk B', sellingPrice: 5000 }, quantity: 1.5, agreedPrice: 3000 }, /how many pieces/i],
      ['no agreed price', { newItem: { title: 'Mysore silk C', sellingPrice: 5000 }, quantity: 1, agreedPrice: 0 }, /agreed price/i],
      ['no selling price', { newItem: { title: 'Mysore silk D', sellingPrice: 0 }, quantity: 1, agreedPrice: 3000 }, /selling price/i],
      ['no name', { newItem: { title: ' ', sellingPrice: 5000 }, quantity: 1, agreedPrice: 3000 }, /give new item 1 a name/i],
      ['who is it for: wrong', { newItem: { title: 'Mysore silk E', sellingPrice: 5000, category: 'PETS' }, quantity: 1, agreedPrice: 3000 }, /women, men, kids or everyone/i]
    ];
    for (const [name, line, says] of cases) {
      const x = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, dueDate: day(30), lines: [line] });
      const title = String(line.newItem.title).trim();
      check(`${name}: refused in words`, x.status === 400 && says.test(x.data?.message) && plain(x.data?.message), brief(x));
      if (title) check(`${name}: no product left behind`, (await products(title)) === 0);
    }

    console.log('C  a new item beside one holding own stock');
    const mixd = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, dueDate: day(30), lines: [
      { newItem: { title: 'Gadwal saree', sellingPrice: 7000 }, quantity: 1, agreedPrice: 4500 },
      { variantId: mine.id, quantity: 1, agreedPrice: 2000 }
    ] });
    check('refused, pointing to New item', mixd.status === 409 && /New item/.test(mixd.data?.message) && plain(mixd.data?.message), brief(mixd));
    check('the Gadwal saree product was rolled back', (await products('Gadwal saree')) === 0);

    console.log('E  a supplier who is paid first');
    const pf = await own.post('/supplier-credit/deliveries', { supplierId: paidFirst.id, dueDate: day(30), lines: [{ newItem: { title: 'Paithani saree', sellingPrice: 9000 }, quantity: 1, agreedPrice: 6000 }] });
    check('refused in words', pf.status === 409 && /On credit/.test(pf.data?.message) && plain(pf.data?.message), brief(pf));
    check('no Paithani product', (await products('Paithani saree')) === 0);

    console.log('F  a person who may not add products');
    let said = '';
    try {
      await prisma.$transaction(tx => credit.receive(tx as any, { clientId: C, userId: null, name: 'Clerk', mayAddProducts: false },
        { supplierId: ravi.id, dueDate: day(30), lines: [{ newItem: { title: 'Ilkal saree', sellingPrice: 3000 }, quantity: 1, agreedPrice: 2000 }] }));
    } catch (e: any) { said = `${e.statusCode} ${e.message}`; }
    check('refused (403) in words', /^403 /.test(said) && /Add products/.test(said) && plain(said.slice(4)), said);
    check('no Ilkal product', (await products('Ilkal saree')) === 0);
    const seller = await own.post('/supplier-credit/deliveries', { supplierId: ravi.id, dueDate: day(30), lines: [{ variantId: existing.id, quantity: 1, agreedPrice: 2500 }] });
    check('(owner may still add an existing item on its own)', seller.status === 201, brief(seller));

    console.log('G  the new piece sells at the till');
    const q = await own.post('/pricing/quote', { locationId: shop.locationId, channel: 'POS', lines: [{ variantId: kv!.id, quantity: 1 }] });
    check('the till prices it (a draft is sold at the till)', q.status === 200, brief(q));
    const sale = await own.post('/counter-sales', {
      saleId: crypto.randomUUID(), locationId: shop.locationId, quoteId: q.data?.data?.quoteId,
      customer: { phone: `+91 96${String(Date.now()).slice(-8)}`, name: 'Asha' }, items: [{ variantId: kv!.id, quantity: 1 }],
      payments: [{ method: 'CASH', amount: 12000 }]
    });
    check('sold', sale.status === 201 || sale.status === 200, brief(sale));
    const after = (await own.get(`/supplier-credit/deliveries/${d.id}`)).data?.data;
    const kl = after?.lines?.find((l: any) => l.variantId === kv!.id);
    check('the delivery shows 1 sold, 2 left', kl?.sold === 1 && kl?.left === 2, kl);
    check('Ravi is owed 8,000 for it (the agreed price)', Number(after?.money?.owed ?? after?.owed) === 8000, after?.money ?? after);
  } finally {
    await removeShop(C).catch(e => console.error('cleanup failed', e));
    await prisma.$disconnect();
  }
  console.log(`\n${good} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

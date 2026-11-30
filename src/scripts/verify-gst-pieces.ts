/**
 * GST BY WHAT IT IS (30 Nov 2026, owner: "do the GST correct thing and fix all scenarios"), every case of the table
 * given to the owner, against the pure engine AND the real local server and database:
 *
 *   A  the rule itself: a saree 5% at any price; a stitched piece 5% up to Rs 2,500 a piece before GST, 18% above;
 *      the awkward band (Rs 2,625-2,950 including GST) at 18%, said on the bill; per piece, after discount
 *   B  bills (buildBill): mixed baskets, three kurtis, a discount crossing the line, 3% jewellery, an old 12% product
 *      kept, a service, a shop not registered / on composition, another state (IGST), a return reversing at its rate
 *   C  products (the API the screens use): a saree or fabric cannot be "by the piece"; a stitched kurti can;
 *      "Not set" clears a rate
 *   D  a real till sale in a GST-registered shop: the frozen rate on each line, with and without a discount
 *   E  the POS catalogue: the rate for the piece at its price, and the rule to work it out again
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-gst-pieces.ts
 */
import crypto from 'node:crypto';
import axios, { AxiosInstance } from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import { buildBill, type BillLineInput } from '../services/pricing/bill';
import { freezeTaxForLine } from '../services/pricing/freezeTax';
import { pieceRate } from '../services/pricing/tax';
import { listForPos } from '../services/pos/pos-catalogue.service';
import { whatsappClient } from '../services/whatsapp/client';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
(whatsappClient as any).send = async () => { throw new Error('no WhatsApp in this suite'); };
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};
const P = (r: number) => Math.round(r * 100);
const line = (label: string, unitRupees: number, o: Partial<BillLineInput> = {}, qty = 1): BillLineInput => ({
  label, quantity: qty, netUnitPriceMinor: P(unitRupees), lineTotalMinor: P(unitRupees) * qty,
  hsnCode: '6204', taxRateBps: 500, taxSlabbed: true, priceIsExclusive: false, ...o
});
const saree = (label: string, r: number): BillLineInput => line(label, r, { hsnCode: '5007', taxSlabbed: false, taxRateBps: 500 });
const bill = (lines: BillLineInput[], o: { registration?: any; place?: string } = {}) =>
  buildBill({ registration: o.registration ?? 'REGULAR', shopStateCode: '36', placeOfSupplyStateCode: o.place ?? null, lines });

async function main() {
  console.log('A. THE RULE');
  const cases: [string, number, boolean, number][] = [
    ['a ₹2,000 kurti (incl. GST)', 2000, false, 500],
    ['a ₹2,500 kurti (incl. GST)', 2500, false, 500],
    ['₹2,625 incl. GST (₹2,500 before GST at 5%)', 2625, false, 500],
    ['₹2,626 incl. GST (the band)', 2626, false, 1800],
    ['₹2,800 incl. GST (the band)', 2800, false, 1800],
    ['₹2,950 incl. GST (₹2,500 before GST at 18%)', 2950, false, 1800],
    ['a ₹4,000 lehenga', 4000, false, 1800],
    ['₹2,500 before GST (price excludes GST)', 2500, true, 500],
    ['₹2,500.01 before GST', 2500.01, true, 1800]
  ];
  for (const [what, r, ex, want] of cases) check(`${what}: ${want / 100}%`, pieceRate(P(r), ex) === want, pieceRate(P(r), ex));

  console.log('\nB. BILLS');
  let b = bill([saree('Kanchi saree', 40000), saree('Cotton saree', 900)]);
  check('1. a ₹40,000 saree and a ₹900 saree: both 5% (fabric, any price)', b.lines.every(l => l.rateBpsCharged === 500), b.lines.map(l => l.rateBpsCharged));
  b = bill([line('Kurti', 2000, {}, 3)]);
  check('7. three kurtis at ₹2,000 (₹6,000 line): 5%, the limit is per piece', b.lines[0].rateBpsCharged === 500 && b.lines[0].quantity === 3, b.lines[0].rateBpsCharged);
  b = bill([line('Lehenga', 4000)]);
  check('5. a ₹4,000 lehenga set to 5% on the product: charged 18% (₹610.17 GST inside ₹4,000)', b.lines[0].rateBpsCharged === 1800 && b.payableMinor === P(4000)
    && Math.abs(b.lines[0].cgstMinor + b.lines[0].sgstMinor - 61017) <= 1, { rate: b.lines[0].rateBpsCharged, tax: b.lines[0].cgstMinor + b.lines[0].sgstMinor });
  b = bill([line('Lehenga', 2400)]);
  check('6. the same lehenga at ₹2,700 with ₹300 off (₹2,400 paid): 5%', b.lines[0].rateBpsCharged === 500, b.lines[0].rateBpsCharged);
  b = bill([line('Lehenga set', 2800)]);
  check('16. a set at ₹2,800 incl. GST: 18%, and the bill says why', b.lines[0].rateBpsCharged === 1800 && b.warnings.some(w => /between ₹2,625 and ₹2,950/.test(w)), b.warnings);
  check('...no "please check" warning on a piece that was charged right', !b.warnings.some(w => /please check/.test(w)), b.warnings);
  b = bill([saree('Saree', 3000), line('Stitched blouse', 3200)]);
  check('9. a saree (₹3,000) and its stitched blouse (₹3,200) as two lines: 5% and 18%', b.lines[0].rateBpsCharged === 500 && b.lines[1].rateBpsCharged === 1800, b.lines.map(l => l.rateBpsCharged));
  b = bill([line('Kundan necklace', 1500, { hsnCode: '7117', taxSlabbed: false, taxRateBps: 300 })]);
  check('11. imitation jewellery at 3%', b.lines[0].rateBpsCharged === 300, b.lines[0].rateBpsCharged);
  b = bill([line('Old product', 1000, { taxSlabbed: false, taxRateBps: 1200 })]);
  check('an old product still at 12%: billed 12% until the shop changes it (never changed silently)', b.lines[0].rateBpsCharged === 1200, b.lines[0].rateBpsCharged);
  b = bill([line('Blouse stitching', 800, { hsnCode: '998821', taxSlabbed: false, taxRateBps: 500 })]);
  check('10. a stitching service at the rate the shop set (5%)', b.lines[0].rateBpsCharged === 500, b.lines[0].rateBpsCharged);
  b = bill([line('Lehenga', 4000)], { registration: 'UNREGISTERED' });
  check('15. a shop not registered: no GST at all, the customer pays ₹4,000', b.lines[0].rateBpsCharged === 0 && b.totalTaxMinor === 0 && b.payableMinor === P(4000), b.totalTaxMinor);
  b = bill([line('Lehenga', 4000)], { registration: 'COMPOSITION' });
  check('15. composition scheme: a Bill of Supply, no GST', b.documentKind === 'BILL_OF_SUPPLY' && b.totalTaxMinor === 0, b.documentKind);
  b = bill([line('Lehenga', 4000)], { place: '29' });
  check('14. an order to another state: IGST at 18%, no CGST/SGST', b.interState && b.lines[0].igstMinor > 0 && b.lines[0].cgstMinor === 0 && b.lines[0].rateBpsCharged === 1800, b.lines[0]);
  b = bill([line('Kurti', 3000, { hsnCode: null })]);
  check('a stitched piece with no HSN: the bill says what to set (no rate needed)', b.problems.some(p => /no HSN code/.test(p)), b.problems);
  b = bill([line('Kurti', 3000, { taxRateBps: null })]);
  check('...with an HSN but no rate typed: fine, the piece rule gives 18%', b.problems.length === 0 && b.lines[0].rateBpsCharged === 1800, b.problems);
  const fz = freezeTaxForLine({ hsnCode: '6204', taxRateBps: 500, taxSlabbed: true, priceIsExclusive: false }, { quantity: 2, unitPriceMinor: P(3000), totalPriceMinor: P(5400) }, true, false);
  check('6/13. a sale line of 2 at ₹2,700 each after discount (₹5,400): frozen at 18% (per piece ₹2,700 is in the band)', fz.taxRateBps === 1800, fz.taxRateBps);
  const fz2 = freezeTaxForLine({ hsnCode: '6204', taxRateBps: 500, taxSlabbed: true, priceIsExclusive: false }, { quantity: 2, unitPriceMinor: P(2700), totalPriceMinor: P(4800) }, true, false);
  check('13. the rate is FROZEN on the line (₹2,400 each -> 5%): a return reverses at that same rate', fz2.taxRateBps === 500, fz2.taxRateBps);

  console.log('\nC. PRODUCTS (the screens\' API)');
  const shop = await makeThrowawayShop('GstPieces');
  const C = shop.clientId;
  const own: AxiosInstance = axios.create({ baseURL: BASE, headers: { Authorization: `Bearer ${shop.tokens.SUPER_ADMIN}`, 'x-location-id': shop.locationId }, validateStatus: () => true, timeout: 120_000 });
  try {
    const mk = (body: any) => own.post('/products', { category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 4000, status: 'DRAFT', ...body });
    const sareeSlab = await mk({ title: 'Silk saree', dressType: 'Saree', hsnCode: '5007', taxRateBps: 500, taxSlabbed: true });
    check('a saree set to "by the piece": refused in words', sareeSlab.status === 400 && /saree or fabric is 5% GST at any price/.test(sareeSlab.data?.message ?? ''), sareeSlab.data);
    const fabricSlab = await mk({ title: 'Silk cloth', soldBy: 'METRE', kind: 'FABRIC', hsnCode: '5007', taxRateBps: 500, taxSlabbed: true });
    check('cloth by the metre set to "by the piece": refused', fabricSlab.status === 400, fabricSlab.data);
    const kurti = await mk({ title: 'Anarkali kurti', dressType: 'Kurti', hsnCode: '6204', taxRateBps: 500, taxSlabbed: true });
    check('a stitched kurti "by the piece": saved', kurti.status === 201 || kurti.status === 200, kurti.data);
    const kid = kurti.data?.data?.id;
    const toSaree = await own.patch(`/products/${kid}`, { dressType: 'Saree' });
    check('...changing that kurti into a saree while "by the piece": refused, says what to choose', toSaree.status === 400 && /Choose "Saree or fabric"/.test(toSaree.data?.message ?? ''), toSaree.data);
    const sareeOk = await mk({ title: 'Kanchi saree', dressType: 'Saree', hsnCode: '5007', taxRateBps: 500, taxSlabbed: false });
    check('a saree "Saree or fabric" (5%): saved', sareeOk.status === 201 || sareeOk.status === 200, sareeOk.data);
    const other = await mk({ title: 'Necklace', hsnCode: '7117', taxRateBps: 300 });
    const clear = await own.patch(`/products/${other.data?.data?.id}`, { taxRateBps: null });
    const after = await prisma.product.findUnique({ where: { id: other.data?.data?.id } });
    check('"Not set" clears a rate the product had', clear.status === 200 && after?.taxRateBps === null, { status: clear.status, rate: after?.taxRateBps });

    console.log('\nD. A REAL TILL SALE IN A GST-REGISTERED SHOP');
    await prisma.clientSettings.update({ where: { clientId: C }, data: { gstRegistration: 'REGULAR', gstNumber: '36AABCU9603R1ZX', gstStateCode: '36' } as any });
    await prisma.product.update({ where: { id: kid }, data: { status: 'ACTIVE', publishedAt: new Date() } as any });
    const kv = await prisma.productVariant.create({ data: { clientId: C, productId: kid, variantCode: `GV-${Date.now()}`, sku: `GK-${Date.now()}`, colorName: 'Red', size: 'M', sellingPrice: 4000 } as any });
    await prisma.inventoryStock.create({ data: { clientId: C, variantId: kv.id, locationId: shop.locationId, quantity: 10 } });
    const sell = async (qty: number, amount: number, extra: any = {}) => {
      const q = await own.post('/pricing/quote', { locationId: shop.locationId, channel: 'POS', lines: [{ variantId: kv.id, quantity: qty }] });
      return own.post('/counter-sales', { saleId: crypto.randomUUID(), locationId: shop.locationId, quoteId: q.data?.data?.quoteId, customer: { phone: `+91 95${String(Date.now()).slice(-8)}`, name: 'Asha' }, items: [{ variantId: kv.id, quantity: qty }], payments: [{ method: 'CASH', amount }], ...extra });
    };
    const s1 = await sell(1, 4000);
    const i1 = await prisma.salesOrderItem.findFirst({ where: { salesOrder: { clientId: C }, variantId: kv.id }, orderBy: { createdAt: 'desc' } });
    check('the till sells the ₹4,000 kurti (product says 5%): the line is frozen at 18%', (s1.status === 201 || s1.status === 200) && i1?.taxRateBps === 1800, { s: s1.status, data: s1.data?.message, rate: i1?.taxRateBps });
    const s2 = await sell(1, 2400, { manualDiscount: { amount: 1600, reason: 'Clearance' } });
    const i2 = await prisma.salesOrderItem.findFirst({ where: { salesOrder: { clientId: C }, variantId: kv.id }, orderBy: { createdAt: 'desc' } });
    check('the same kurti with ₹1,600 off (₹2,400 paid): frozen at 5%', (s2.status === 201 || s2.status === 200) && i2?.taxRateBps === 500, { s: s2.status, data: s2.data?.message, rate: i2?.taxRateBps });

    console.log('\nE. THE POS CATALOGUE');
    const page: any = await listForPos({ clientId: C, locationIds: [] } as any, { limit: 50 });
    const v: any = page.products.flatMap((p: any) => p.variants).find((x: any) => x.variantCode === kv.variantCode);
    check('the till is told 18% for the ₹4,000 kurti, and the rule (5%/18%, ₹2,500 a piece before GST)', v?.taxRateBps === 1800 && v?.taxRule?.perPiece === true && v.taxRule.thresholdPaise === 250000, v ? { rate: v.taxRateBps, rule: v.taxRule } : 'not in the catalogue');
  } finally {
    await removeShop(C).catch(e => console.error('cleanup failed', e));
  }
}

main()
  .catch(e => { bad++; console.error('CRASH', e); })
  .finally(async () => { console.log(`\n${good} passed, ${bad} problems`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

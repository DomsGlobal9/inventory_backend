/**
 * MORE ABOUT IT (30 Nov 2026, owner: "occasion, wedding-type saree and those things, while adding a product and in
 * settings; wording mismatch fabrics / crafts"), against the real local server and database:
 *
 *   A  a new shop gets the lists (Occasions, Weaves / styles, Patterns, Borders, Blouse) from the Default template
 *   B  create: several occasions (one of each), weave, pattern, border, blouse saved; blanks are "not set"
 *   C  refusals: more than 12 occasions, an empty occasion name, null occasions -- in words, nothing saved
 *   D  edit: occasions replaced (repeats dropped), a detail cleared, an edit that does not mention them keeps them
 *   E  Settings: "in use" counts for occasions (a product with two counts once for each) and the other lists;
 *      an occasion in use cannot be deleted, an unused one can; another shop's products never count
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-product-details.ts
 */
import axios, { AxiosInstance } from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};
const okStatus = (s: number) => s === 200 || s === 201;

async function main() {
  const shop = await makeThrowawayShop('Details');
  const other = await makeThrowawayShop('DetailsOther');
  const C = shop.clientId;
  const api = (s: typeof shop): AxiosInstance => axios.create({ baseURL: BASE, headers: { Authorization: `Bearer ${s.tokens.SUPER_ADMIN}`, 'x-location-id': s.locationId }, validateStatus: () => true, timeout: 120_000 });
  const own = api(shop), theirs = api(other);
  const mk = (a: AxiosInstance, body: any) => a.post('/products', { category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 4000, status: 'DRAFT', dressType: 'Saree', hsnCode: '5007', taxRateBps: 500, ...body });
  const read = (id: string) => prisma.product.findUnique({ where: { id }, select: { occasions: true, weave: true, pattern: true, border: true, blouse: true, fabric: true, craft: true } }) as any;
  try {
    console.log('A. THE LISTS FOR A NEW SHOP');
    const cfg = await own.get('/catalog/config');
    const d = cfg.data?.data ?? {};
    const labels = (t: string) => (d[t] ?? []).map((x: any) => x.label);
    check('Occasions: Wedding, Bridal, Festive, Party wear, Daily wear, Office wear, Casual', ['Wedding', 'Bridal', 'Festive', 'Party wear', 'Daily wear', 'Office wear', 'Casual'].every(l => labels('OCCASION').includes(l)), labels('OCCASION'));
    check('Saree types: 13, incl. Kanchipuram, Banarasi, Pochampally, Gadwal, Venkatagiri', labels('WEAVE').length === 13 && ['Kanchipuram', 'Banarasi', 'Pochampally', 'Gadwal', 'Venkatagiri'].every(l => labels('WEAVE').includes(l)), labels('WEAVE'));
    // Owner, 30 Nov: "the weave style and craft is same i think" -- so no name sits in two lists.
    const inTwo = (a: string, b: string) => labels(a).filter((l: string) => labels(b).some((m: string) => m.toLowerCase() === l.toLowerCase() || m.toLowerCase().includes(l.toLowerCase()) || l.toLowerCase().includes(m.toLowerCase())));
    check('no saree type is also a fabric or a craft (no Kota, Organza, Linen, Ikat twice)', inTwo('WEAVE', 'MATERIAL').length === 0 && inTwo('WEAVE', 'DESIGN_TYPE').length === 0, { fabric: inTwo('WEAVE', 'MATERIAL'), craft: inTwo('WEAVE', 'DESIGN_TYPE') });
    check('no pattern is also a craft ("Plain" only in Craft / work)', inTwo('PATTERN', 'DESIGN_TYPE').length === 0, inTwo('PATTERN', 'DESIGN_TYPE'));
    check('Patterns 8, Borders 6, Blouse 3', labels('PATTERN').length === 8 && labels('BORDER').length === 6 && labels('BLOUSE').length === 3, [labels('PATTERN').length, labels('BORDER').length, labels('BLOUSE').length]);
    check('...each list in its set order (Wedding first, Casual last)', labels('OCCASION')[0] === 'Wedding' && labels('OCCASION').at(-1) === 'Casual', labels('OCCASION'));
    check('the old two are still there (Fabrics = MATERIAL, Craft / work = DESIGN_TYPE)', labels('MATERIAL').length > 0 && labels('DESIGN_TYPE').length > 0, [labels('MATERIAL').length, labels('DESIGN_TYPE').length]);

    console.log('\nB. CREATE');
    const s1 = await mk(own, { title: 'Kanchi bridal saree', fabric: 'Pure Silk', craft: 'Zari Work', occasions: ['Wedding', ' Bridal ', 'Wedding'], weave: 'Kanchipuram', pattern: 'Temple motifs', border: 'Zari border', blouse: 'Blouse piece included' });
    const id1 = s1.data?.data?.id;
    const r1 = id1 ? await read(id1) : null;
    check('a saree with Wedding, Bridal (and Wedding again): saved once each, in the order chosen', okStatus(s1.status) && JSON.stringify(r1?.occasions) === '["Wedding","Bridal"]', { s: s1.status, m: s1.data?.message, r1 });
    check('...weave, pattern, border, blouse saved', r1?.weave === 'Kanchipuram' && r1?.pattern === 'Temple motifs' && r1?.border === 'Zari border' && r1?.blouse === 'Blouse piece included', r1);
    check('...fabric and craft as before', r1?.fabric === 'Pure Silk' && r1?.craft === 'Zari Work', r1);
    const g1 = await own.get(`/products/${id1}`);
    const gp = g1.data?.data ?? {};
    check('...and the product read back (what the product page shows) carries them', JSON.stringify(gp.occasions) === '["Wedding","Bridal"]' && gp.weave === 'Kanchipuram' && gp.blouse === 'Blouse piece included', gp);
    const s2 = await mk(own, { title: 'Plain saree', weave: '', pattern: '  ', occasions: [] });
    const r2 = s2.data?.data?.id ? await read(s2.data.data.id) : null;
    check('blanks are "not set": empty weave and pattern saved as nothing, no occasions', okStatus(s2.status) && r2?.weave === null && r2?.pattern === null && r2?.occasions.length === 0, { s: s2.status, m: s2.data?.message, r2 });
    const s3 = await mk(own, { title: 'Old-style saree' });
    const r3 = s3.data?.data?.id ? await read(s3.data.data.id) : null;
    check('a product made without them (the till, old apps): saved, nothing set', okStatus(s3.status) && r3?.occasions.length === 0 && r3?.weave === null, { s: s3.status, r3 });
    const s4 = await mk(own, { title: 'Party kurti', dressType: 'Kurti', hsnCode: '6204', occasions: ['Party wear'], pattern: 'Floral' });
    check('a kurti with an occasion and a pattern: saved', okStatus(s4.status), s4.data);

    console.log('\nC. REFUSED');
    const before = await prisma.product.count({ where: { clientId: C } });
    const many = await mk(own, { title: 'Too many', occasions: Array.from({ length: 13 }, (_, i) => `Occasion ${i + 1}`) });
    check('13 occasions: refused, says at most 12', many.status === 400 && /at most 12 occasions/i.test(JSON.stringify(many.data)), many.data);
    const empty = await mk(own, { title: 'Empty name', occasions: ['Wedding', '  '] });
    check('an empty occasion name: refused', empty.status === 400, empty.data);
    const nul = await mk(own, { title: 'Null', occasions: null });
    check('occasions: null refused (a list or nothing)', nul.status === 400, nul.data);
    const long = await mk(own, { title: 'Long', occasions: ['x'.repeat(61)] });
    check('an occasion name over 60 letters: refused', long.status === 400, long.data);
    check('...none of the refused ones saved', (await prisma.product.count({ where: { clientId: C } })) === before);
    const twelve = await mk(own, { title: 'Twelve', occasions: Array.from({ length: 12 }, (_, i) => `Occasion ${i + 1}`) });
    check('exactly 12: saved', okStatus(twelve.status), twelve.data);

    console.log('\nD. EDIT');
    const e1 = await own.patch(`/products/${id1}`, { occasions: ['Festive', 'Festive', 'Party wear'] });
    let r = await read(id1);
    check('occasions replaced by Festive, Party wear (the repeat dropped)', e1.status === 200 && JSON.stringify(r.occasions) === '["Festive","Party wear"]', { s: e1.status, m: e1.data?.message, r });
    const e2 = await own.patch(`/products/${id1}`, { border: null, weave: '' });
    r = await read(id1);
    check('border and weave cleared ("Not set")', e2.status === 200 && r.border === null && r.weave === null, { s: e2.status, r });
    const e3 = await own.patch(`/products/${id1}`, { title: 'Kanchi bridal saree (new)' });
    r = await read(id1);
    check('an edit that does not mention them keeps them (occasions, pattern, blouse)', e3.status === 200 && JSON.stringify(r.occasions) === '["Festive","Party wear"]' && r.pattern === 'Temple motifs' && r.blouse === 'Blouse piece included', r);
    const e4 = await own.patch(`/products/${id1}`, { occasions: [] });
    r = await read(id1);
    check('all occasions taken off', e4.status === 200 && r.occasions.length === 0, r);
    const e5 = await own.patch(`/products/${id1}`, { occasions: Array.from({ length: 13 }, (_, i) => `O${i}`) });
    r = await read(id1);
    check('editing to 13 occasions: refused, nothing changed', e5.status === 400 && r.occasions.length === 0, { s: e5.status, r });
    const e6 = await theirs.patch(`/products/${id1}`, { occasions: ['Wedding'] });
    r = await read(id1);
    check('another shop cannot edit them', e6.status >= 400 && r.occasions.length === 0, { s: e6.status, r });
    await own.patch(`/products/${id1}`, { occasions: ['Wedding', 'Festive'], weave: 'Kanchipuram' });

    console.log('\nE. SETTINGS: "IN USE" AND DELETE');
    // The other shop uses Wedding too: must not count here.
    await mk(theirs, { title: 'Their saree', occasions: ['Wedding', 'Festive'], weave: 'Kanchipuram' });
    const items = (await own.get('/catalog/items')).data?.data ?? [];
    const use = (type: string, label: string) => items.find((i: any) => i.type === type && i.label === label)?.usageCount;
    check('Wedding in use by 1 here (the other shop\'s does not count)', use('OCCASION', 'Wedding') === 1, use('OCCASION', 'Wedding'));
    check('Festive 1, Party wear 1 (the kurti), Bridal 0', use('OCCASION', 'Festive') === 1 && use('OCCASION', 'Party wear') === 1 && use('OCCASION', 'Bridal') === 0, [use('OCCASION', 'Festive'), use('OCCASION', 'Party wear'), use('OCCASION', 'Bridal')]);
    check('Kanchipuram 1, Temple motifs 1, Floral 1, Blouse piece included 1, Zari border 0', use('WEAVE', 'Kanchipuram') === 1 && use('PATTERN', 'Temple motifs') === 1 && use('PATTERN', 'Floral') === 1 && use('BLOUSE', 'Blouse piece included') === 1 && use('BORDER', 'Zari border') === 0,
      [use('WEAVE', 'Kanchipuram'), use('PATTERN', 'Temple motifs'), use('PATTERN', 'Floral'), use('BLOUSE', 'Blouse piece included'), use('BORDER', 'Zari border')]);
    const lower = await mk(own, { title: 'Lower case', occasions: ['wedding'] });
    const items2 = (await own.get('/catalog/items')).data?.data ?? [];
    check('an occasion typed "wedding" counts for Wedding (case does not matter)', okStatus(lower.status) && items2.find((i: any) => i.type === 'OCCASION' && i.label === 'Wedding')?.usageCount === 2, items2.find((i: any) => i.label === 'Wedding')?.usageCount);
    const wedding = items.find((i: any) => i.type === 'OCCASION' && i.label === 'Wedding');
    const del1 = await own.delete(`/catalog/items/${wedding?.id}`);
    check('deleting Wedding (in use): refused, says by how many', del1.status === 400 && /used by 2/.test(del1.data?.message ?? ''), del1.data);
    check('...Wedding still there', !!(await prisma.clientCatalogItem.findUnique({ where: { id: wedding.id } })));
    const bridal = items.find((i: any) => i.type === 'OCCASION' && i.label === 'Bridal');
    const del2 = await own.delete(`/catalog/items/${bridal?.id}`);
    check('deleting Bridal (not in use): done', del2.status === 200 && !(await prisma.clientCatalogItem.findUnique({ where: { id: bridal.id } })), del2.data);
    const kanchi = items.find((i: any) => i.type === 'WEAVE' && i.label === 'Kanchipuram');
    const del3 = await own.delete(`/catalog/items/${kanchi?.id}`);
    check('deleting Kanchipuram (in use): refused', del3.status === 400, del3.data);
    const add = await own.post('/catalog/items', { type: 'OCCASION', value: 'SANGEET', label: 'Sangeet' });
    const cfg2 = (await own.get('/catalog/config')).data?.data ?? {};
    check('a new occasion "Sangeet" added: offered on Add product (the config the screen reads)', okStatus(add.status) && (cfg2.OCCASION ?? []).some((x: any) => x.label === 'Sangeet'), add.data);
    check('...at the END of the list (after Casual), not in front of Wedding', (cfg2.OCCASION ?? []).at(-1)?.label === 'Sangeet' && cfg2.OCCASION[0]?.label === 'Wedding', (cfg2.OCCASION ?? []).map((x: any) => x.label));
    const s5 = await mk(own, { title: 'Sangeet lehenga', dressType: 'Lehenga', hsnCode: '6204', occasions: ['Sangeet'] });
    const r5 = s5.data?.data?.id ? await read(s5.data.data.id) : null;
    check('...and a product can use it', okStatus(s5.status) && JSON.stringify(r5?.occasions) === '["Sangeet"]', { s: s5.status, r5 });
  } finally {
    await removeShop(C).catch(e => console.error('cleanup failed', e));
    await removeShop(other.clientId).catch(e => console.error('cleanup failed', e));
  }
  console.log(`\n${good} passed, ${bad} failed`);
  await prisma.$disconnect();
  process.exit(bad ? 1 : 0);
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

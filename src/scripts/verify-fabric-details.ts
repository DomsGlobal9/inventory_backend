/**
 * Fabric details and kind types through the boutique API (16 Dec 2026; lib/fabric-details.ts).
 * LOCAL ONLY, against the real local server, with the boutique TEST key (as verify-fabric-uses.ts):
 *   A. the shared list: kind types (Border: Temple, Korvai...; Dori keeps CRM-B's keys), the 17 details, no GI claims
 *   B. a Kanchipuram saree with every detail, in shop words ("Kanjivaram", "pure zari"), read back as keys and labels,
 *      and the product's own columns (fabric, weave, border, pattern, craft, occasions) follow
 *   C. one detail changed, one cleared, the rest kept; an unknown word kept as OTHER; a second colour keeps the design's
 *   D. kind types: a border's sort, a kind with no sorts, a new kind drops the old sort
 *   E. refusals in words, and JS built-in names
 *
 *   DATABASE_URL/DIRECT_URL=local VERIFY_API_URL=http://localhost:4027/api/v1 BOUTIQUE_KEY_DIR=<dir with private.pem> \
 *   npx tsx src/scripts/verify-fabric-details.ts
 */
import fs from 'fs';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4027/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
const privateKey = fs.readFileSync(`${process.env.BOUTIQUE_KEY_DIR}/private.pem`, 'utf8');
const STAMP = Date.now().toString(36);
const T = `btqfd-${STAMP}`;
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ` :: ${JSON.stringify(d)?.slice(0, 600)}`}`); };
const pass = () => jwt.sign(
  { sub: 'crm-b', scope: ['modules:boutique'], tenant: T, onBehalfOf: { userId: 'staff-9', name: 'Meena (fabrics)', can: ['products:write', 'stock:write', 'products:delete'] } },
  privateKey, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-boutique-test', keyid: 'btq-1', expiresIn: '5m' }
);
let n = 0;
async function call(method: string, path: string, body?: unknown, raw?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${pass()}`, 'Content-Type': 'application/json' };
  if (method !== 'GET') headers['Idempotency-Key'] = `fd-${STAMP}-${++n}`;
  const r = await axios.request({ method, url: `${BASE}/internal/boutique${path}`, headers, data: raw ?? body, validateStatus: () => true, timeout: 90_000 });
  return { status: r.status, data: r.data?.data, message: r.data?.message ?? r.data?.error?.message };
}
const words = (m: unknown) => typeof m === 'string' && m.length > 10 && !/prisma|undefined|null|stack|TypeError|\bat \w+ \(/i.test(m);
const D = (r: any) => r.data?.fabricDetails ?? {};

async function run() {
  try {
    const l = await call('POST', '/link', { shopName: 'Fabric Details Test' });
    check(`a boutique-only shop for the test (${l.data?.clientId})`, l.status === 201 || l.status === 200, l);

    console.log('A. THE SHARED LIST');
    const opt = await call('GET', '/fabric-details/options');
    const types = (k: string) => opt.data?.kindTypes?.find((x: any) => x.kind === k)?.types ?? [];
    check('a Border has its sorts: Temple, Korvai, Ganga-Jamuna, Rettai pettu, Arai baagam', ['TEMPLE', 'KORVAI', 'GANGA_JAMUNA', 'RETTAI_PETTU', 'ARAI_BAAGAM', 'OTHER'].every(k => types('BORDER').some((t: any) => t.key === k)), types('BORDER'));
    check("a Dori keeps CRM-B's own keys (LATKAN_DORI, FABRIC_FLOWER_DORI, POTLI_DORI, OTHER_DORI)", ['LATKAN_DORI', 'FABRIC_FLOWER_DORI', 'POTLI_DORI', 'OTHER_DORI'].every(k => types('DORI').some((t: any) => t.key === k)), types('DORI'));
    const det = opt.data?.details ?? [];
    check(`17 details, each with a label (${det.length})`, det.length === 17 && det.every((d: any) => d.key && d.label), det.map((d: any) => d.key));
    const weave = det.find((d: any) => d.key === 'weave');
    check('saree types are grouped by state, with the spellings shops use', weave?.options?.some((x: any) => x.key === 'KANCHIPURAM' && x.group === 'Tamil Nadu' && x.alsoCalled?.includes('kanjivaram')) && weave.options.some((x: any) => x.key === 'POCHAMPALLY' && x.group === 'Andhra Pradesh / Telangana'), weave?.options?.slice(0, 3));
    check('no GI claims anywhere in the list (a GI tag is the weaver\'s, not the name\'s)', !/"gi"/.test(JSON.stringify(opt.data)));
    check('work and occasions take several; the rest one', det.find((d: any) => d.key === 'work')?.choose === 'many' && det.find((d: any) => d.key === 'occasions')?.choose === 'many' && det.find((d: any) => d.key === 'pallu')?.choose === 'one');
    const keysSeen = det.every((d: any) => !d.options || new Set(d.options.map((x: any) => x.key)).size === d.options.length);
    const namesClash = det.some((d: any) => {
      const sq = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
      const all = (d.options ?? []).flatMap((x: any) => [x.key, x.label, ...(x.alsoCalled ?? [])].map(sq).map((w: string) => `${w}|${x.key}`));
      const by = new Map<string, string>(); return all.some((e: string) => { const [w, k] = e.split('|'); const was = by.get(w); by.set(w, k); return was !== undefined && was !== k; });
    });
    check('no list has two options with the same key or the same spelling', keysSeen && !namesClash);

    console.log('B. A KANCHIPURAM SAREE, IN SHOP WORDS');
    const saree = {
      name: 'Kanchi pattu saree', designGroup: `FD-${STAMP}`, kind: 'FABRIC', unit: 'PIECE', color: 'Red', sellingPrice: 25000, sellInShop: true,
      kindType: 'sari',
      fabricDetails: { material: 'pure silk', weave: 'Kanjivaram', weaving: 'hand woven', border: 'temple border', borderWidth: 'broad', pallu: 'grand pallu', body: 'buttis', zari: 'pure zari', zariColour: 'golden', work: ['zardosi', 'Aari'], occasions: ['muhurtham', 'festival'], blouse: 'attached', sareeLengthM: 5.5, blouseLengthM: '0.8', silkMarkNo: 'SM 0042 1187' }
    };
    const s1 = await call('PUT', '/items/FD-RED', saree);
    check(`saved (${s1.status})`, s1.status === 201, s1);
    const r1 = await call('GET', '/items/FD-RED');
    const d1 = D(r1);
    check('kind type: "sari" is SAREE', r1.data?.kindType?.key === 'SAREE' && r1.data.kindType.label === 'Saree', r1.data?.kindType);
    check('"Kanjivaram" is KANCHIPURAM, with its state', d1.weave?.key === 'KANCHIPURAM' && d1.weave.label === 'Kanchipuram' && d1.weave.group === 'Tamil Nadu', d1.weave);
    check('"pure silk" PURE_SILK, "hand woven" HANDLOOM, "temple border" TEMPLE, "broad" BROAD', d1.material?.key === 'PURE_SILK' && d1.weaving?.key === 'HANDLOOM' && d1.border?.key === 'TEMPLE' && d1.borderWidth?.key === 'BROAD', d1);
    check('"grand pallu" RICH, "buttis" BUTTAS, "pure zari" PURE, "golden" GOLD, "attached" ATTACHED', d1.pallu?.key === 'RICH' && d1.body?.key === 'BUTTAS' && d1.zari?.key === 'PURE' && d1.zariColour?.key === 'GOLD' && d1.blouse?.key === 'ATTACHED', d1);
    check('work: Zardozi and Aari, both under Embroidery', d1.work?.map((w: any) => w.key).join() === 'ZARDOZI,AARI' && d1.work.every((w: any) => w.group === 'Embroidery'), d1.work);
    check('occasions: Wedding and Festive', d1.occasions?.map((w: any) => w.key).join() === 'WEDDING,FESTIVE', d1.occasions);
    check('lengths as numbers (5.5 m, "0.8" -> 0.8), Silk Mark number kept', d1.sareeLengthM === 5.5 && d1.blouseLengthM === 0.8 && d1.silkMarkNo === 'SM 0042 1187', d1);
    const p1 = await prisma.product.findFirst({ where: { boutiqueDesign: `FD-${STAMP}` } });
    check("the product's own columns follow, for Inventory's screens and the online shop", p1?.fabric === 'Pure silk (mulberry)' && p1?.weave === 'Kanchipuram' && p1?.border === 'Temple (gopuram / muggu)' && p1?.pattern === 'Buttas / buttis' && p1?.craft === 'Zardozi, Aari' && p1?.occasions.join() === 'Wedding / muhurtham,Festive', { fabric: p1?.fabric, weave: p1?.weave, border: p1?.border, pattern: p1?.pattern, craft: p1?.craft, occasions: p1?.occasions });
    const list = await call('GET', `/items?limit=50`);
    const row = list.data?.items?.find((i: any) => i.itemCode === 'FD-RED');
    check('the item list carries them too', row?.fabricDetails?.weave?.key === 'KANCHIPURAM' && row?.kindType?.key === 'SAREE', row?.fabricDetails);

    console.log('C. CHANGE ONE, CLEAR ONE, KEEP THE REST');
    await call('PUT', '/items/FD-RED', { name: saree.name, fabricDetails: { pallu: 'contrast', zariColour: null } });
    const d2 = D(await call('GET', '/items/FD-RED'));
    check('pallu now CONTRAST, zari colour gone, everything else kept', d2.pallu?.key === 'CONTRAST' && !('zariColour' in d2) && d2.weave?.key === 'KANCHIPURAM' && d2.work?.length === 2 && d2.silkMarkNo === 'SM 0042 1187', d2);
    const unknown = await call('PUT', '/items/FD-RED', { name: saree.name, fabricDetails: { weave: 'Kalyani cotton', work: ['zardozi', 'Hand painted'] } });
    const d3 = D(await call('GET', '/items/FD-RED'));
    check('a saree type not in the list is kept as OTHER with its words', unknown.status === 200 && d3.weave?.key === 'OTHER' && d3.weave.label === 'Kalyani cotton' && d3.weave.text === 'Kalyani cotton', d3.weave);
    check('one unknown work among known ones: Zardozi + OTHER "Hand painted"', d3.work?.map((w: any) => w.label).join() === 'Zardozi,Hand painted', d3.work);
    const p3 = await prisma.product.findFirst({ where: { boutiqueDesign: `FD-${STAMP}` } });
    check('the product\'s weave column says the shop\'s own words', p3?.weave === 'Kalyani cotton' && p3?.craft === 'Zardozi, Hand painted', { weave: p3?.weave, craft: p3?.craft });
    const same = await call('PUT', '/items/FD-RED', { name: saree.name, fabricDetails: { work: ['Zardozi', 'zardosi', 'ZARDOZI'] } });
    check('the same work three ways is kept once', same.status === 200 && D(await call('GET', '/items/FD-RED')).work?.length === 1);
    const green = await call('PUT', '/items/FD-GRN', { name: saree.name, designGroup: `FD-${STAMP}`, kind: 'FABRIC', unit: 'PIECE', color: 'Green', sellingPrice: 25000, fabricDetails: { zari: 'tested' } });
    const dg = D(await call('GET', '/items/FD-GRN')), dr = D(await call('GET', '/items/FD-RED'));
    check('a second colour of the design changes only what it sent; the design keeps the rest', green.status === 201 && dg.zari?.key === 'TESTED' && dg.border?.key === 'TEMPLE' && dg.silkMarkNo === 'SM 0042 1187' && dr.zari?.key === 'TESTED', { dg, green: green.status });
    const leave = await call('PUT', '/items/FD-GRN', { name: saree.name, sellingPrice: 24000 });
    check('a save without fabricDetails leaves them as they are', leave.status === 200 && D(await call('GET', '/items/FD-GRN')).border?.key === 'TEMPLE');

    console.log('D. KIND TYPES');
    const b = await call('PUT', '/items/FD-BRD', { name: 'Temple zari border', kind: 'BORDER', unit: 'METER', color: 'Gold', sellingPrice: 120, kindType: 'Ganga Jamuna' });
    const rb = await call('GET', '/items/FD-BRD');
    check('a border sold by the metre: "Ganga Jamuna" is GANGA_JAMUNA', b.status === 201 && rb.data?.kindType?.key === 'GANGA_JAMUNA' && rb.data.kindType.label === 'Ganga-Jamuna', rb.data?.kindType);
    const dori = await call('PUT', '/items/FD-DOR', { name: 'Potli dori', kind: 'DORI', unit: 'PIECE', color: 'Pink', sellingPrice: 40, kindType: 'potli' });
    check("a dori: \"potli\" is CRM-B's POTLI_DORI", dori.status === 201 && (await call('GET', '/items/FD-DOR')).data?.kindType?.key === 'POTLI_DORI');
    const zip = await call('PUT', '/items/FD-ZIP', { name: 'Invisible zip', kind: 'ZIPPER', unit: 'PIECE', color: 'Black', sellingPrice: 15, kindType: 'invisible' });
    check(`a kind with no sorts refuses a kind type, in words (${zip.status})`, zip.status === 400 && words(zip.message) && /no types/.test(zip.message), zip);
    const newKind = await call('PUT', '/items/FD-BRD', { name: 'Temple zari border', kind: 'LACE_TRIM' });
    check('a new kind drops the old kind\'s sort', newKind.status === 200 && (await call('GET', '/items/FD-BRD')).data?.kindType === null, (await call('GET', '/items/FD-BRD')).data?.kindType);
    const clearT = await call('PUT', '/items/FD-RED', { name: saree.name, kindType: null });
    check('kindType null clears it', clearT.status === 200 && (await call('GET', '/items/FD-RED')).data?.kindType === null);

    console.log('E. REFUSALS IN WORDS');
    const bads: [string, unknown, RegExp][] = [
      ['fabricDetails as text', 'silk', /must be an object/],
      ['fabricDetails as a list', ['silk'], /must be an object/],
      ['a detail that does not exist', { colour: 'red' }, /not a fabric detail/],
      ['a saree 50 m long', { sareeLengthM: 50 }, /between 1 and 12/],
      ['a saree length in words', { sareeLengthM: 'six' }, /between 1 and 12/],
      ['13 kinds of work', { work: Array.from({ length: 13 }, (_, i) => `w${i}`) }, /at most 12/],
      ['a Silk Mark number as an object', { silkMarkNo: { a: 1 } }, /must be text/],
      ['a border width not in the list', { borderWidth: 'enormous' }, /not one of/],
      ['a zari colour not in the list', { zariColour: 'purple' }, /not one of/],
      ['a detail with no word', { material: '   ' }, /give a word/],
      ['a detail as a number', { pallu: 5 }, /give a word/]
    ];
    for (const [name, fd, want] of bads) {
      const r = await call('PUT', '/items/FD-RED', { name: saree.name, fabricDetails: fd });
      check(`${name}: refused (${r.status})`, r.status === 400 && words(r.message) && want.test(r.message) && r.message.startsWith('FD-RED:'), r);
    }
    for (const k of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const r = await call('PUT', '/items/FD-RED', undefined, `{"name":"Kanchi pattu saree","fabricDetails":{"${k}":"x"}}`);
      check(`"${k}" is not a detail (no crash, ${r.status})`, r.status === 400 && /not a fabric detail/.test(r.message ?? ''), r);
    }
    const kt = await call('PUT', '/items/FD-BRD', { name: 'x', kindType: { key: 'constructor' } });
    check(`a kind type named "constructor" is kept as Other, never a crash (${kt.status})`, kt.status === 200 && (await call('GET', '/items/FD-BRD')).data?.kindType?.key === 'OTHER');
    const after = D(await call('GET', '/items/FD-RED'));
    check('nothing refused changed the saree', after.border?.key === 'TEMPLE' && after.silkMarkNo === 'SM 0042 1187' && after.work?.length === 1, after);
    const wipe = await call('PUT', '/items/FD-RED', { name: saree.name, fabricDetails: null });
    check('fabricDetails null clears them all', wipe.status === 200 && Object.keys(D(await call('GET', '/items/FD-RED'))).length === 0 && Object.keys(D(await call('GET', '/items/FD-GRN'))).length === 0);
    const plain = await call('PUT', '/items/FD-PLN', { name: 'Plain lining', kind: 'LINING', unit: 'METER', color: 'White', sellingPrice: 60 });
    const rp = await call('GET', '/items/FD-PLN');
    check('an item never given details shows {} and kindType null', plain.status === 201 && JSON.stringify(rp.data?.fabricDetails) === '{}' && rp.data?.kindType === null, rp.data);
  } finally {
    const ids = (await prisma.boutiqueLink.findMany({ where: { tenant: { startsWith: 'btqfd-' } }, select: { clientId: true } })).map(r => r.clientId);
    const tables = await prisma.$queryRaw<{ table_name: string }[]>`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'client_id'`;
    await prisma.$executeRawUnsafe(`DELETE FROM inventory_product_images WHERE product_id IN (SELECT id FROM inventory_products WHERE client_id = ANY($1))`, ids).catch(() => undefined);
    for (let round = 0; round < 6; round++) {
      let left = 0;
      for (const t of tables) { try { await prisma.$executeRawUnsafe(`DELETE FROM "${t.table_name}" WHERE client_id = ANY($1)`, ids); } catch { left++; } }
      if (!left) break;
    }
    await prisma.boutiqueLink.deleteMany({ where: { tenant: { startsWith: 'btqfd-' } } }).catch(() => undefined);
    console.log(`  cleaned up ${ids.length} test shop(s)`);
  }
}

run().catch(e => { bad++; console.error('STOPPED:', e); }).finally(async () => { console.log(`${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

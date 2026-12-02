/**
 * What a fabric can be used for, through the boutique API (2 Dec 2026; services/fabric-uses, lib/fabric-taxonomy).
 * LOCAL ONLY, against the real local server, with the boutique TEST key (as verify-boutique.ts):
 *   A. the shared list: garments, sections, parts (CRM-B's keys)
 *   B. add, list, add again (nothing twice), the same request again (a replay), photos
 *   C. refusals in words: unknown garment/section/part, a part before a section, http photos, too many, no
 *      products:write, unknown item, a ready-made garment, a shop that does not sell fabrics
 *   D. change one (and a clash), remove one, replace all, remove all
 *   E. point 4: a new item code keeps the uses; an archived colour keeps them; a deleted item takes them away
 *
 *   DATABASE_URL/DIRECT_URL=local VERIFY_API_URL=http://localhost:4036/api/v1 BOUTIQUE_KEY_DIR=<dir with private.pem> \
 *   npx tsx src/scripts/verify-fabric-uses.ts
 */
import fs from 'fs';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
const privateKey = fs.readFileSync(`${process.env.BOUTIQUE_KEY_DIR}/private.pem`, 'utf8');
const STAMP = Date.now().toString(36);
const T = `btqfu-${STAMP}`;
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ` :: ${JSON.stringify(d)?.slice(0, 500)}`}`); };
const pass = (can: string[] = ['products:write', 'stock:write', 'products:delete']) => jwt.sign(
  { sub: 'crm-b', scope: ['modules:boutique'], tenant: T, onBehalfOf: { userId: 'staff-9', name: 'Meena (fabrics)', can } },
  privateKey, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-boutique-test', keyid: 'btq-1', expiresIn: '5m' }
);
let n = 0;
async function call(method: string, path: string, body?: unknown, o: { can?: string[]; key?: string } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${pass(o.can)}` };
  if (method !== 'GET') headers['Idempotency-Key'] = o.key ?? `fu-${STAMP}-${++n}`;
  const r = await axios.request({ method, url: `${BASE}/internal/boutique${path}`, headers, data: body, validateStatus: () => true, timeout: 90_000 });
  return { status: r.status, data: r.data?.data, message: r.data?.message, replay: r.headers['idempotent-replay'] };
}
const L = (o: any) => (o?.uses ?? []).map((u: any) => u.path).sort().join(' + ');

async function run() {
  let clientId = '';
  try {
    const l = await call('POST', '/link', { shopName: 'Fabric Uses Test' });
    clientId = l.data?.clientId;
    check(`a boutique-only shop for the test (${clientId})`, l.status === 201 || l.status === 200, l);
    const silk = { name: 'Banarasi silk', designGroup: `FU-${STAMP}`, kind: 'FABRIC', unit: 'METER', color: 'Red', colorHex: '#c00000', widthCm: 112, sellingPrice: 600, purchasePrice: 350, gstPercent: 5, hsnCode: '5007', sellInShop: true };
    check('two colours of a fabric', (await call('PUT', '/items/FU-RED', silk)).status === 201 && (await call('PUT', '/items/FU-GRN', { ...silk, color: 'Green', colorHex: '#008000' })).status === 201);

    console.log('A. THE SHARED LIST');
    const opt = await call('GET', '/placements/options');
    const leh = opt.data?.garments?.find((g: any) => g.key === 'lehenga');
    check(`garments with CRM-B's keys (${opt.data?.garments?.length} garments)`, opt.status === 200 && opt.data.garments.length === 24 && opt.data.garments.some((g: any) => g.key === 'saree' && g.label === 'Saree'), opt.data?.garments?.map((g: any) => g.key));
    check(`the lehenga has its Skirt section with Border and Waistband`, leh?.sectionLabel === 'Lehenga Section' && leh.sections[0].key === 'SKIRT' && leh.sections[0].parts.some((p: any) => p.key === 'BORDER') && leh.sections[0].parts.some((p: any) => p.key === 'WAISTBAND'), leh);
    check('the parts list (key -> label)', opt.data?.parts?.find((p: any) => p.key === 'MAIN_FABRIC')?.label === 'Body');

    console.log('B. ADD AND READ');
    check('nothing yet', (await call('GET', '/items/FU-RED/placements')).data?.uses?.length === 0);
    const uses = [{ garment: 'lehenga', section: 'SKIRT', slot: 'BORDER' }, { garment: 'lehenga', section: 'SKIRT', slot: 'WAISTBAND' }, { garment: 'blouse', slot: 'MAIN_FABRIC', imageUrls: ['https://img.test/blouse.jpg'] }, { garment: 'saree' }];
    const a1 = await call('POST', '/items/FU-RED/placements', { placements: uses }, { key: `fu-${STAMP}-add1` });
    check(`added 4 (${L(a1.data)})`, a1.status === 201 && a1.data?.added === 4 && L(a1.data) === 'Blouse / Body + Lehenga / Skirt / Border + Lehenga / Skirt / Waistband + Saree', a1);
    check('a use keeps its photos', a1.data?.uses?.find((u: any) => u.garment === 'blouse')?.imageUrls?.[0] === 'https://img.test/blouse.jpg');
    const rep = await call('POST', '/items/FU-RED/placements', { placements: uses }, { key: `fu-${STAMP}-add1` });
    check(`the same request again is a replay, the same answer (${rep.replay})`, rep.status === 201 && rep.replay === 'true' && rep.data?.added === 4);
    const a2 = await call('POST', '/items/FU-RED/placements', { placements: uses.slice(0, 2) });
    check(`adding what is there adds nothing (added ${a2.data?.added}, still 4)`, a2.status === 201 && a2.data?.added === 0 && a2.data?.uses?.length === 4, a2);
    check('the Green colour has its own (none)', (await call('GET', '/items/FU-GRN/placements')).data?.uses?.length === 0);

    console.log('C. REFUSALS, IN WORDS');
    const r = async (body: any, o: any = {}, code = 'FU-RED') => call('POST', `/items/${code}/placements`, body, o);
    const e1 = await r({ placements: [{ garment: 'sari' }] });
    check(`an unknown garment: 400 "${e1.message}"`, e1.status === 400 && /"sari" is not a garment/.test(e1.message ?? ''), e1);
    const e2 = await r({ placements: [{ garment: 'lehenga', slot: 'BORDER' }] });
    check(`a part before the section: 400 "${e2.message}"`, e2.status === 400 && /Lehenga needs a section before a part/.test(e2.message ?? ''), e2);
    const e3 = await r({ placements: [{ garment: 'saree', slot: 'WAISTBAND' }] });
    check(`a part the garment does not have: 400 "${e3.message}"`, e3.status === 400 && /"WAISTBAND" is not a part of Saree/.test(e3.message ?? ''), e3);
    const e4 = await r({ placements: [{ garment: 'lehenga', section: 'BLOUSE' }] });
    check(`a section the garment does not have: 400`, e4.status === 400 && /"BLOUSE" is not a section of Lehenga/.test(e4.message ?? ''), e4);
    const e5 = await r({ placements: [{ garment: 'saree', imageUrls: ['http://plain.test/a.jpg'] }] });
    check(`an http photo: 400`, e5.status === 400 && /not an https link/.test(e5.message ?? ''), e5);
    const e6 = await r({ placements: 'saree' });
    check(`not a list: 400 with an example`, e6.status === 400 && /Send uses as a list/.test(e6.message ?? ''), e6);
    const e7 = await r({ placements: [{ garment: 'saree' }] }, { can: ['stock:write'] });
    check(`without products:write: 403`, e7.status === 403 && /products:write/.test(e7.message ?? ''), e7);
    check('an unknown item: 404', (await call('GET', '/items/NOPE-1/placements')).status === 404);
    // A ready-made garment made in Inventory (no kind, by the piece, on sale): found by its Inventory code, refused.
    const p = await prisma.product.create({ data: { clientId, title: 'Ready kurti', productCode: `RK-${STAMP}`, slug: `rk-${STAMP}`, category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 999, status: 'ACTIVE' } as any });
    const v = await prisma.productVariant.create({ data: { clientId, productId: p.id, sku: `RK-${STAMP}-M`, variantCode: `RKV-${STAMP}`, size: 'M' } as any });
    const e8 = await call('GET', `/items/RKV-${STAMP}/placements`);
    check(`a ready-made garment (by its Inventory code): 400 "${e8.message}"`, e8.status === 400 && /ready-made garment/.test(e8.message ?? ''), e8);
    await prisma.productVariant.delete({ where: { id: v.id } }); await prisma.product.delete({ where: { id: p.id } });
    await prisma.clientSettings.update({ where: { clientId }, data: { fabricsOn: false } });
    const e9 = await call('GET', '/items/FU-RED/placements');
    check(`a shop that does not sell fabrics: 403 "${e9.message}"`, e9.status === 403 && /does not sell fabrics/.test(e9.message ?? ''), e9);
    await prisma.clientSettings.update({ where: { clientId }, data: { fabricsOn: true } });

    console.log('D. CHANGE, REMOVE, REPLACE');
    const now = (await call('GET', '/items/FU-RED/placements')).data;
    const border = now.uses.find((u: any) => u.slot === 'BORDER');
    const ch = await call('PATCH', `/items/FU-RED/placements/${border.id}`, { slot: 'FLAIR', imageUrls: ['https://img.test/flair.jpg'] });
    check(`change one: Border -> Flair, with a photo (${L(ch.data)})`, ch.status === 200 && ch.data.uses.some((u: any) => u.id === border.id && u.slot === 'FLAIR' && u.imageUrls[0] === 'https://img.test/flair.jpg'), ch);
    const clash = await call('PATCH', `/items/FU-RED/placements/${border.id}`, { slot: 'WAISTBAND' });
    check(`change into one it already has: 409 "${clash.message}"`, clash.status === 409 && /already has Lehenga \/ Skirt \/ Waistband/.test(clash.message ?? ''), clash);
    check('change a use of another item: 404', (await call('PATCH', `/items/FU-GRN/placements/${border.id}`, { slot: 'BORDER' })).status === 404);
    const rm = await call('DELETE', `/items/FU-RED/placements/${border.id}`);
    check(`remove one (3 left)`, rm.status === 200 && rm.data.uses.length === 3 && !rm.data.uses.some((u: any) => u.id === border.id), rm);
    check('remove it again: 404', (await call('DELETE', `/items/FU-RED/placements/${border.id}`)).status === 404);
    const rp = await call('PUT', '/items/FU-RED/placements', { placements: [{ garment: 'dupatta', slot: 'BORDER' }, { garment: 'saree' }] });
    check(`replace all: exactly Dupatta / Border + Saree (${L(rp.data)})`, rp.status === 200 && L(rp.data) === 'Dupatta / Border + Saree', rp);
    const all = await call('DELETE', '/items/FU-RED/placements');
    check(`remove all (${all.data?.removed} removed, 0 left)`, all.status === 200 && all.data.removed === 2 && all.data.uses.length === 0, all);
    check('replace with an empty list is allowed (nothing left)', (await call('PUT', '/items/FU-RED/placements', { placements: [] })).status === 200);

    console.log('E. POINT 4: THE USES STAY WITH THE ITEM');
    await call('POST', '/items/FU-RED/placements', { placements: [{ garment: 'lehenga', section: 'SKIRT', slot: 'BORDER' }] });
    await call('POST', '/items/FU-GRN/placements', { placements: [{ garment: 'kurti', slot: 'MAIN_FABRIC' }] });
    await prisma.productVariant.updateMany({ where: { clientId, boutiqueRef: 'FU-RED' }, data: { boutiqueRef: 'FU-RED-NEW' } });
    const moved = await call('GET', '/items/FU-RED-NEW/placements');
    check(`a new item code keeps its uses (${L(moved.data)})`, moved.status === 200 && L(moved.data) === 'Lehenga / Skirt / Border', moved);
    check('the old code is gone (404)', (await call('GET', '/items/FU-RED/placements')).status === 404);
    const arch = await call('POST', '/items/FU-GRN/archive', {});
    const gv = await prisma.productVariant.findFirst({ where: { clientId, boutiqueRef: 'FU-GRN' }, select: { productId: true, product: { select: { status: true, importKey: true } } } });
    const after = await call('GET', '/items/FU-GRN/placements');
    check(`an archived colour keeps its uses (${arch.status}, now on ${gv?.product?.importKey ?? 'its product'} ${gv?.product?.status}: ${L(after.data)})`, [200, 201].includes(arch.status) && after.status === 200 && L(after.data) === 'Kurti / Body', { arch, after });
    // Deleting an item WITH a past (stock moved): it is kept off sale for the records, and its uses stay with it.
    const vid = (await prisma.productVariant.findFirst({ where: { clientId, boutiqueRef: 'FU-RED-NEW' }, select: { id: true } }))!.id;
    await call('POST', '/movements', { itemCode: 'FU-RED-NEW', kind: 'PURCHASE', quantity: 5, unitCost: 350 });
    const del = await call('DELETE', '/items/FU-RED-NEW?force=true');
    const kept = await prisma.fabricUse.findMany({ where: { variantId: vid }, select: { garment: true, slot: true } });
    check(`deleting an item with a past keeps it for the records, its uses stay WITH IT (${del.status}, historyKept ${del.data?.historyKept}, ${kept.length} use)`,
      [200, 201].includes(del.status) && del.data?.historyKept === true && kept.length === 1 && kept[0].slot === 'BORDER', { del, kept });
    // The same code made again is a NEW item: it starts with no uses (nothing leaks from the old one).
    const again = await call('PUT', '/items/FU-RED-NEW', { ...silk, color: 'Red' });
    const fresh = await call('GET', '/items/FU-RED-NEW/placements');
    check(`the code made again is a new item with no uses (${again.status}, ${fresh.data?.uses?.length} uses)`, [200, 201].includes(again.status) && fresh.status === 200 && fresh.data.uses.length === 0, { again: again.message, fresh });
    // Deleting a brand-new item (no past): it is erased, and its uses with it.
    await call('PUT', '/items/FU-NEW', { ...silk, color: 'Blue', colorHex: '#0000c0', designGroup: `FU2-${STAMP}`, sellInShop: false });
    await call('POST', '/items/FU-NEW/placements', { placements: [{ garment: 'gown' }] });
    const nid = (await prisma.productVariant.findFirst({ where: { clientId, boutiqueRef: 'FU-NEW' }, select: { id: true } }))!.id;
    const del2 = await call('DELETE', '/items/FU-NEW');
    const left = await prisma.fabricUse.count({ where: { variantId: nid } });
    check(`deleting a brand-new item erases it, and its uses with it (${del2.status}, historyKept ${del2.data?.historyKept}, ${left} left)`, [200, 201].includes(del2.status) && del2.data?.historyKept === false && left === 0, del2);
  } finally {
    // Boutique-only test shops (no logins) are removed table by table, as verify-boutique does; earlier runs too.
    const ids = (await prisma.boutiqueLink.findMany({ where: { tenant: { startsWith: 'btqfu-' } }, select: { clientId: true } })).map(r => r.clientId);
    const tables = await prisma.$queryRaw<{ table_name: string }[]>`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'client_id'`;
    await prisma.$executeRawUnsafe(`DELETE FROM inventory_product_images WHERE product_id IN (SELECT id FROM inventory_products WHERE client_id = ANY($1))`, ids).catch(() => undefined);
    for (let round = 0; round < 6; round++) {
      let left = 0;
      for (const t of tables) { try { await prisma.$executeRawUnsafe(`DELETE FROM "${t.table_name}" WHERE client_id = ANY($1)`, ids); } catch { left++; } }
      if (!left) break;
    }
    await prisma.boutiqueLink.deleteMany({ where: { tenant: { startsWith: 'btqfu-' } } }).catch(() => undefined);
    console.log(`  cleaned up ${ids.length} test shop(s)`);
  }
}

run().catch(e => { bad++; console.error('STOPPED:', e); }).finally(async () => { console.log(`${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

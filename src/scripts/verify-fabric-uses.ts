/**
 * Fabric placements (what a fabric can be used for), through the boutique API (2 Dec 2026; services/fabric-uses,
 * lib/fabric-taxonomy). Shaped the way CRM-B works (pulled ed5cb0a5: scaleezy_app/placements.py + reads.py).
 * LOCAL ONLY, against the real local server, with the boutique TEST key (as verify-boutique.ts):
 *   A. the shared list: garments, sections, slots (CRM-B's keys)
 *   B. add, list, add again (nothing twice), the same request again (a replay), photos
 *   C. refusals in words: unknown garment/section/slot, a slot before a section, http photos, not a list, no
 *      products:write, unknown item, a ready-made garment, a shop that does not sell fabrics, more than 100
 *   D. change one (and a clash), remove one, replace all, remove all
 *   E. CRM-B's way: placements on every item row (list and one), ?hasPlacements=1, its snake_case image_urls, the
 *      read-back-and-PUT round trip changes nothing, photos kept/cleared, 100 allowed, the same request at once
 *   F. point 4: a new item code keeps them; an archived colour keeps them; a deleted item with a past keeps them
 *      out of sight; the code made again starts empty; a brand-new item erased takes them away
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
const L = (o: any) => (o?.placements ?? []).map((u: any) => u.path).sort().join(' + ');

async function run() {
  let clientId = '';
  try {
    const l = await call('POST', '/link', { shopName: 'Fabric Placements Test' });
    clientId = l.data?.clientId;
    check(`a boutique-only shop for the test (${clientId})`, l.status === 201 || l.status === 200, l);
    const silk = { name: 'Banarasi silk', designGroup: `FU-${STAMP}`, kind: 'FABRIC', unit: 'METER', color: 'Red', colorHex: '#c00000', widthCm: 112, sellingPrice: 600, purchasePrice: 350, gstPercent: 5, hsnCode: '5007', sellInShop: true };
    check('two colours of a fabric', (await call('PUT', '/items/FU-RED', silk)).status === 201 && (await call('PUT', '/items/FU-GRN', { ...silk, color: 'Green', colorHex: '#008000' })).status === 201);
    check('linking a boutique switches fabrics on', (await prisma.clientSettings.findUnique({ where: { clientId } }))?.fabricsOn === true);

    console.log('A. THE SHARED LIST');
    const opt = await call('GET', '/placements/options');
    const leh = opt.data?.garments?.find((g: any) => g.key === 'lehenga');
    check(`garments with CRM-B's keys (${opt.data?.garments?.length} garments)`, opt.status === 200 && opt.data.garments.length === 24 && opt.data.garments.some((g: any) => g.key === 'saree' && g.label === 'Saree'), opt.data?.garments?.map((g: any) => g.key));
    check(`the lehenga has its Skirt section with Border and Waistband`, leh?.sectionLabel === 'Lehenga Section' && leh.sections[0].key === 'SKIRT' && leh.sections[0].slots.some((p: any) => p.key === 'BORDER') && leh.sections[0].slots.some((p: any) => p.key === 'WAISTBAND'), leh);
    check('the slots list (key -> label), named as CRM-B names it', opt.data?.slots?.find((p: any) => p.key === 'MAIN_FABRIC')?.label === 'Body' && !('parts' in opt.data));

    console.log('B. ADD AND READ');
    const first = await call('GET', '/items/FU-RED/placements');
    check(`nothing yet, and it may have some (canPlace ${first.data?.canPlace})`, first.data?.placements?.length === 0 && first.data?.canPlace === true && first.data?.itemCode === 'FU-RED', first);
    const list4 = [{ garment: 'lehenga', section: 'SKIRT', slot: 'BORDER' }, { garment: 'lehenga', section: 'SKIRT', slot: 'WAISTBAND' }, { garment: 'blouse', slot: 'MAIN_FABRIC', imageUrls: ['https://img.test/blouse.jpg'] }, { garment: 'saree' }];
    const a1 = await call('POST', '/items/FU-RED/placements', { placements: list4 }, { key: `fu-${STAMP}-add1` });
    check(`added 4 (${L(a1.data)})`, a1.status === 201 && a1.data?.added === 4 && L(a1.data) === 'Blouse / Body + Lehenga / Skirt / Border + Lehenga / Skirt / Waistband + Saree', a1);
    check('a placement keeps its photos', a1.data?.placements?.find((u: any) => u.garment === 'blouse')?.imageUrls?.[0] === 'https://img.test/blouse.jpg');
    const rep = await call('POST', '/items/FU-RED/placements', { placements: list4 }, { key: `fu-${STAMP}-add1` });
    check(`the same request again is a replay, the same answer (${rep.replay})`, rep.status === 201 && rep.replay === 'true' && rep.data?.added === 4);
    const a2 = await call('POST', '/items/FU-RED/placements', { placements: list4.slice(0, 2) });
    check(`adding what is there adds nothing (added ${a2.data?.added}, still 4)`, a2.status === 201 && a2.data?.added === 0 && a2.data?.placements?.length === 4, a2);
    const twice = await call('POST', '/items/FU-GRN/placements', { placements: [{ garment: 'gown' }, { garment: 'gown' }] });
    check(`the same placement twice in one list is kept once (added ${twice.data?.added})`, twice.status === 201 && twice.data?.added === 1, twice);
    await call('DELETE', '/items/FU-GRN/placements');
    check('the Green colour has its own (none)', (await call('GET', '/items/FU-GRN/placements')).data?.placements?.length === 0);

    console.log('C. REFUSALS, IN WORDS');
    const r = async (body: any, o: any = {}, code = 'FU-RED') => call('POST', `/items/${code}/placements`, body, o);
    const e1 = await r({ placements: [{ garment: 'sari' }] });
    check(`an unknown garment: 400 "${e1.message}"`, e1.status === 400 && /"sari" is not a garment/.test(e1.message ?? ''), e1);
    const e2 = await r({ placements: [{ garment: 'lehenga', slot: 'BORDER' }] });
    check(`a slot before the section: 400 "${e2.message}"`, e2.status === 400 && /Lehenga needs a section before a part/.test(e2.message ?? ''), e2);
    const e3 = await r({ placements: [{ garment: 'saree', slot: 'WAISTBAND' }] });
    check(`a slot the garment does not have: 400 "${e3.message}"`, e3.status === 400 && /"WAISTBAND" is not a part of Saree/.test(e3.message ?? ''), e3);
    const e4 = await r({ placements: [{ garment: 'lehenga', section: 'BLOUSE' }] });
    check(`a section the garment does not have: 400`, e4.status === 400 && /"BLOUSE" is not a section of Lehenga/.test(e4.message ?? ''), e4);
    const e5 = await r({ placements: [{ garment: 'saree', imageUrls: ['http://plain.test/a.jpg'] }] });
    check(`an http photo: 400`, e5.status === 400 && /not an https link/.test(e5.message ?? ''), e5);
    const e5b = await r({ placements: [{ garment: 'saree', imageUrls: Array.from({ length: 11 }, (_, i) => `https://img.test/${i}.jpg`) }] });
    check(`11 photos on one placement: 400 "${e5b.message}"`, e5b.status === 400 && /At most 10 photos/.test(e5b.message ?? ''), e5b);
    const e6 = await r({ placements: 'saree' });
    check(`not a list: 400 with an example`, e6.status === 400 && /Send placements as a list/.test(e6.message ?? ''), e6);
    const e6b = await r({ placements: [] });
    check(`an empty list to add: 400 "${e6b.message}"`, e6b.status === 400 && /at least one placement/.test(e6b.message ?? ''), e6b);
    const e6c = await r({ placements: ['saree'] });
    check(`a placement that is not an object: 400 "${e6c.message}"`, e6c.status === 400 && /Placement 1 is not an object/.test(e6c.message ?? ''), e6c);
    const e7 = await r({ placements: [{ garment: 'saree' }] }, { can: ['stock:write'] });
    check(`without products:write: 403`, e7.status === 403 && /products:write/.test(e7.message ?? ''), e7);
    check('reading needs no products:write', (await call('GET', '/items/FU-RED/placements', undefined, { can: [] })).status === 200);
    check('an unknown item: 404', (await call('GET', '/items/NOPE-1/placements')).status === 404);
    check('an unknown item, writing: 404', (await r({ placements: [{ garment: 'saree' }] }, {}, 'NOPE-1')).status === 404);
    // A ready-made garment made in Inventory (no kind, by the piece, on sale): found by its Inventory code.
    const p = await prisma.product.create({ data: { clientId, title: 'Ready kurti', productCode: `RK-${STAMP}`, slug: `rk-${STAMP}`, category: 'WOMEN', productType: 'READY_TO_WEAR', basePrice: 999, status: 'ACTIVE' } as any });
    const v = await prisma.productVariant.create({ data: { clientId, productId: p.id, sku: `RK-${STAMP}-M`, variantCode: `RKV-${STAMP}`, size: 'M' } as any });
    const e8 = await call('GET', `/items/RKV-${STAMP}/placements`);
    check(`a ready-made garment (by its Inventory code) reads as none, canPlace false`, e8.status === 200 && e8.data?.canPlace === false && e8.data?.placements?.length === 0, e8);
    const e8b = await r({ placements: [{ garment: 'saree' }] }, {}, `RKV-${STAMP}`);
    check(`adding to a ready-made garment: 400 "${e8b.message}"`, e8b.status === 400 && /ready-made garment/.test(e8b.message ?? ''), e8b);
    await prisma.productVariant.delete({ where: { id: v.id } }); await prisma.product.delete({ where: { id: p.id } });
    await prisma.clientSettings.update({ where: { clientId }, data: { fabricsOn: false } });
    const e9 = await call('GET', '/items/FU-RED/placements');
    check(`fabrics off: still readable (4), canPlace false`, e9.status === 200 && e9.data?.canPlace === false && e9.data?.placements?.length === 4, e9);
    const e9b = await r({ placements: [{ garment: 'gown' }] });
    check(`fabrics off: adding is 403 "${e9b.message}"`, e9b.status === 403 && /does not sell fabrics/.test(e9b.message ?? ''), e9b);
    const e9c = await call('PUT', '/items/FU-RED/placements', { placements: [] });
    check(`fabrics off: replacing is 403 too (nothing removed)`, e9c.status === 403 && (await prisma.fabricUse.count({ where: { clientId } })) === 4, e9c);
    await prisma.clientSettings.update({ where: { clientId }, data: { fabricsOn: true } });

    console.log('D. CHANGE, REMOVE, REPLACE');
    const now = (await call('GET', '/items/FU-RED/placements')).data;
    const border = now.placements.find((u: any) => u.slot === 'BORDER');
    const ch = await call('PATCH', `/items/FU-RED/placements/${border.id}`, { slot: 'FLAIR', imageUrls: ['https://img.test/flair.jpg'] });
    check(`change one: Border -> Flair, with a photo (${L(ch.data)})`, ch.status === 200 && ch.data.placements.some((u: any) => u.id === border.id && u.slot === 'FLAIR' && u.imageUrls[0] === 'https://img.test/flair.jpg'), ch);
    const snake = await call('PATCH', `/items/FU-RED/placements/${border.id}`, { image_urls: ['https://img.test/flair-2.jpg'] });
    check(`change photos with CRM-B's image_urls`, snake.status === 200 && snake.data.placements.find((u: any) => u.id === border.id)?.imageUrls?.join() === 'https://img.test/flair-2.jpg', snake);
    const clash = await call('PATCH', `/items/FU-RED/placements/${border.id}`, { slot: 'WAISTBAND' });
    check(`change into one it already has: 409 "${clash.message}"`, clash.status === 409 && /already has Lehenga \/ Skirt \/ Waistband/.test(clash.message ?? ''), clash);
    const badCh = await call('PATCH', `/items/FU-RED/placements/${border.id}`, { section: '' });
    check(`change into a slot with no section: 400`, badCh.status === 400, badCh);
    check('change a placement of another item: 404', (await call('PATCH', `/items/FU-GRN/placements/${border.id}`, { slot: 'BORDER' })).status === 404);
    const rm = await call('DELETE', `/items/FU-RED/placements/${border.id}`);
    check(`remove one (3 left)`, rm.status === 200 && rm.data.placements.length === 3 && !rm.data.placements.some((u: any) => u.id === border.id), rm);
    check('remove it again: 404', (await call('DELETE', `/items/FU-RED/placements/${border.id}`)).status === 404);
    const rp = await call('PUT', '/items/FU-RED/placements', { placements: [{ garment: 'dupatta', slot: 'BORDER' }, { garment: 'saree' }] });
    check(`replace all: exactly Dupatta / Border + Saree (${L(rp.data)})`, rp.status === 200 && L(rp.data) === 'Dupatta / Border + Saree', rp);
    const all = await call('DELETE', '/items/FU-RED/placements');
    check(`remove all (${all.data?.removed} removed, 0 left)`, all.status === 200 && all.data.removed === 2 && all.data.placements.length === 0, all);
    check('replace with an empty list is allowed (nothing left)', (await call('PUT', '/items/FU-RED/placements', { placements: [] })).status === 200);

    console.log("E. CRM-B'S WAY");
    // CRM-B's ItemFormModal sends the whole list with image_urls (snake_case), PUT.
    const put = await call('PUT', '/items/FU-RED/placements', { placements: [
      { garment: 'lehenga', section: 'SKIRT', slot: 'BORDER', image_urls: ['https://img.test/border.jpg'] },
      { garment: 'blouse', slot: 'LINING' }, { garment: 'saree', image_urls: [] }
    ] });
    check(`a PUT the way CRM-B sends it (image_urls) (${L(put.data)})`, put.status === 200 && L(put.data) === 'Blouse / Lining + Lehenga / Skirt / Border + Saree' && put.data.placements.find((u: any) => u.slot === 'BORDER')?.imageUrls?.[0] === 'https://img.test/border.jpg', put);
    // CRM-B reads a list back and sends it again as it is (id, path, updatedAt and all): nothing changes.
    const before = (await call('GET', '/items/FU-RED/placements')).data.placements;
    const round = await call('PUT', '/items/FU-RED/placements', { placements: before });
    check('the read-back list PUT as it is changes nothing (same ids, same photos)', round.status === 200 && JSON.stringify(round.data.placements.map((u: any) => [u.id, u.path, u.imageUrls])) === JSON.stringify(before.map((u: any) => [u.id, u.path, u.imageUrls])), { before, after: round.data });
    const noPhotos = await call('PUT', '/items/FU-RED/placements', { placements: before.map((u: any) => ({ garment: u.garment, section: u.section, slot: u.slot })) });
    check('a PUT without photos keeps the photos it has', noPhotos.data?.placements?.find((u: any) => u.slot === 'BORDER')?.imageUrls?.[0] === 'https://img.test/border.jpg', noPhotos);
    const cleared = await call('PUT', '/items/FU-RED/placements', { placements: [{ garment: 'lehenga', section: 'SKIRT', slot: 'BORDER', imageUrls: [] }, { garment: 'blouse', slot: 'LINING' }, { garment: 'saree' }] });
    check('imageUrls: [] clears them', cleared.data?.placements?.find((u: any) => u.slot === 'BORDER')?.imageUrls?.length === 0, cleared);
    // CRM-B's fabric picker reads GET /items and wants each fabric's placements on its row.
    const listed = await call('GET', `/items?search=Banarasi&limit=100`);
    const redRow = listed.data?.items?.find((i: any) => i.itemCode === 'FU-RED'), grnRow = listed.data?.items?.find((i: any) => i.itemCode === 'FU-GRN');
    check(`every item row carries its placements (Red ${redRow?.placements?.length}, Green ${grnRow?.placements?.length})`, listed.status === 200 && redRow?.placements?.length === 3 && Array.isArray(grnRow?.placements) && grnRow.placements.length === 0 && redRow.placements[0].path, { redRow, grnRow });
    const one = await call('GET', '/items/FU-RED');
    check('one item read carries them too', one.status === 200 && one.data?.placements?.length === 3, one.data?.placements);
    const filed = await call('GET', '/items?hasPlacements=1&limit=100');
    check(`?hasPlacements=1 gives only the filed fabrics (${filed.data?.items?.map((i: any) => i.itemCode)})`, filed.status === 200 && filed.data.total === 1 && filed.data.items[0].itemCode === 'FU-RED', filed.data);
    const notFiled = await call('GET', '/items?hasPlacements=0&limit=100');
    check('?hasPlacements=0 is no filter (both)', notFiled.data?.total === 2, notFiled.data?.total);
    // 100 placements on one item (CRM-B's MAX_ROWS); 101 is refused.
    const every: any[] = [];
    for (const g of opt.data.garments) {
      every.push({ garment: g.key });
      for (const s of g.sections) {
        if (s.key) every.push({ garment: g.key, section: s.key });
        for (const sl of s.slots) every.push({ garment: g.key, section: s.key, slot: sl.key });
      }
    }
    check(`the shared list has more than 100 placements (${every.length})`, every.length > 101);
    const hundred = await call('PUT', '/items/FU-GRN/placements', { placements: every.slice(0, 100) });
    check(`100 placements on one item: allowed (${hundred.data?.placements?.length})`, hundred.status === 200 && hundred.data.placements.length === 100, hundred.message);
    const more = await call('POST', '/items/FU-GRN/placements', { placements: [every[100]] });
    check(`one more on top of 100: 400 "${more.message}"`, more.status === 400 && /At most 100 placements/.test(more.message ?? ''), more);
    const over = await call('PUT', '/items/FU-GRN/placements', { placements: every.slice(0, 101) });
    check(`101 in one list: 400`, over.status === 400 && /At most 100 placements/.test(over.message ?? ''), over);
    await call('PUT', '/items/FU-GRN/placements', { placements: [] });
    // Two screens adding the same placement at the same moment (different requests): one row, no 500.
    const at = await Promise.all([1, 2, 3, 4, 5].map(i => call('POST', '/items/FU-GRN/placements', { placements: [{ garment: 'anarkali' }] }, { key: `fu-${STAMP}-race${i}` })));
    const rows = await prisma.fabricUse.count({ where: { clientId, garment: 'anarkali' } });
    check(`5 adds of the same placement at once: one row, no server error (${at.map(a => a.status).join(',')})`, rows === 1 && at.every(a => a.status < 500), at.map(a => [a.status, a.message]));
    const pAt = await Promise.all([1, 2, 3].map(i => call('PUT', '/items/FU-GRN/placements', { placements: [{ garment: 'gown' }, { garment: 'suit' }] }, { key: `fu-${STAMP}-prace${i}` })));
    const gRows = await prisma.fabricUse.findMany({ where: { clientId, variant: { boutiqueRef: 'FU-GRN' } }, select: { garment: true } });
    check(`3 PUTs of the same list at once: exactly that list (${gRows.map(g => g.garment).sort()}; ${pAt.map(a => a.status)})`, gRows.map(g => g.garment).sort().join() === 'gown,suit' && pAt.every(a => a.status < 500), pAt.map(a => [a.status, a.message]));
    await call('PUT', '/items/FU-GRN/placements', { placements: [] });

    console.log('F. POINT 4: THE PLACEMENTS STAY WITH THE ITEM');
    await call('PUT', '/items/FU-RED/placements', { placements: [{ garment: 'lehenga', section: 'SKIRT', slot: 'BORDER' }] });
    await call('POST', '/items/FU-GRN/placements', { placements: [{ garment: 'kurti', slot: 'MAIN_FABRIC' }] });
    await prisma.productVariant.updateMany({ where: { clientId, boutiqueRef: 'FU-RED' }, data: { boutiqueRef: 'FU-RED-NEW' } });
    const moved = await call('GET', '/items/FU-RED-NEW/placements');
    check(`a new item code keeps its placements (${L(moved.data)})`, moved.status === 200 && L(moved.data) === 'Lehenga / Skirt / Border', moved);
    check('the old code is gone (404)', (await call('GET', '/items/FU-RED/placements')).status === 404);
    const arch = await call('POST', '/items/FU-GRN/archive', {});
    const gv = await prisma.productVariant.findFirst({ where: { clientId, boutiqueRef: 'FU-GRN' }, select: { productId: true, product: { select: { status: true, importKey: true } } } });
    const after = await call('GET', '/items/FU-GRN/placements');
    check(`an archived colour keeps its placements (${arch.status}, now ${gv?.product?.status}: ${L(after.data)})`, [200, 201].includes(arch.status) && after.status === 200 && L(after.data) === 'Kurti / Body', { arch, after });
    // Deleting an item WITH a past (stock moved): it is kept off sale for the records, and its placements stay with it.
    const vid = (await prisma.productVariant.findFirst({ where: { clientId, boutiqueRef: 'FU-RED-NEW' }, select: { id: true } }))!.id;
    await call('POST', '/movements', { itemCode: 'FU-RED-NEW', kind: 'PURCHASE', quantity: 5, unitCost: 350 });
    const del = await call('DELETE', '/items/FU-RED-NEW?force=true');
    const kept = await prisma.fabricUse.findMany({ where: { variantId: vid }, select: { garment: true, slot: true } });
    check(`deleting an item with a past keeps it for the records, its placements stay WITH IT (${del.status}, historyKept ${del.data?.historyKept}, ${kept.length})`,
      [200, 201].includes(del.status) && del.data?.historyKept === true && kept.length === 1 && kept[0].slot === 'BORDER', { del, kept });
    const gone = await call('GET', '/items/FU-RED-NEW/placements');
    check(`the deleted item's placements can no longer be read or changed by its code (${gone.status})`, gone.status === 404 && (await call('POST', '/items/FU-RED-NEW/placements', { placements: [{ garment: 'saree' }] })).status === 404, gone);
    check('nor are they in ?hasPlacements=1', !((await call('GET', '/items?hasPlacements=1&limit=100')).data?.items ?? []).some((i: any) => i.itemCode === 'FU-RED-NEW'));
    // The same code made again is a NEW item: it starts with no placements (nothing leaks from the old one).
    const again = await call('PUT', '/items/FU-RED-NEW', { ...silk, color: 'Red' });
    const fresh = await call('GET', '/items/FU-RED-NEW/placements');
    check(`the code made again is a new item with none (${again.status}, ${fresh.data?.placements?.length})`, [200, 201].includes(again.status) && fresh.status === 200 && fresh.data.placements.length === 0, { again: again.message, fresh });
    const add = await call('POST', '/items/FU-RED-NEW/placements', { placements: [{ garment: 'saree' }] });
    check('adding to the new one goes to the new one, the old one keeps its own', add.status === 201 && (await prisma.fabricUse.count({ where: { variantId: vid } })) === 1 && L(add.data) === 'Saree', add);
    // Deleting a brand-new item (no past): it is erased, and its placements with it.
    await call('PUT', '/items/FU-NEW', { ...silk, color: 'Blue', colorHex: '#0000c0', designGroup: `FU2-${STAMP}`, sellInShop: false });
    await call('POST', '/items/FU-NEW/placements', { placements: [{ garment: 'gown' }] });
    const nid = (await prisma.productVariant.findFirst({ where: { clientId, boutiqueRef: 'FU-NEW' }, select: { id: true } }))!.id;
    const del2 = await call('DELETE', '/items/FU-NEW');
    const left = await prisma.fabricUse.count({ where: { variantId: nid } });
    check(`deleting a brand-new item erases it, and its placements with it (${del2.status}, historyKept ${del2.data?.historyKept}, ${left} left)`, [200, 201].includes(del2.status) && del2.data?.historyKept === false && left === 0, del2);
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

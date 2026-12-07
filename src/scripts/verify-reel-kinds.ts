/**
 * Reel links by KIND (7 Dec 2026): the shop's own Settings -> Catalogue lists (Occasion, Craft / work, Saree type...)
 * in the reel editor, against the REAL local server and database, on a throwaway shop of its own.
 *   1. the lists: live from Settings (a new entry shows at once, a switched-off one is gone), with counts of the pieces a
 *      shopper could see -- a draft, a piece not sold online and a material never count
 *   2. the picker narrowed by a kind (A): label or value, any case; with a search beside it; an unknown kind finds nothing
 *   3. "everything of one kind" links (B): made from a Settings entry only; the shopper's page keeps itself up to date
 *      (a new piece joins, an unpublished one drops) without the link being edited
 *   4. the list, the bio page, adding pieces one by one is refused, and switching between the two kinds of link
 *   5. another shop's entry cannot be used; who may make links
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-reel-kinds.ts
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
const PORT = new URL(BASE).port;
const SHOP_HOST = `shop.localhost:${PORT}`;

let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 400)}`}`);
};
const plain = (s: unknown) => typeof s === 'string' && s.length > 10 && !/prisma|undefined|null|\bat \w+\.|Error:/i.test(s);

(async () => {
  const S = Date.now().toString(36);
  const shopA = await makeThrowawayShop(`Kinds${S}`.slice(0, 20));
  const shopB = await makeThrowawayShop(`KindsB${S}`.slice(0, 20));
  const C = shopA.clientId;
  const SLUG = `kinds-${S}`;
  const api = async (method: string, path: string, body?: unknown, token: string | null = shopA.tokens.SUPER_ADMIN) => {
    const r = await axios.request({ method, url: `${BASE}${path}`, data: body, validateStatus: () => true, timeout: 90_000,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Origin: 'http://localhost:5183' } });
    return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined };
  };
  const shopApi = async (path: string) => {
    const r = await axios.get(`http://127.0.0.1:${PORT}${path}`, { validateStatus: () => true, timeout: 60_000, headers: { Host: SHOP_HOST, 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/131 Mobile Instagram 350.0' } });
    return { status: r.status, data: r.data?.data };
  };
  let n = 0;
  try {
    // ---- The shop: its lists in Settings, an open online shop, and pieces of several kinds ----------------------------
    const entry = (type: string, value: string, label: string, clientId = C) =>
      prisma.clientCatalogItem.create({ data: { clientId, type, value, label, isSystem: false, isActive: true, sortOrder: ++n } });
    await entry('OCCASION', 'wedding', 'Wedding');
    await entry('OCCASION', 'festive', 'Festive');
    await entry('DESIGN_TYPE', 'kalamkari', 'Kalamkari');
    await entry('DESIGN_TYPE', 'ikat', 'Ikat');
    // A name only this test makes (the shop's starting template has its own Ikat).
    await entry('DESIGN_TYPE', `leheriya${S}`, `Leheriya ${S}`);
    await entry('WEAVE', 'kanchipuram', 'Kanchipuram');
    await entry('OCCASION', 'sangeet', 'Sangeet', shopB.clientId);   // another shop's own entry
    await prisma.onlineShop.create({ data: { clientId: C, slug: SLUG, isLive: true, locationIds: [shopA.locationId] } as any });
    const piece = async (title: string, extra: any = {}) => {
      const p = await prisma.product.create({ data: { clientId: C, productCode: `KD${S}-${++n}`, slug: `kd${S}-${n}`, title, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Saree', basePrice: 9000, status: 'ACTIVE' as any, publishedAt: new Date(), ...extra } });
      const v = await prisma.productVariant.create({ data: { productId: p.id, clientId: C, colorName: 'Red', size: 'Free Size', variantCode: `KDV${S}-${n}`, sku: `KDS${S}-${n}`, sellingPrice: 9000 } });
      await prisma.inventoryStock.create({ data: { clientId: C, variantId: v.id, locationId: shopA.locationId, quantity: 3, reservedQty: 0 } });
      return p;
    };
    const w1 = await piece('Kanchi Bridal Silk', { occasions: ['Wedding'], weave: 'Kanchipuram' });
    const w2 = await piece('Banarasi Wedding Saree', { occasions: ['wedding', 'Festive'] });          // stored all lower
    const w3 = await piece('Kalamkari Wedding Lehenga', { occasions: ['Wedding'], craft: 'kalamkari' });
    await piece('Draft Wedding Saree', { occasions: ['Wedding'], status: 'DRAFT' as any, publishedAt: null });
    await piece('Shop-only Wedding Saree', { occasions: ['Wedding'], sellOnline: false });
    await piece('Wedding Lining Material', { occasions: ['Wedding'], sellInShop: false });
    const plainPiece = await piece('Everyday Cotton Saree', {});

    console.log('\n1. THE LISTS, LIVE FROM SETTINGS');
    let r = await api('GET', '/reel-links/kinds');
    const group = (t: string) => (r.data ?? []).find((g: any) => g.type === t);
    const val = (t: string, v: string) => group(t)?.values?.find((x: any) => x.value === v);
    check('Occasion, Craft / work and Saree type come from the shop\'s own Settings lists', r.status === 200 && group('OCCASION')?.label === 'Occasion' && group('DESIGN_TYPE')?.label === 'Craft / work' && group('WEAVE')?.label === 'Saree type', r);
    check('  ...Wedding counts 3: only pieces a shopper could see (no draft, not "shop only", no material), any case', val('OCCASION', 'wedding')?.count === 3, val('OCCASION', 'wedding'));
    check('  ...Festive 1, Kalamkari 1 (stored lower-case), Kanchipuram 1', val('OCCASION', 'festive')?.count === 1 && val('DESIGN_TYPE', 'kalamkari')?.count === 1 && val('WEAVE', 'kanchipuram')?.count === 1, r.data);
    check('  ...an entry no piece has yet (Ikat) is still listed, with 0', val('DESIGN_TYPE', 'ikat')?.count === 0 && val('DESIGN_TYPE', `leheriya${S}`)?.count === 0);
    check('  ...another shop\'s entry (Sangeet) is not in this shop\'s list', !val('OCCASION', 'sangeet'));
    await entry('OCCASION', 'haldi', 'Haldi');
    await prisma.clientCatalogItem.updateMany({ where: { clientId: C, type: 'DESIGN_TYPE', value: `leheriya${S}` }, data: { isActive: false } });
    r = await api('GET', '/reel-links/kinds');
    check('an entry added in Settings shows at once; one switched off there is gone', !!val('OCCASION', 'haldi') && !val('DESIGN_TYPE', `leheriya${S}`), r.data);

    console.log('\n2. THE PICKER, NARROWED BY A KIND');
    const pieces = (q: string, kind?: { type: string; value: string }) =>
      api('GET', `/reel-links/pieces?q=${encodeURIComponent(q)}${kind ? `&kindType=${kind.type}&kindValue=${encodeURIComponent(kind.value)}` : ''}`);
    r = await pieces('', { type: 'OCCASION', value: 'Wedding' });
    const ids = (r.data ?? []).map((p: any) => p.productId).sort();
    check('Occasion: Wedding finds the 3 shoppable wedding pieces (the lower-case one too), nothing else', r.status === 200 && JSON.stringify(ids) === JSON.stringify([w1.id, w2.id, w3.id].sort()), r.data?.map((p: any) => p.title));
    r = await pieces('Banarasi', { type: 'OCCASION', value: 'wedding' });
    check('  ...with a search beside it: both apply (only the Banarasi wedding saree)', r.data?.length === 1 && r.data[0].productId === w2.id, r.data?.map((p: any) => p.title));
    r = await pieces('', { type: 'DESIGN_TYPE', value: 'KALAMKARI' });
    check('Craft / work: Kalamkari, asked in capitals, finds the lehenga', r.data?.length === 1 && r.data[0].productId === w3.id, r.data);
    r = await pieces('', { type: 'OCCASION', value: 'Sangeet' });
    check('a kind that is not on this shop\'s lists finds nothing (not everything)', r.status === 200 && r.data?.length === 0, r.data);
    r = await pieces('', { type: 'NOT_A_LIST', value: 'Wedding' });
    check('  ...nor does a list that does not exist', r.status === 200 && r.data?.length === 0, r.data);

    console.log('\n3. "EVERYTHING OF ONE KIND" LINKS');
    r = await api('POST', '/reel-links', { title: 'Wedding', kind: { type: 'OCCASION', value: 'wedding' } });
    const link = r.data;
    check('made from a Settings entry: no pieces needed; it says Occasion: Wedding and 3 pieces now', r.status === 201 && link?.kind?.label === 'Wedding' && link.kind.typeLabel === 'Occasion' && link.kindCount === 3 && link.pieces?.length === 3, r);
    let page = await shopApi(`/_api/shop/${SLUG}/looks/${link?.code}`);
    check('the shopper\'s page shows the 3 wedding pieces', page.status === 200 && page.data?.available === true && page.data.pieces?.length === 3, page);
    const w4 = await piece('New Pattu Wedding Saree', { occasions: ['Wedding'] });
    page = await shopApi(`/_api/shop/${SLUG}/looks/${link?.code}`);
    check('  ...a new wedding piece joins by itself, the link unchanged', page.data?.pieces?.length === 4 && page.data.pieces.some((p: any) => p.productCode === w4.productCode), page.data?.pieces?.map((p: any) => p.title));
    await prisma.product.update({ where: { id: w1.id }, data: { status: 'DRAFT' as any } });
    page = await shopApi(`/_api/shop/${SLUG}/looks/${link?.code}`);
    check('  ...an unpublished one drops off by itself', page.data?.pieces?.length === 3 && !page.data.pieces.some((p: any) => p.productCode === w1.productCode));
    await prisma.product.update({ where: { id: w1.id }, data: { status: 'ACTIVE' as any } });
    await prisma.inventoryStock.updateMany({ where: { variant: { productId: w2.id } }, data: { quantity: 0 } });
    page = await shopApi(`/_api/shop/${SLUG}/looks/${link?.code}`);
    check('  ...a sold-out one stays but moves to the end', page.data?.pieces?.length === 4 && page.data.pieces[page.data.pieces.length - 1].productCode === w2.productCode, page.data?.pieces?.map((p: any) => p.title));
    r = await api('POST', '/reel-links', { title: 'Nope', kind: { type: 'OCCASION', value: 'Sangeet' } });
    check('a kind from another shop\'s lists: refused, in words', r.status === 400 && plain(r.message), r);
    r = await api('POST', '/reel-links', { title: 'Nope', kind: { type: 'DESIGN_TYPE', value: `Leheriya ${S}` } });
    check('an entry switched off in Settings: refused, in words', r.status === 400 && plain(r.message), r);

    console.log('\n4. THE LIST, THE BIO PAGE, AND SWITCHING');
    r = await api('GET', '/reel-links');
    const row = (r.data ?? []).find((x: any) => x.id === link?.id);
    check('the list says it is all of Wedding, with the pieces it has now', row?.kind?.label === 'Wedding' && row.pieces === 4 && row.soldOut === 1, row);
    const bio = await shopApi(`/_api/shop/${SLUG}/reels`);
    const inBio = (bio.data?.reels ?? bio.data ?? []).find?.((x: any) => x.code === link?.code);
    check('the shop\'s reels page shows it, with its pieces', bio.status === 200 && !!inBio && (inBio.pieces?.length ?? inBio.count) > 0, bio.data);
    r = await api('POST', '/reel-links/add', { reelLinkId: link?.id, productIds: [plainPiece.id] });
    check('adding a piece to it one by one is refused, in words (it takes everything of its kind)', r.status === 400 && plain(r.message), r);
    r = await api('PUT', `/reel-links/${link?.id}`, { kind: null, pieces: [{ productId: plainPiece.id }] });
    check('switched to hand-picked: its own piece only, no kind', r.status === 200 && r.data?.kind === null && r.data.pieces?.length === 1 && r.data.pieces[0].productId === plainPiece.id, r);
    r = await api('PUT', `/reel-links/${link?.id}`, { kind: { type: 'DESIGN_TYPE', value: 'Kalamkari' } });
    check('switched to a kind again: the hand-picked pieces are cleared, Kalamkari shown', r.status === 200 && r.data?.kind?.label === 'Kalamkari' && r.data.kindCount === 1 && (await prisma.reelLinkItem.count({ where: { reelLinkId: link.id } })) === 0, r);
    page = await shopApi(`/_api/shop/${SLUG}/looks/${link?.code}`);
    check('  ...and the same link\'s page now shows the Kalamkari lehenga', page.data?.pieces?.length === 1 && page.data.pieces[0].productCode === w3.productCode, page.data?.pieces);
    r = await api('PUT', `/reel-links/${link?.id}`, { kind: null });
    check('back to hand-picked with no pieces: refused, in words', r.status === 400 && plain(r.message), r);
    // A kind with nothing in it just now: the page says the look is not available (new arrivals instead), never empty.
    await prisma.product.update({ where: { id: w3.id }, data: { status: 'DRAFT' as any } });
    page = await shopApi(`/_api/shop/${SLUG}/looks/${link?.code}`);
    check('nothing of its kind just now: the page offers new arrivals, never an empty page', page.status === 200 && page.data?.available === false, page.data);

    console.log('\n5. WHO');
    r = await api('GET', '/reel-links/kinds', undefined, shopB.tokens.SUPER_ADMIN);
    check('another shop sees only its own lists', r.status === 200 && !(r.data ?? []).some((g: any) => g.values?.some((v: any) => v.value === 'wedding')), r.data);
    r = await api('GET', `/reel-links/${link?.id}`, undefined, shopB.tokens.SUPER_ADMIN);
    check('another shop cannot open this link', r.status === 404, r);
  } catch (e: any) {
    bad++; console.log(`  FAIL stopped: ${String(e?.stack ?? e).slice(0, 600)}`);
  } finally {
    await shopA.remove().catch(() => removeShop(C));
    await shopB.remove().catch(() => removeShop(shopB.clientId));
    const left = await prisma.reelLink.count({ where: { clientId: { in: [C, shopB.clientId] } } }) + await prisma.product.count({ where: { clientId: { in: [C, shopB.clientId] } } });
    check('both throwaway shops are removed afterwards', left === 0, left);
    await prisma.$disconnect();
    console.log(`\n${good} passed, ${bad} failed`);
    process.exit(bad ? 1 : 0);
  }
})();

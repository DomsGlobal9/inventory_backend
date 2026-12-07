/**
 * Reel links by kind, the worst cases (7 Dec 2026), against the REAL local server and database, on throwaway shops.
 *   1. odd names in Settings: %, _, an apostrophe, brackets and &, a backslash -- each found as itself, never "everything"
 *   2. Settings changing after a link was made: renamed, switched off -- the link keeps working; re-choosing it is refused
 *   3. the enum lists (Category, Product type)
 *   4. more than 60 of a kind; a shop with no online shop address; junk sent as the kind
 *   5. switched off, on again, deleted; the short link and /_look on the way; the bio page hides an empty kind
 *   6. a kind with a search and "In stock"; kind and pieces sent together; pieces sent to a kind link alone (refused);
 *      "Add to reel link" from Products still makes a hand-picked one; two people switching at the same moment
 *   7. who: a salesperson; CRM-B's own reel-link calls on a kind link
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-reel-kinds-worst.ts
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
const PORT = new URL(BASE).port;

let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 400)}`}`);
};
const plain = (s: unknown) => typeof s === 'string' && s.length > 10 && !/prisma|undefined|\bnull\b|\bat \w+\.|Error:/i.test(s);

(async () => {
  const S = Date.now().toString(36);
  const A = await makeThrowawayShop(`KW${S}`.slice(0, 20));
  const B = await makeThrowawayShop(`KWB${S}`.slice(0, 20));   // no online shop address
  const C = A.clientId;
  const SLUG = `kw-${S}`;
  const api = async (method: string, path: string, body?: unknown, token: string | null = A.tokens.SUPER_ADMIN) => {
    const r = await axios.request({ method, url: `${BASE}${path}`, data: body, validateStatus: () => true, timeout: 120_000,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Origin: 'http://localhost:5183' } });
    return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined };
  };
  const shopGet = async (path: string, follow = false) => {
    const r = await axios.get(`http://127.0.0.1:${PORT}${path}`, { validateStatus: () => true, maxRedirects: follow ? 5 : 0, timeout: 60_000, headers: { Host: `shop.localhost:${PORT}`, 'User-Agent': 'Mozilla/5.0 (iPhone) Instagram 350.0' } });
    return { status: r.status, data: r.data?.data, location: r.headers.location as string | undefined };
  };
  const look = async (code: string) => (await shopGet(`/_api/shop/${SLUG}/looks/${code}`)).data;
  let n = 0;
  const entry = (type: string, value: string, label: string) =>
    prisma.clientCatalogItem.create({ data: { clientId: C, type, value, label, isSystem: false, isActive: true, sortOrder: ++n } });
  const piece = async (title: string, extra: any = {}, stock = 3) => {
    const p = await prisma.product.create({ data: { clientId: C, productCode: `KW${S}-${++n}`, slug: `kw${S}-${n}`, title, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Saree', basePrice: 5000, status: 'ACTIVE' as any, publishedAt: new Date(), ...extra } });
    const v = await prisma.productVariant.create({ data: { productId: p.id, clientId: C, colorName: 'Blue', size: 'Free Size', variantCode: `KWV${S}-${n}`, sku: `KWS${S}-${n}`, sellingPrice: 5000 } });
    await prisma.inventoryStock.create({ data: { clientId: C, variantId: v.id, locationId: A.locationId, quantity: stock, reservedQty: 0 } });
    return p;
  };
  const kindsOf = async () => (await api('GET', '/reel-links/kinds')).data ?? [];
  const count = (kinds: any[], type: string, value: string) => kinds.find((g: any) => g.type === type)?.values?.find((v: any) => v.value === value)?.count;
  const pieces = async (kind: any, q = '', filter = '') =>
    (await api('GET', `/reel-links/pieces?q=${encodeURIComponent(q)}${filter ? `&filter=${filter}` : ''}&kindType=${kind.type}&kindValue=${encodeURIComponent(kind.value)}`)).data ?? [];

  try {
    await prisma.onlineShop.create({ data: { clientId: C, slug: SLUG, isLive: true, locationIds: [A.locationId] } as any });

    console.log('\n1. ODD NAMES IN SETTINGS');
    const odd = [
      ['pct', '100% Silk'], ['und', 'Kids_wear'], ['apo', "Women's Special"], ['brk', 'Salwar (Top & Bottom)'], ['bsl', 'Edge \\ Line']
    ] as const;
    for (const [v, label] of odd) await entry('OCCASION', `${v}${S}`, label);
    await entry('OCCASION', `plain${S}`, 'Plain');
    for (const [, label] of odd) await piece(`Piece for ${label}`, { occasions: [label] });
    await piece('Plain piece', { occasions: ['Plain'] });
    await piece('Kids wear lookalike', { occasions: ['KidsXwear'] });     // would match "Kids_wear" if _ were a wildcard
    const k1 = await kindsOf();
    check('each odd name counts exactly its own one piece', odd.every(([v]) => count(k1, 'OCCASION', `${v}${S}`) === 1), odd.map(([v]) => count(k1, 'OCCASION', `${v}${S}`)));
    let allOk = true; const got: any = {};
    for (const [v, label] of odd) {
      const found = await pieces({ type: 'OCCASION', value: label });
      got[label] = found.map((p: any) => p.title);
      if (!(found.length === 1 && found[0].title === `Piece for ${label}`)) allOk = false;
    }
    check('...and the picker finds each as itself ("%" is not everything, "_" is not any letter)', allOk, got);
    const pctLink = await api('POST', '/reel-links', { title: '100% silk', kind: { type: 'OCCASION', value: '100% Silk' } });
    check('a kind link on "100% Silk" holds its one piece, not the whole shop', pctLink.status === 201 && pctLink.data?.kindCount === 1, pctLink);

    console.log('\n2. SETTINGS CHANGING AFTER A LINK WAS MADE');
    await entry('OCCASION', `wed${S}`, 'Wedding');
    await piece('Wedding A', { occasions: ['Wedding'] });
    await piece('Wedding B', { occasions: ['Wedding'] }, 0);          // sold out
    const wed = await api('POST', '/reel-links', { title: 'Weddings', kind: { type: 'OCCASION', value: `wed${S}` } });
    await prisma.clientCatalogItem.updateMany({ where: { clientId: C, value: `wed${S}` }, data: { label: 'Weddings & Receptions' } });
    let page = await look(wed.data?.code);
    check('the Settings entry renamed afterwards: the link still shows its pieces (products still say "Wedding")', page?.available === true && page.pieces?.length === 2, page);
    await prisma.clientCatalogItem.updateMany({ where: { clientId: C, value: `wed${S}` }, data: { isActive: false } });
    page = await look(wed.data?.code);
    check('the entry switched off afterwards: the link keeps working', page?.available === true && page.pieces?.length === 2, page);
    let r = await api('PUT', `/reel-links/${wed.data?.id}`, { title: 'Wedding looks' });
    check('...its title can still be changed (the kind is not checked again)', r.status === 200 && r.data?.title === 'Wedding looks' && r.data.kind?.value === `wed${S}`, r);
    r = await api('PUT', `/reel-links/${wed.data?.id}`, { kind: { type: 'OCCASION', value: `wed${S}` } });
    check('...but choosing that switched-off entry again is refused, in words', r.status === 400 && plain(r.message), r);
    await prisma.clientCatalogItem.updateMany({ where: { clientId: C, value: `wed${S}` }, data: { isActive: true, label: 'Wedding' } });

    console.log('\n3. THE ENUM LISTS');
    const cats = (await kindsOf()).find((g: any) => g.type === 'CATEGORY');
    const women = cats?.values?.find((v: any) => /women/i.test(v.label) || /women/i.test(v.value));
    const eligible = await prisma.product.count({ where: { clientId: C, category: 'WOMEN' as any, status: 'ACTIVE' as any, trashedAt: null, sellInShop: true, sellOnline: true } });
    check('Category: Women counts every shoppable women\'s piece', !!women && women.count === eligible, { women, eligible });
    r = await api('POST', '/reel-links', { title: 'All women', kind: { type: 'CATEGORY', value: women?.value } });
    check('...a kind link on it works (capped at 60)', r.status === 201 && r.data?.kindCount === eligible && r.data.pieces?.length === Math.min(12, eligible), { status: r.status, kindCount: r.data?.kindCount });
    const types = (await kindsOf()).find((g: any) => g.type === 'PRODUCT_TYPE');
    const rtw = types?.values?.find((v: any) => v.count > 0);
    r = await api('POST', '/reel-links', { title: 'Ready to wear', kind: { type: 'PRODUCT_TYPE', value: rtw?.value } });
    check('Product type works the same way', r.status === 201 && r.data?.kindCount === rtw?.count, { rtw, kindCount: r.data?.kindCount });

    console.log('\n4. LIMITS AND JUNK');
    await entry('OCCASION', `bulk${S}`, 'Bulk');
    for (let i = 0; i < 65; i++) await piece(`Bulk ${i}`, { occasions: ['Bulk'] });
    const bulk = await api('POST', '/reel-links', { title: 'Bulk', kind: { type: 'OCCASION', value: 'Bulk' } });
    page = await look(bulk.data?.code);
    check('65 pieces of a kind: the link says 65, the page shows the newest 60', bulk.data?.kindCount === 65 && page?.pieces?.length === 60, { count: bulk.data?.kindCount, page: page?.pieces?.length });
    const list = (await api('GET', '/reel-links')).data ?? [];
    check('...and the list card says 65 pieces', list.find((x: any) => x.id === bulk.data?.id)?.pieces === 65);
    await prisma.clientCatalogItem.create({ data: { clientId: B.clientId, type: 'OCCASION', value: `bw${S}`, label: 'B Wedding', isSystem: false, isActive: true } });
    r = await api('POST', '/reel-links', { title: 'x', kind: { type: 'OCCASION', value: 'B Wedding' } }, B.tokens.SUPER_ADMIN);
    check('a shop with no online shop address yet: refused, in words', r.status === 409 && plain(r.message), r);
    const junk: [string, unknown][] = [
      ['a plain word', 'Wedding'], ['no value', { type: 'OCCASION' }], ['no type', { value: 'Wedding' }], ['a list', ['OCCASION', 'Wedding']],
      ['a value of 500 letters', { type: 'OCCASION', value: 'x'.repeat(500) }], ['an unknown list', { type: 'COLOR', value: 'Red' }], ['a number', 42]
    ];
    for (const [what, kind] of junk) {
      r = await api('POST', '/reel-links', { title: 'junk', kind });
      check(`junk kind (${what}): refused in words, nothing made`, r.status === 400 && plain(r.message), r);
    }
    r = await api('POST', '/reel-links', { title: 'lower', kind: { type: 'occasion', value: 'WEDDING' } });
    check('the list and value in any case are understood', r.status === 201 && r.data?.kind?.type === 'OCCASION' && r.data.kind.label === 'Wedding', r);

    console.log('\n5. OFF, ON, DELETED, THE SHORT LINK, THE BIO PAGE');
    r = await api('POST', `/reel-links/${wed.data?.id}/off`);
    page = await look(wed.data?.code);
    check('switched off: the page says it is no longer available (with new arrivals)', r.status === 200 && page?.available === false, { r, page });
    r = await api('POST', `/reel-links/${wed.data?.id}/on`);
    page = await look(wed.data?.code);
    check('...on again: its pieces are back', r.status === 200 && page?.available === true && page.pieces?.length === 2);
    const tap = await shopGet(`/_look/${wed.data?.code}`);
    check('the short link\'s stop (/_look/<code>) sends the shopper to the shop\'s page', tap.status === 302 && (tap.location ?? '').includes(`/${SLUG}/look/${wed.data?.code}`), tap);
    await entry('OCCASION', `empty${S}`, 'Haldi');
    const empty = await api('POST', '/reel-links', { title: 'Haldi', kind: { type: 'OCCASION', value: 'Haldi' } });
    const bio = await shopGet(`/_api/shop/${SLUG}/reels`);
    const bioCodes = (bio.data?.reels ?? bio.data ?? []).map?.((x: any) => x.code) ?? [];
    check('the bio page hides a kind with nothing in it, and shows one with pieces', empty.status === 201 && !bioCodes.includes(empty.data?.code) && bioCodes.includes(wed.data?.code), { bioCodes, empty: empty.data?.code });
    r = await api('DELETE', `/reel-links/${empty.data?.id}`);
    page = await look(empty.data?.code);
    check('deleted: the page says no longer available, and it is gone from the list', r.status === 200 && page?.available === false && !((await api('GET', '/reel-links')).data ?? []).some((x: any) => x.id === empty.data?.id));

    console.log('\n6. MIXING');
    let found = await pieces({ type: 'OCCASION', value: 'Wedding' }, '', 'instock');
    check('a kind with "In stock": the sold-out wedding piece is left out', found.length === 1 && found[0].title === 'Wedding A', found.map((p: any) => p.title));
    found = await pieces({ type: 'OCCASION', value: 'Wedding' }, 'Wedding B');
    check('a kind with a search: only what matches both', found.length === 1 && found[0].title === 'Wedding B', found.map((p: any) => p.title));
    const someId = (await prisma.product.findFirst({ where: { clientId: C, title: 'Plain piece' } }))!.id;
    r = await api('PUT', `/reel-links/${wed.data?.id}`, { pieces: [{ productId: someId }] });
    check('pieces sent to a kind link without kind: null: refused in words (never quietly dropped)', r.status === 400 && /shows everything that is Wedding/.test(r.message ?? '') && (await prisma.reelLink.findUnique({ where: { id: wed.data.id } }))?.kindType === 'OCCASION', r);
    r = await api('PUT', `/reel-links/${wed.data?.id}`, { kind: { type: 'OCCASION', value: 'Plain' }, pieces: [{ productId: someId }] });
    check('kind and pieces sent together: the kind wins and the link has no pieces of its own', r.status === 200 && r.data?.kind?.label === 'Plain' && (await prisma.reelLinkItem.count({ where: { reelLinkId: wed.data.id } })) === 0, r);
    r = await api('POST', '/reel-links/add', { productIds: [someId] });
    check('"Add to reel link" from Products, as a new one: hand-picked, as before', (r.status === 200 || r.status === 201) && r.data?.kind === null && r.data.pieces?.length === 1, r);
    const [x1, x2] = await Promise.all([
      api('PUT', `/reel-links/${wed.data?.id}`, { kind: null, pieces: [{ productId: someId }] }),
      api('PUT', `/reel-links/${wed.data?.id}`, { kind: { type: 'OCCASION', value: 'Wedding' } })
    ]);
    const after = await prisma.reelLink.findUnique({ where: { id: wed.data.id }, select: { kindType: true, _count: { select: { items: true } } } });
    check('two people switching at the same moment: one whole state, never a kind WITH hand-picked pieces',
      x1.status === 200 && x2.status === 200 && ((after?.kindType && after._count.items === 0) || (!after?.kindType && after!._count.items === 1)), { after, s: [x1.status, x2.status] });

    console.log('\n7. WHO');
    r = await api('GET', '/reel-links/kinds', undefined, A.tokens.SALES);
    const r2 = await api('POST', '/reel-links', { title: 'x', kind: { type: 'OCCASION', value: 'Wedding' } }, A.tokens.SALES);
    check('a salesperson (no reel link permission): cannot read the kinds or make a kind link', r.status === 403 && r2.status === 403, [r.status, r2.status]);
    const reels = await import('../services/boutique/reels');
    const actor: any = { clientId: C, can: ['reels:write'], name: 'CRM-B test' };
    const one: any = await reels.getOne(actor, bulk.data.id);
    check('CRM-B reading a kind link: its pieces, each with its item codes', one?.kind?.label === 'Bulk' && one.pieces?.length === 12 && one.pieces.every((p: any) => p.itemCodes?.length === 1), { kind: one?.kind, n: one?.pieces?.length });
    let crmb: any = null;
    try { await reels.change(actor, bulk.data.id, { pieces: [{ code: `KW${S}-1` }] }); } catch (e) { crmb = e; }
    check('CRM-B changing a kind link\'s pieces: refused in words, the link unchanged', !!crmb && plain(crmb?.message) && (await prisma.reelLink.findUnique({ where: { id: bulk.data.id } }))?.kindType === 'OCCASION', crmb?.message);
    const crmbList: any[] = await reels.list(actor);
    check('CRM-B\'s list shows the kind links with their counts', crmbList.find((x: any) => x.id === bulk.data.id)?.pieces === 65);
  } catch (e: any) {
    bad++; console.log(`  FAIL stopped: ${String(e?.stack ?? e).slice(0, 700)}`);
  } finally {
    await A.remove().catch(() => removeShop(C));
    await B.remove().catch(() => removeShop(B.clientId));
    const left = await prisma.reelLink.count({ where: { clientId: { in: [C, B.clientId] } } }) + await prisma.product.count({ where: { clientId: { in: [C, B.clientId] } } });
    check('both throwaway shops are removed afterwards', left === 0, left);
    await prisma.$disconnect();
    console.log(`\n${good} passed, ${bad} failed`);
    process.exit(bad ? 1 : 0);
  }
})();

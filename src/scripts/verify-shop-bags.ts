/**
 * The signed-in shopper's bag, kept by the shop too, and the two CRM feed rows for WhatsApp messages CRM sends
 * (4 Dec 2026): "bag" (for a bag reminder, only with the shopper's own tick) and "parcel" (out for delivery, missed...).
 *
 * Over HTTP through the REAL shop routes, with a stand-in only for the WhatsApp service (sign-in codes are captured,
 * nobody is messaged). Two throwaway shops, removed at the end.
 *   1. who: no sign-in refused in words; another number, another shop's secret, a shop without accounts
 *   2. keeping: lines kept as they are (no prices), junk dropped, 50 at most; the same bag again changes nothing
 *   3. the tick: off until ticked; ticked keeps when and the words seen; unticked clears them; never moves the bag's time
 *   4. CRM's feed: bag rows carry no lines; parcel rows carry no address; only shops CRM is on for; never to Logistics
 *   5. CRM's read: priced now, sold-out and last-one said, the bag's link; another shop's bag is not there
 *   6. an order: the bag becomes it (nothing to remind about); emptying the page after keeps that; filling again is new
 *   7. forgetting: the row goes, and CRM hears it
 *
 * LOCAL DATABASE ONLY.
 *   DATABASE_URL=postgresql://postgres:localpw@localhost:55433/inventory DIRECT_URL=<same> npx tsx src/scripts/verify-shop-bags.ts
 */
const LOCAL = 'localhost:55433';
if (!String(process.env.DATABASE_URL || '').includes(LOCAL) || !String(process.env.DIRECT_URL || '').includes(LOCAL)) {
  console.error(`Refusing to run: DATABASE_URL and DIRECT_URL must both point at the local copy (${LOCAL}).`);
  process.exit(2);
}
process.env.RATE_LIMIT_MAX = '5000';
process.env.SHOP_BASE_URL = 'https://shop.example.test';
import http from 'node:http';
import { AddressInfo } from 'node:net';

let passed = 0, failed = 0;
const failures: string[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) { passed++; console.log(`  [PASS] ${name}`); }
  else { failed++; failures.push(name); console.log(`  [FAIL] ${name}${detail === undefined ? '' : `  -> ${JSON.stringify(detail).slice(0, 500)}`}`); }
};
const plain = (s: unknown) => typeof s === 'string' && s.length > 10 && !/prisma|undefined|null|\bat \w+\.|Error:/i.test(s);

const STAMP = Date.now();
const A = `bags-a-${STAMP}`, B = `bags-b-${STAMP}`, C = `bags-c-${STAMP}`;
const P1 = '9000044441', P2 = '9000044442';
const plus = (p: string) => `+91${p}`;

const serve = (handler: (req: http.IncomingMessage, body: any) => [number, unknown]) =>
  new Promise<{ url: string; close: () => Promise<void> }>(resolve => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        const [status, out] = handler(req, (() => { try { return JSON.parse(raw); } catch { return null; } })());
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(r => server.close(() => r())) }));
  });

(async () => {
  const messages: { to: string; text: string }[] = [];
  const wa = await serve((req, body) => {
    if (req.method === 'GET' && /^\/v1\/accounts\/client\//.test(req.url || '')) return [200, { status: 'CONNECTED' }];
    if (req.method === 'POST' && req.url === '/v1/messages') { messages.push({ to: body?.to, text: body?.text }); return [200, { id: `m-${messages.length}-${STAMP}`, status: 'SENT' }]; }
    return [404, { message: 'not in the stand-in' }];
  });
  process.env.WHATSAPP_SERVICE_URL = wa.url;
  process.env.WHATSAPP_SERVICE_KEY = 'local-stand-in-key';

  const express = (await import('express')).default;
  const { prisma } = await import('../lib/prisma');
  const shopRoutes = (await import('../routes/shop-public.routes')).default;
  const savedBag = await import('../services/online-shop/saved-bag');
  const { removeShop } = await import('./lib/throwaway-shop');

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/shop', shopRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const API = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, body?: unknown) =>
    fetch(`${API}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
      .then(async r => ({ status: r.status, body: await r.json().catch(() => null) as any }));
  const lastCode = () => /(\d{6}) is your code/.exec(messages[messages.length - 1]?.text ?? '')?.[1] ?? '';
  const slugOf: Record<string, string> = { [A]: A, [B]: B, [C]: C };
  const signIn = async (phone: string, shop = A) => {
    await prisma.onlineShopPhoneCode.updateMany({ where: { phone: plus(phone) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const sent = await call(`/shop/${slugOf[shop]}/verify/send`, { phone, purpose: 'SIGNIN' });
    if (sent.status !== 200) throw new Error(`code not sent: ${JSON.stringify(sent.body)}`);
    const ok = await call(`/shop/${slugOf[shop]}/verify/check`, { phone, code: lastCode() });
    if (ok.status !== 200) throw new Error(`code refused: ${JSON.stringify(ok.body)}`);
    const r = await call(`/shop/${slugOf[shop]}/account/start`, { token: ok.body.data.token });
    if (r.status !== 200) throw new Error(`start refused: ${JSON.stringify(r.body)}`);
    return r.body.data.token as string;
  };
  const bagRow = (phone = P1, c = A) => prisma.shopBag.findUnique({ where: { clientId_phone: { clientId: c, phone: plus(phone) } } });
  const events = (c: string, kind: string) => prisma.moduleEvent.findMany({ where: { clientId: c, kind: { startsWith: kind } }, orderBy: { sequence: 'asc' } });

  let n = 0;
  const made: any = {};
  try {
    // Three shops, live and taking orders paid on delivery. A and C are on CRM; C has accounts switched off; B has no CRM.
    for (const c of [A, B, C]) {
      await prisma.clientSettings.create({ data: { clientId: c, businessName: `Bag Silks ${c.slice(5, 6).toUpperCase()}`, timezone: 'Asia/Kolkata' } as any });
      const store = await prisma.stockLocation.create({ data: { clientId: c, name: 'Main Store', code: `BG${++n}${STAMP}`, type: 'STORE', active: true } as any });
      const piece = async (title: string, colour: string, price: number, qty: number) => {
        const p = await prisma.product.create({ data: { clientId: c, productCode: `BG${STAMP}-${++n}`, slug: `bg${STAMP}-${n}`, title, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Saree', basePrice: price, status: 'ACTIVE' as any, publishedAt: new Date() } });
        const v = await prisma.productVariant.create({ data: { productId: p.id, clientId: c, colorName: colour, size: 'Free Size', variantCode: `BGV${STAMP}-${++n}`, sku: `BGS${STAMP}-${n}`, sellingPrice: price } });
        await prisma.productImage.create({ data: { productId: p.id, variantId: v.id, url: `https://cdn.example/${colour.toLowerCase()}-${n}.jpg`, isPrimary: true, imageType: 'GALLERY' as any } as any });
        await prisma.inventoryStock.create({ data: { clientId: c, variantId: v.id, locationId: store.id, quantity: qty, reservedQty: 0 } });
        return { p, v };
      };
      const saree = await piece('Kanchi Silk Saree', 'Green', 12000, 20);
      const banarasi = await piece('Pink Banarasi', 'Pink', 8500, 1);   // the last one
      const kurti = await piece('Cotton Kurti', 'Blue', 1450, 0);       // sold out
      await prisma.onlineShop.create({ data: { clientId: c, slug: slugOf[c], isLive: true, acceptsOrders: true, payOnDelivery: true, locationIds: [store.id], ...(c === C ? { accounts: false } : {}) } as any });
      if (c !== B) await prisma.moduleSubscription.create({ data: { clientId: c, module: 'crm', enabledBy: 'verify-shop-bags' } });
      made[c] = { store, saree, banarasi, kurti };
    }
    const a = made[A];
    const c1 = await prisma.customer.create({ data: { clientId: A, customerCode: `BGC-${STAMP}`, name: 'Meena Iyer', phone: plus(P1) } as any });
    const t1 = await signIn(P1);
    const t2 = await signIn(P2);
    const tB = await signIn(P1, B);
    const two = [{ variantCode: a.saree.v.variantCode, quantity: 1 }, { variantCode: a.banarasi.v.variantCode, quantity: 1 }];

    console.log('\n1. WHO');
    let r = await call(`/shop/${A}/bag/save`, { lines: two });
    check('no sign-in: refused, in words, nothing kept', r.status >= 400 && plain(r.body?.message) && !(await bagRow()), r);
    r = await call(`/shop/${A}/bag/save`, { token: 'ss_madeup', lines: two });
    check('a made-up secret: refused, nothing kept', r.status >= 400 && !(await bagRow()), r);
    r = await call(`/shop/${A}/bag/save`, { token: tB, lines: two });
    check('another shop\'s sign-in (same number): refused here', r.status >= 400 && !(await bagRow()), r);
    r = await call(`/shop/${C}/bag/save`, { token: t1, lines: two });
    check('a shop with accounts switched off: refused, in words', r.status >= 400 && plain(r.body?.message), r);
    r = await call(`/shop/${A}/bag/save`, { token: t2, lines: [], remind: false });
    check('an empty bag, no tick, never kept before: no row at all (somebody who only looked)', r.status === 200 && !(await bagRow(P2)), r);

    console.log('\n2. KEEPING');
    const before = new Date();
    r = await call(`/shop/${A}/bag/save`, { token: t1, lines: two });
    let row = await bagRow();
    check('signed in: the bag is kept, two pieces, the shop\'s customer named, no tick', r.status === 200 && row?.lineCount === 2 && row?.customerId === c1.id && row?.remind === false && row?.remindAt === null, { r, row });
    check('  ...only what each piece IS and how many -- no price kept', JSON.stringify((row?.lines as any[]).map(l => ({ variantCode: l.variantCode, qty: l.qty }))) === JSON.stringify([{ variantCode: a.saree.v.variantCode, qty: 1 }, { variantCode: a.banarasi.v.variantCode, qty: 1 }]) && (row?.lines as any[]).every(l => Object.keys(l).sort().join() === 'qty,variantCode'), row?.lines);
    const keptAt = row!.linesChangedAt;
    const createdEvents = (await events(A, 'bag.')).length;
    r = await call(`/shop/${A}/bag/save`, { token: t1, lines: two });
    row = await bagRow();
    check('the same bag again: nothing changes, CRM hears nothing new', row?.linesChangedAt.getTime() === keptAt.getTime() && (await events(A, 'bag.')).length === createdEvents, { at: row?.linesChangedAt, keptAt });
    const junk = [{ variantCode: '', quantity: 1 }, { variantCode: a.saree.v.variantCode, quantity: 0 }, { variantCode: 'X', quantity: -2 }, { variantCode: 'Y', quantity: 1.5 }, { quantity: 3 }, ...Array.from({ length: 60 }, (_, i) => ({ variantCode: `MANY-${i}`, quantity: 1 }))];
    r = await call(`/shop/${A}/bag/save`, { token: t2, lines: junk });
    const row2 = await bagRow(P2);
    check('junk lines dropped, and 50 lines at most', r.status === 200 && row2?.lineCount === 50 && !(row2!.lines as any[]).some(l => !l.variantCode || !(l.qty > 0)), row2?.lineCount);
    r = await call(`/shop/${A}/bag/saved`, { token: t2 });
    check('another number sees only their own bag', r.status === 200 && r.body?.data?.lines?.length === 50 && !r.body.data.lines.some((l: any) => l.variantCode === a.banarasi.v.variantCode), r.body?.data?.lines?.length);
    r = await call(`/shop/${A}/bag/saved`, { token: t1 });
    check('the bag comes back to the signed-in shopper (to bring to another phone)', r.status === 200 && r.body?.data?.lines?.length === 2 && r.body.data.lines[0].quantity === 1 && r.body.data.remind === false, r.body);
    check('  ...kept no earlier than it was saved', keptAt.getTime() >= before.getTime() - 1000);

    console.log('\n3. THE TICK');
    r = await call(`/shop/${A}/bag/save`, { token: t1, lines: two, remind: true });
    row = await bagRow();
    check('ticked: remind on, when, and the words they saw kept', r.status === 200 && row?.remind === true && !!row?.remindAt && row?.remindText === savedBag.REMIND_WORDS, row);
    check('  ...ticking never moves the bag\'s own time (a reminder never waits longer for it)', row?.linesChangedAt.getTime() === keptAt.getTime());
    r = await call(`/shop/${A}/bag/save`, { token: t1, lines: two });
    check('a save without the tick says nothing about it: it stays on', (await bagRow())?.remind === true);
    r = await call(`/shop/${A}/bag/save`, { token: t1, lines: two, remind: false });
    row = await bagRow();
    check('unticked: off, and the when and words cleared', row?.remind === false && row?.remindAt === null && row?.remindText === null, row);
    const offEv = (await events(A, 'bag.updated')).pop()?.payload as any;
    check('  ...CRM still hears WHEN it was switched off (remind_changed_at), with remind false', offEv?.remind === false && !!offEv?.remind_changed_at && offEv?.remind_at === null, offEv);
    await call(`/shop/${A}/bag/save`, { token: t1, lines: two, remind: true });

    console.log('\n4. CRM\'S FEED');
    const bagEvents = await events(A, 'bag.');
    const last = bagEvents[bagEvents.length - 1];
    const p = last?.payload as any;
    check('a "bag" row reaches CRM for a shop CRM is on for', bagEvents.length >= 3 && bagEvents[0].kind === 'bag.created' && bagEvents.every(e => e.module === 'crm'), bagEvents.map(e => e.kind));
    check('  ...with who, the tick, how many and when -- and NO lines', p && p.phone === plus(P1) && p.remind === true && p.line_count === 2 && p.customer_id === c1.id && !!p.updated_at && !('lines' in p) && !('remind_text' in p), p);
    await call(`/shop/${B}/bag/save`, { token: tB, lines: [{ variantCode: made[B].saree.v.variantCode, quantity: 1 }] });
    check('a shop without CRM: its bag is kept, but no feed row', !!(await bagRow(P1, B)) && (await events(B, 'bag.')).length === 0);
    // Parcels: Logistics' own rows, slim for CRM.
    const parcelId = crypto.randomUUID();
    await prisma.$executeRawUnsafe(`INSERT INTO logistics_parcels (id, client_id, sales_order_id, dispatch_id, location_id, length_cm, breadth_cm, height_cm, weight_grams, payload, status, updated_at)
      VALUES ($1, $2, 'so-bag-test', $3, $4, 30, 20, 5, 800, $5::jsonb, 'READY', now())`, parcelId, A, `d-${STAMP}`, a.store.id, JSON.stringify({ address: 'Flat 4, Gandhi Road', customer: { name: 'Meena', phone: plus(P1) } }));
    const setStatus = (status: string, extra = '') => prisma.$executeRawUnsafe(`UPDATE logistics_parcels SET status = $1${extra}, updated_at = now() WHERE id = $2`, status, parcelId);
    await setStatus('BOOKED', `, awb = 'AWB${STAMP}', tracking_url = 'https://track.example/AWB${STAMP}'`);
    await setStatus('OUT_FOR_DELIVERY');
    await prisma.$executeRawUnsafe(`UPDATE logistics_parcels SET weight_grams = 900 WHERE id = $1`, parcelId);
    await setStatus('FAILED_ATTEMPT');
    await setStatus('RTO_INITIATED');
    const pe = await events(A, 'parcel.');
    const stages = pe.map(e => (e.payload as any).stage);
    check('parcel rows reach CRM at each status: packed, booked, out for delivery, missed, going back', JSON.stringify(stages) === JSON.stringify(['PACKED', 'BOOKED', 'OUT_FOR_DELIVERY', 'MISSED', 'RETURNING']), stages);
    check('  ...a change that is not the status or tracking (the weight) sends nothing', pe.length === 5, pe.length);
    const pp = pe[2]?.payload as any;
    check('  ...slim: order, dispatch, status, stage, tracking -- never the address, the customer or the Logistics payload',
      pp && pp.sales_order_id === 'so-bag-test' && pp.status === 'OUT_FOR_DELIVERY' && pp.awb === `AWB${STAMP}` && pp.tracking_url?.startsWith('https://') && !('payload' in pp) && !JSON.stringify(pp).includes('Gandhi') && !JSON.stringify(pp).includes(P1), pp);
    await prisma.moduleSubscription.create({ data: { clientId: A, module: 'logistics', enabledBy: 'verify-shop-bags' } });
    await setStatus('RTO_DELIVERED');
    check('Logistics (its own feed) is never sent these CRM rows', (await prisma.moduleEvent.count({ where: { clientId: A, module: 'logistics', kind: { startsWith: 'parcel.updated' } } })) === 0 && (await prisma.moduleEvent.count({ where: { clientId: A, module: 'logistics', kind: { startsWith: 'bag.' } } })) === 0);

    console.log('\n5. CRM\'S READ');
    row = await bagRow();
    const seen: any = await savedBag.forCrm(A, row!.id);
    const sareeLine = seen.lines.find((l: any) => l.variantCode === a.saree.v.variantCode);
    const lastLine = seen.lines.find((l: any) => l.variantCode === a.banarasi.v.variantCode);
    check('priced now: the saree in stock at ₹12,000, with its title, colour and picture', sareeLine?.inStock === true && sareeLine.unitPrice === 12000 && sareeLine.title === 'Kanchi Silk Saree' && sareeLine.colour === 'Green' && /^https:\/\//.test(sareeLine.image ?? ''), sareeLine);
    check('  ...the last Banarasi says lastOne', lastLine?.inStock === true && lastLine.lastOne === true && sareeLine.lastOne === false, lastLine);
    check('  ...the total and the bag\'s own link', seen.total === 20500 && seen.bagUrl === `https://shop.example.test/${A}/bag` && seen.phone === plus(P1) && seen.remind === true, seen);
    await call(`/shop/${A}/bag/save`, { token: t1, lines: [...two, { variantCode: a.kurti.v.variantCode, quantity: 1 }] });
    const withSold: any = await savedBag.forCrm(A, row!.id);
    check('a piece sold out meanwhile says inStock false (CRM decides whether to send at all)', withSold.lines.find((l: any) => l.variantCode === a.kurti.v.variantCode)?.inStock === false && withSold.lines.length === 3, withSold.lines);
    let other = 0;
    try { await savedBag.forCrm(B, row!.id); } catch (e: any) { other = e?.statusCode; }
    check('another shop asking for this bag: not there (404)', other === 404, other);

    console.log('\n6. AN ORDER');
    await call(`/shop/${A}/bag/save`, { token: t1, lines: two });
    r = await call(`/shop/${A}/orders`, {
      placementKey: `bags-${STAMP}-1`, lines: [{ variantCode: a.saree.v.variantCode, quantity: 1 }],
      name: 'Meena Iyer', phone: P1, email: '', address: 'Flat 4, 12-3 Gandhi Road, Vijayawada', pincode: '520001', payWay: 'ON_DELIVERY', token: t1
    });
    let ordered = null as any;
    for (let i = 0; i < 20 && !ordered?.orderedAt; i++) { await new Promise(res => setTimeout(res, 150)); ordered = await bagRow(); }
    check('an order placed with that number: the bag became it -- ordered, the order named, nothing left to remind about',
      r.status === 200 && !!ordered?.orderedAt && !!ordered?.salesOrderId && ordered?.lineCount === 0, { r: r.body, ordered });
    const ordEv = (await events(A, 'bag.')).pop()?.payload as any;
    check('  ...and CRM hears it (ordered_at, line_count 0)', !!ordEv?.ordered_at && ordEv.line_count === 0 && !!ordEv.sales_order_id, ordEv);
    r = await call(`/shop/${A}/bag/saved`, { token: t1 });
    check('  ...the kept bag comes back empty (it became the order)', r.body?.data?.lines?.length === 0, r.body);
    await call(`/shop/${A}/bag/save`, { token: t1, lines: [] });
    check('the page then empties its own bag: still said ordered', !!(await bagRow())?.orderedAt);
    await call(`/shop/${A}/bag/save`, { token: t1, lines: [{ variantCode: a.banarasi.v.variantCode, quantity: 1 }] });
    row = await bagRow();
    check('filling it again is a new bag: not ordered, its own time, the tick kept', row?.orderedAt === null && row?.lineCount === 1 && row!.linesChangedAt.getTime() > ordered.orderedAt.getTime() && row?.remind === true, row);

    console.log('\n7. FORGETTING');
    r = await call(`/shop/${A}/bag/forget`, { token: t1 });
    check('forget: the row goes', r.status === 200 && !(await bagRow()));
    check('  ...and CRM hears it (bag.deleted, reason FORGOTTEN)', (await events(A, 'bag.deleted')).length === 1 && ((await events(A, 'bag.deleted'))[0].payload as any).reason === 'FORGOTTEN');
    // The customer erased in Inventory: their kept bag goes in the same transaction.
    await call(`/shop/${A}/bag/save`, { token: t1, lines: two, remind: true });
    const { removeOrErase } = await import('../services/customer-delete');
    await removeOrErase(A, c1.id, plus(P1), 'ERASE');
    const erased = (await events(A, 'bag.deleted')).pop()?.payload as any;
    check('the customer erased in Inventory: their bag (and its yes) gone, reason CUSTOMER_ERASED', !(await bagRow()) && erased?.reason === 'CUSTOMER_ERASED', erased);
    // Untouched for 90 days: housekeeping takes it.
    await call(`/shop/${A}/bag/save`, { token: t2, lines: two });
    await prisma.$executeRawUnsafe(`UPDATE shop_bags SET updated_at = now() - interval '91 days' WHERE client_id = $1 AND phone = $2`, A, plus(P2));
    const gone = await savedBag.forgetOldBags();
    const expired = (await events(A, 'bag.deleted')).pop()?.payload as any;
    check('a bag untouched for 90 days: gone in housekeeping, reason EXPIRED', gone >= 1 && !(await bagRow(P2)) && expired?.reason === 'EXPIRED', { gone, expired });
    await call(`/shop/${A}/bag/save`, { token: tB, lines: [{ variantCode: made[B].saree.v.variantCode, quantity: 2 }] });
    check('  ...a bag changed today is kept', !!(await bagRow(P1, B)));
  } catch (e: any) {
    failed++; failures.push(`stopped: ${e?.message}`); console.log(`  [FAIL] stopped: ${String(e?.stack ?? e).slice(0, 600)}`);
  } finally {
    for (const c of [A, B, C]) await removeShop(c).catch((e: any) => console.log('  (remove failed', c, e?.message, ')'));
    const left = await prisma.shopBag.count({ where: { clientId: { in: [A, B, C] } } }) + await prisma.moduleEvent.count({ where: { clientId: { in: [A, B, C] } } });
    check('the test shops are removed afterwards, bags and feed rows too', left === 0, left);
    server.close(); await wa.close(); await prisma.$disconnect();
    console.log(`\n${passed} passed, ${failed} failed${failures.length ? `\n  ${failures.join('\n  ')}` : ''}`);
    process.exit(failed ? 1 : 0);
  }
})();

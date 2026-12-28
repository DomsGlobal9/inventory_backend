/**
 * The fitting room (28 Dec 2026, services/fitting-room): pieces picked on CRM's Shop floor -> Try-On on the customer's
 * phone -> what they tried and liked, back to the salesperson. LOCAL ONLY. Starts its own server (4046) with a pretend
 * try-on studio and a pretend WhatsApp, makes a throwaway shop and removes it.
 *   DATABASE_URL/DIRECT_URL=local node node_modules/ts-node/dist/bin.js --transpile-only src/scripts/verify-fitting-room.ts
 */
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop } from './lib/throwaway-shop';
import { forgetOldRooms } from '../services/fitting-room';
import { removeOrErase } from '../services/customer-delete';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
const API = 'http://localhost:4046/api/v1', APP = 'http://tryon.localhost:5199';
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 500)}`}`); };
const KEY = fs.readFileSync('dev-keys/test-crm-keys/private.pem', 'utf8');
const pass = (clientId?: string, scope = ['modules:crm']) => jwt.sign({ sub: 'scaleezy-crm-test', scope, ...(clientId ? { clientId } : {}) }, KEY, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-crm-test', keyid: 'test-1', expiresIn: '5m' });
const call = async (path: string, body?: unknown, bearer?: string) => {
  const r = await fetch(API + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j: any = await r.json().catch(() => null);
  return { status: r.status, data: j?.data, message: String(j?.message ?? ''), body: j };
};

let studio: any[] = [], studioFails = false, linkedShops = new Set<string>();
const fake = http.createServer(async (q, s) => {
  const parts: Buffer[] = []; for await (const c of q) parts.push(c as Buffer);
  s.setHeader('content-type', 'application/json');
  if (q.url!.startsWith('/v1/')) { // WhatsApp
    const id = decodeURIComponent(/\/client\/([^/?]+)/.exec(q.url!)?.[1] ?? '');
    return s.end(JSON.stringify(q.url!.includes('/platform/') ? [] : { status: linkedShops.has(id) ? 'CONNECTED' : 'DISCONNECTED', phone: linkedShops.has(id) ? '919800000000' : null, linkedAt: null, lastSeenAt: null }));
  }
  studio.push(JSON.parse(Buffer.concat(parts).toString() || '{}'));
  if (studioFails) { s.statusCode = 500; return s.end('{}'); }
  s.end(JSON.stringify({ resultImageUrl: 'https://pictures.example.invalid/you.jpg' }));
}).listen(18303, '127.0.0.1');
const cfg = JSON.parse(fs.readFileSync('../.claude/launch.json', 'utf8')).configurations.find((c: any) => c.name === 'backend-localdb-4036-fakestore').env;
const server = spawn(process.execPath, ['node_modules/ts-node/dist/bin.js', '--transpile-only', 'src/server.ts'], {
  env: { ...process.env, ...cfg, PORT: '4046', POS_EVENTS_URL: '', POS_API_URL: '', POS_QUEUE_IN_DEV: 'false', SHOPPER_TRYON_GATEWAY_URL: 'http://127.0.0.1:18303', SHOPPER_TRYON_API_KEY: 'pretend',
    SHOPPER_TRYON_APP_URL: APP, WHATSAPP_SERVICE_URL: 'http://127.0.0.1:18303', WHATSAPP_SERVICE_KEY: 'pretend-whatsapp-key-for-tests', RATE_LIMIT_MAX: '100000' }, stdio: ['ignore', fs.openSync('../PLAN-help/robot/fitting-room-server.log', 'w'), fs.openSync('../PLAN-help/robot/fitting-room-server.log', 'a')] });

async function run() {
  const [shop, other] = await Promise.all([makeThrowawayShop('Room'), makeThrowawayShop('RoomOther')]);
  const C = shop.clientId, S = Date.now().toString(36);
  const PHONE = `+919${String(Date.now()).slice(-9)}`;
  try {
    for (let i = 0; i < 120; i++) { if (server.exitCode !== null) throw new Error('the server did not start: see PLAN-help/robot/fitting-room-server.log'); if (await fetch('http://localhost:4046/health').then(r => r.ok, () => false)) break; await new Promise(r => setTimeout(r, 500)); }
    for (const clientId of [C, other.clientId]) await prisma.moduleSubscription.upsert({ where: { clientId_module: { clientId, module: 'crm' } }, create: { clientId, module: 'crm', enabledBy: 'verify' }, update: {} });
    const make = async (n: string, colours: [string, string][], o: any = {}, photo: string | null = 'https') => {
      const p = await prisma.product.create({ data: { clientId: C, productCode: `FR-${n}-${S}`, slug: `fr-${n}-${S}`, title: `Room ${n}`, category: 'WOMEN', productType: 'READY_TO_WEAR', dressType: 'Saree', status: 'ACTIVE', basePrice: 1000, ...o } as any });
      const vs = [];
      for (const [i, [colorName, size]] of colours.entries()) {
        const v = await prisma.productVariant.create({ data: { clientId: C, productId: p.id, variantCode: `FRV-${n}${i}-${S}`, sku: `FRS-${n}${i}-${S}`, colorName, size, sellingPrice: 1000 } as any });
        await prisma.inventoryStock.create({ data: { clientId: C, variantId: v.id, locationId: shop.locationId, quantity: 3 } as any });
        if (photo) await prisma.productImage.create({ data: { productId: p.id, variantId: v.id, url: `${photo}://pictures.example.invalid/${n}-${colorName}.jpg`, imageType: 'GALLERY' } as any });
        vs.push(v);
      }
      return { ...p, vs };
    };
    const saree = await make('saree', [['Red', 'M'], ['Red', 'L'], ['Green', 'M']]);
    const shopOnly = await make('shoponly', [['Pink', 'Free']], { sellOnline: false });
    const plain = await make('plain', [['Blue', 'Free']], {}, null);
    const draft = await make('draft', [['Blue', 'Free']], { status: 'DRAFT' });
    const rest = await make('rest', [['Grey', 'Free']]);
    const T = pass(C), door = `/internal/modules/crm/shops/${C}`, pub = `/public/tryon/${C}`;
    const ids = (...v: { id: string }[]) => v.map(x => x.id);
    let r: any;

    console.log('\nASKING FOR A ROOM');
    r = await call(`${door}/fitting-rooms/available`, undefined, T);
    check('the shop can offer Try-On', r.status === 200 && r.data.available === true && r.data.reason === null && r.data.message === null, r);
    r = await call(`${door}/stores/${shop.locationId}/pieces`, undefined, T);
    const can = new Map(r.data.pieces.map((p: any) => [p.variantId, p.canTryOn]));
    check('the shop floor says which pieces can be tried on', can.get(saree.vs[0].id) === true && can.get(shopOnly.vs[0].id) === true && can.get(plain.vs[0].id) === false && can.get(draft.vs[0].id) === false, [...can]);
    r = await call(`${door}/fitting-rooms`, { ref: 'visit-1', customerPhone: PHONE, variantIds: ids(saree.vs[0], saree.vs[1], shopOnly.vs[0], plain.vs[0], draft.vs[0]).concat('nope') }, T);
    const room = r.data;
    check('a room with the three that fit', r.status === 200 && room.pieces.length === 3 && room.openedAt === null && !room.ended, r);
    check('...and why the others are left out', JSON.stringify(room.leftOut.map((l: any) => l.why)) === '["NO_PHOTO","NOT_ON_SALE","NOT_FOUND"]', room.leftOut);
    check('...with a link to Try-On, short enough for a QR', room.link === `${APP}/try/${encodeURIComponent(C)}/list?room=${room.code}` && /^[A-Z2-9]{16}$/.test(room.code), room.link);
    for (const [name, body, status, words] of [
      ['no visit named', { variantIds: ids(saree.vs[0]) }, 400, /visit/], ['no pieces', { ref: 'x', variantIds: [] }, 400, /at least one/], ['pieces not a list', { ref: 'x', variantIds: 'a' }, 400, /which pieces/],
      ['eleven pieces', { ref: 'x', variantIds: Array.from({ length: 11 }, (_, i) => `v${i}`) }, 400, /Up to 10/], ['only a piece with no photo', { ref: 'x', variantIds: ids(plain.vs[0]) }, 400, /no photo/],
      ['a wrong number', { ref: 'x', variantIds: ids(saree.vs[0]), customerPhone: '123' }, 400, /number|digit/i], ['another shop\'s piece', { ref: 'x', variantIds: [other.variantId] }, 400, /cannot be tried on/]
    ] as [string, any, number, RegExp][]) { r = await call(`${door}/fitting-rooms`, body, T); check(`${name}: refused in words`, r.status === status && words.test(r.message), r); }
    check('no key: refused', (await call(`${door}/fitting-rooms`, { ref: 'x', variantIds: [] })).status === 401);
    check('another shop\'s key: 403', (await call(`${door}/fitting-rooms/${room.code}`, undefined, pass(other.clientId))).status === 403);
    check('another shop cannot read this room: 404', (await call(`/internal/modules/crm/shops/${other.clientId}/fitting-rooms/${room.code}`, undefined, pass(other.clientId))).status === 404);
    const two = await Promise.all([1, 2, 3].map(() => call(`${door}/fitting-rooms`, { ref: 'visit-tap', variantIds: ids(saree.vs[0]) }, T)));
    check('three taps at once: one room', two.every(x => x.status === 200) && new Set(two.map(x => x.data.code)).size === 1, two);

    console.log('\nON THE CUSTOMER\'S PHONE');
    linkedShops.add(C); // the shop asks for a number from now on
    r = await call(`${pub}/room/${room.code}`);
    check('the pieces, one per colour (two sizes of red are one)', r.status === 200 && r.data.pieces.length === 2 && r.data.pieces[0].colourName === 'Red' && /saree-Red/.test(r.data.pieces[0].imageUrl), r);
    check('the number is not asked again: the salesperson has it', r.data.needsNumber === false, r.data);
    check('no name, number, price or stock in it', !new RegExp(`${PHONE.slice(-10)}|price|stock|phone|1000`, 'i').test(JSON.stringify(r.body)), r.body);
    check('the salesperson sees it was opened', !!(await call(`${door}/fitting-rooms/${room.code}`, undefined, T)).data.openedAt);
    check('a made-up code: 404 in words', await call(`${pub}/room/ABCDEFGHJKLMNPQR`).then(x => x.status === 404 && /ask the staff/i.test(x.message)));
    check('another shop\'s address with this code: 404', (await call(`/public/tryon/${other.clientId}/room/${room.code}`)).status === 404);
    const go = (p: any, v: any, extra: any = { room: room.code }) => call(`${pub}/${p.productCode}/generate`, { humanImageUrl: 'https://pictures.example.invalid/me.jpg', variant: v?.variantCode, ...extra });
    r = await go(saree, saree.vs[0]);
    check('a try-on works with no number asked', r.status === 200 && !!r.data.resultImageUrl, r);
    check('...of the red one', /saree-Red/.test(studio.at(-1)?.garmentImageUrl), studio.at(-1));
    const at = async (code = room.code) => new Map((await call(`${door}/fitting-rooms/${code}`, undefined, T)).data.pieces.map((p: any) => [p.variantId, p]));
    let now: Map<any, any> = await at();
    check('the salesperson sees it at once, for both sizes, and not on the other piece', !!now.get(saree.vs[0].id).triedAt && !!now.get(saree.vs[1].id).triedAt && !now.get(shopOnly.vs[0].id).triedAt, [...now]);
    check('a piece that is not in the room: the number is asked, as always', await go(rest, rest.vs[0]).then(x => x.status === 400 && x.body.needsNumber === true));
    check('another colour that is not in the room: the same', await go(saree, saree.vs[2]).then(x => x.status === 400 && x.body.needsNumber === true));
    check('a made-up room: the same', await go(saree, saree.vs[0], { room: 'ABCDEFGHJKLMNPQR' }).then(x => x.status === 400 && x.body.needsNumber === true));
    check('a room that is not text: the same, no crash', await go(saree, saree.vs[0], { room: { a: 1 } }).then(x => x.status === 400));
    studioFails = true; r = await go(shopOnly, shopOnly.vs[0]); studioFails = false; now = await at();
    check('a try-on that failed is not shown as tried', r.status >= 500 && !now.get(shopOnly.vs[0].id).triedAt, r);
    check('a piece sold only in the shop can be tried on', (await go(shopOnly, shopOnly.vs[0])).status === 200);
    // Written after the customer has the picture, so nobody waits for it: look until it is there.
    const seenViews = () => prisma.shopProductView.findMany({ where: { clientId: C, phone: PHONE } });
    let views = await seenViews(); for (let i = 0; i < 50 && views.length < 2; i++) { await new Promise(res => setTimeout(res, 200)); views = await seenViews(); }
    check('both are on the customer\'s own record', views.length === 2 && views.every(v => v.tryOns === 1), views);
    let many = 0; for (let i = 0; i < 12; i++) if ((await go(saree, saree.vs[0])).status === 200) many++;
    check('more than eight tries from one shop wifi are fine in a room', many === 12, many);

    console.log('\nLIKES, BOTH WAYS');
    const heart = (p: any, v: any, liked: boolean) => call(`${pub}/${p.productCode}/liked`, { room: room.code, liked, variant: v.variantCode });
    r = await heart(saree, saree.vs[0], true); now = await at();
    check('a heart reaches the salesperson', r.data.saved === true && !!now.get(saree.vs[0].id).likedAt && !now.get(shopOnly.vs[0].id).likedAt, [...now]);
    r = await call(`${door}/customers/saved-pieces?phone=${encodeURIComponent(PHONE)}`, undefined, T);
    check('...and is saved on the customer, as saved in the shop', r.data.pieces.length === 1 && r.data.pieces[0].savedFrom === 'shop', r.data);
    check('opening the page again shows the heart', (await call(`${pub}/room/${room.code}`)).data.pieces[0].liked === true);
    await heart(saree, saree.vs[0], false); now = await at();
    check('taken off again: gone in both places', !now.get(saree.vs[0].id).likedAt && (await call(`${door}/customers/saved-pieces?phone=${encodeURIComponent(PHONE)}`, undefined, T)).data.pieces.length === 0);

    const pair = (await call(`${door}/fitting-rooms`, { ref: 'visit-colours', customerPhone: PHONE, variantIds: ids(saree.vs[0], saree.vs[2]) }, T)).data;
    const tap = (v: any, liked: boolean) => call(`${pub}/${saree.productCode}/liked`, { room: pair.code, liked, variant: v.variantCode });
    const mine = () => prisma.shopProductView.findFirst({ where: { clientId: C, phone: PHONE, productId: saree.id }, select: { likedAt: true, variantId: true } });
    await tap(saree.vs[0], true); await tap(saree.vs[2], true); await tap(saree.vs[2], false);
    let colours = (await call(`${pub}/room/${pair.code}`)).data.pieces.map((p: any) => `${p.colourName} ${p.liked}`).sort().join(', '), kept = await mine();
    check('two colours: each has its own heart in the room', colours === 'Green false, Red true', colours);
    check('...the green heart off leaves the red one saved on the customer', !!kept?.likedAt && kept.variantId === saree.vs[0].id, kept);
    await tap(saree.vs[0], false); kept = await mine();
    check('...and both off takes it off the customer', kept?.likedAt === null, kept);

    console.log('\nTHE SAME VISIT, OTHER PIECES');
    r = await call(`${door}/fitting-rooms`, { ref: 'visit-1', customerPhone: PHONE, variantIds: ids(rest.vs[0], saree.vs[0]) }, T);
    check('the same link', r.data.code === room.code && r.data.pieces.length === 2, r.data);
    check('...the new piece first, and what was tried is kept', r.data.pieces[0].variantId === rest.vs[0].id && !!r.data.pieces[1].triedAt, r.data.pieces);
    check('...and the piece taken away can no longer be tried without a number', (await go(shopOnly, shopOnly.vs[0])).status === 400);

    console.log('\nNO NUMBER GIVEN');
    r = await call(`${door}/fitting-rooms`, { ref: 'visit-2', customerPhone: null, variantIds: ids(shopOnly.vs[0]) }, T); const anon = r.data.code;
    check('the shop asks for numbers: Try-On asks first', (await call(`${pub}/room/${anon}`)).data.needsNumber === true && (await go(shopOnly, shopOnly.vs[0], { room: anon })).body.needsNumber === true);
    const token = crypto.randomBytes(24).toString('base64url');
    await prisma.onlineShopPhoneCode.create({ data: { clientId: C, phone: '+919811111111', codeHash: 'x', verifiedAt: new Date(), sessionToken: token, sessionExpiresAt: new Date(Date.now() + 3600_000), expiresAt: new Date(Date.now() + 3600_000) } as any });
    r = await go(shopOnly, shopOnly.vs[0], { room: anon, token });
    check('confirmed: it works and the salesperson sees it', r.status === 200 && !!(await at(anon)).get(shopOnly.vs[0].id).triedAt, r);

    console.log('\nTHE END');
    await prisma.fittingRoom.update({ where: { code: anon }, data: { expiresAt: new Date(Date.now() - 1000) } });
    check('after 12 hours the link has ended', (await call(`${pub}/room/${anon}`)).status === 404 && (await call(`${door}/fitting-rooms/${anon}`, undefined, T)).data.ended === true);
    await prisma.fittingRoom.update({ where: { code: anon }, data: { expiresAt: new Date(Date.now() - 8 * 86_400_000) } }); await forgetOldRooms();
    check('a week later it is cleaned up, and only it', !(await prisma.fittingRoom.findUnique({ where: { code: anon } })) && !!(await prisma.fittingRoom.findUnique({ where: { code: room.code } })));
    const person = await prisma.customer.create({ data: { clientId: C, customerCode: `FRC-${S}`, name: 'Room customer', phone: PHONE } as any });
    await removeOrErase(C, person.id, PHONE, 'REMOVE');
    check('the customer is deleted: their room is gone too', !(await prisma.fittingRoom.findUnique({ where: { code: room.code } })) && (await prisma.fittingRoomPiece.count({ where: { roomCode: room.code } })) === 0);
    await prisma.clientServiceLimit.create({ data: { clientId: C, service: 'SHOPPER_TRYON', monthlyLimit: 5, updatedByAdmin: 'verify' } });
    r = await call(`${door}/fitting-rooms/available`, undefined, T);
    check('no try-ons left: said before anybody is offered it', r.data.available === false && r.data.reason === 'USED_UP' && /used up/.test(r.data.message), r.data);
    r = await call(`${door}/fitting-rooms`, { ref: 'visit-3', variantIds: ids(saree.vs[0]) }, T);
    check('...and asking anyway: 409 in words', r.status === 409 && /used up/.test(r.message), r);
  } finally {
    await prisma.fittingRoom.deleteMany({ where: { clientId: { in: [C, other.clientId] } } });
    await Promise.all([shop.remove(), other.remove()]);
  }
}
run().catch(e => { bad++; console.log('  FAIL the test stopped ::', e?.stack ?? e); }).finally(async () => {
  server.kill(); fake.close(); await prisma.$disconnect(); console.log(`\n${good} ok, ${bad} failed`); process.exit(bad ? 1 : 0);
});

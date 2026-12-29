/**
 * Notices on phones (29 Dec 2026, services/phone-notices). LOCAL ONLY, on throwaway shops; starts its own server (4047).
 * Everything goes through a stand-in at 18310, which can also be made to fail. Alone it plays the push service itself; with
 * REAL_PUSH_URL and REAL_PUSH_KEY it passes every call to a real push service running on this computer.
 *   DATABASE_URL/DIRECT_URL=local PUSH_GATEWAY_URL=http://127.0.0.1:18310 PUSH_GATEWAY_SECRET_KEY=pretend-push-key-for-tests \
 *     node node_modules/ts-node/dist/bin.js --transpile-only src/scripts/verify-phone-notices.ts
 */
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { SupportTicketService } from '../services/support-ticket.service';
import { InventoryAlertService } from '../services/inventory-alert.service';
import { makeThrowawayShop } from './lib/throwaway-shop';
import { forgetOldNotices, sendDue, tell } from '../services/phone-notices';
import { readAlerts, wordsFor } from '../services/phone-notices/alerts';
import { whenToSend } from '../services/phone-notices/kinds';
import { forgetIdentity } from '../lib/identityCache';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (process.env.PUSH_GATEWAY_URL !== 'http://127.0.0.1:18310') { console.error('Refusing: PUSH_GATEWAY_URL must be the stand-in, http://127.0.0.1:18310.'); process.exit(2); }
const REAL = process.env.REAL_PUSH_URL;
if (REAL && !/^http:\/\/127\.0\.0\.1:/.test(REAL)) { console.error('Refusing: REAL_PUSH_URL is not on this computer.'); process.exit(2); }

const API = 'http://localhost:4047/api/v1', APP = 'com.scaleezy.app';
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 600)}`}`); };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (ok: () => unknown, ms = 4000) => { for (let i = 0; i < ms / 50; i++) { if (await ok()) return true; await pause(50); } return false; };

type Push = { ids: string[]; message: any; once?: string };
let pushes: Push[] = [], phonesKnown = new Map<string, any>(), failWith = 0;
const stand = http.createServer(async (q, s) => {
  const parts: Buffer[] = []; for await (const c of q) parts.push(c as Buffer);
  const raw = Buffer.concat(parts).toString(), body = raw ? JSON.parse(raw) : undefined;
  const say = (status: number, b?: any) => { s.statusCode = status; s.setHeader('content-type', 'application/json'); s.end(b === undefined ? '' : JSON.stringify(b)); };
  if (failWith) return say(failWith, { error: 'pretend trouble' });
  if (q.headers['x-api-key'] !== process.env.PUSH_GATEWAY_SECRET_KEY) return say(401, { error: 'bad key' });
  let status = 200, answer: any = { ok: true };
  if (REAL) {
    const r = await fetch(REAL + q.url, { method: q.method, body: raw || undefined, headers: { 'X-API-Key': process.env.REAL_PUSH_KEY!, 'Content-Type': 'application/json', ...(q.headers['idempotency-key'] ? { 'Idempotency-Key': String(q.headers['idempotency-key']) } : {}) } });
    status = r.status; answer = await r.json().catch(() => undefined);
    if (status >= 400) return say(status, answer);
  } else if (q.url === '/v1/devices' && body.bundle_id !== APP) return say(404, { error: 'App is not registered' });
  if (q.method === 'POST' && q.url === '/v1/devices') phonesKnown.set(body.installation_id, body);
  else if (q.method === 'DELETE') phonesKnown.delete(/^\/v1\/users\/([^/?]+)$/.exec(q.url!)?.[1] ?? '');
  else if (q.url === '/v1/notifications') { pushes.push({ ids: body.target.installation_ids, message: body.message, once: q.headers['idempotency-key'] as string }); if (!REAL) status = 202; }
  say(status, answer);
}).listen(18310, '127.0.0.1');

const cfg = JSON.parse(fs.readFileSync('../.claude/launch.json', 'utf8')).configurations.find((c: any) => c.name === 'backend-localdb-4036-fakestore').env;
const LOG = '../PLAN-help/robot/phone-notices-server.log';
const server = spawn(process.execPath, ['node_modules/ts-node/dist/bin.js', '--transpile-only', 'src/server.ts'], {
  env: { ...process.env, ...cfg, PORT: '4047', POS_EVENTS_URL: '', POS_API_URL: '', POS_QUEUE_IN_DEV: 'false', DISABLE_BACKGROUND_JOBS: 'true', RATE_LIMIT_MAX: '100000', PUSH_GATEWAY_URL: process.env.PUSH_GATEWAY_URL, PUSH_GATEWAY_SECRET_KEY: process.env.PUSH_GATEWAY_SECRET_KEY },
  stdio: ['ignore', fs.openSync(LOG, 'w'), fs.openSync(LOG, 'a')] });
const KEY = fs.readFileSync('dev-keys/test-crm-keys/private.pem', 'utf8');
const crmPass = (clientId?: string, scope = ['modules:crm']) => jwt.sign({ sub: 'scaleezy-crm-test', scope, ...(clientId ? { clientId } : {}) }, KEY, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-crm-test', expiresIn: 60, keyid: Object.keys(JSON.parse(cfg.TRUSTED_SERVICES_KEYS)['scaleezy-crm-test'])[0] });
const call = async (method: string, path: string, token?: string, body?: unknown) => {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j: any = await r.json().catch(() => null);
  return { status: r.status, data: j?.data, message: String(j?.message ?? ''), reason: j?.reason };
};
const plain = (m: string) => /^[A-Z].*\.$/.test(m) && !/prisma|undefined|null|TypeError|gateway|installation/i.test(m);

async function run() {
  // Not at once: each names itself by the millisecond, and two in the same one would clash.
  const shop = await makeThrowawayShop('Notice'), other = await makeThrowawayShop('NoticeOther');
  const C = shop.clientId, S = Date.now().toString(36), PW = `Test-${S}-pw1`;
  try {
    for (let i = 0; i < 160; i++) { if (server.exitCode !== null) throw new Error(`the server did not start: see ${LOG}`); if (await fetch('http://localhost:4047/health').then(r => r.ok, () => false)) break; await pause(400); }
    await prisma.moduleSubscription.upsert({ where: { clientId_module: { clientId: C, module: 'crm' } }, create: { clientId: C, module: 'crm', enabledBy: 'verify' }, update: {} });
    await prisma.clientModule.upsert({ where: { clientId_module: { clientId: C, module: 'crm' } }, create: { clientId: C, module: 'crm', on: true, source: 'console' }, update: {} });
    const find = (role: string, clientId = C) => prisma.user.findFirstOrThrow({ where: { clientId, roles: { some: { role: { name: role } } } } });
    const [owner, sales, ware, owner2] = [await find('SUPER_ADMIN'), await find('SALES'), await find('WAREHOUSE'), await find('SUPER_ADMIN', other.clientId)];
    await prisma.user.updateMany({ where: { id: { in: [owner.id, sales.id, ware.id, owner2.id] } }, data: { password: await AuthService.hashPassword(PW) } });
    const signIn = async (u: { email: string }, name = 'Redmi Note 13', platform = 'android', installId: string = crypto.randomUUID()) => {
      const r = await call('POST', '/auth/login', undefined, { email: u.email, password: PW, device: { installId, name, platform, appVersion: '1.0.0' } });
      return { id: r.data.device.id as string, token: r.data.pass.accessToken as string, installId };
    };
    const reg = (p: { id: string; token: string }, over: any = {}) => call('PUT', '/auth/device/notices', p.token, { token: `push-token-${p.id}`, bundleId: APP, ...over });
    const NOON = (() => { const d = new Date(); d.setUTCHours(6, 30, 0, 0); return d; })(); // 12:00 in India, on today's date
    const alert = (type: string, title: string, message = 'Something happened.', over: any = {}) => prisma.inventoryAlert.create({ data: { clientId: C, type: type as any, severity: 'WARNING', title, message, createdAt: NOON, updatedAt: NOON, ...over } });
    const go = async (now = NOON) => { pushes = []; await readAlerts(now, C); await sendDue(now, C); return pushes; };
    const to = (p: Push | undefined, ...who: { id: string }[]) => !!p && JSON.stringify([...p.ids].sort()) === JSON.stringify(who.map(w => w.id).sort());
    let r: any;

    console.log('\nSWITCHING ON');
    const [ownerPhone, salesPhone, warePhone, foreign] = [await signIn(owner), await signIn(sales, 'iPad', 'ios'), await signIn(ware), await signIn(owner2)];
    r = await reg(ownerPhone);
    check('a signed-in phone is switched on', r.status === 200 && r.data.on === true && phonesKnown.has(ownerPhone.id), r);
    check('...registered under its own sign-in; the push service learns no shop, person or email', phonesKnown.get(ownerPhone.id)?.user_external_id === ownerPhone.id && ![C, owner.id, owner.email, ownerPhone.installId].some(x => JSON.stringify(phonesKnown.get(ownerPhone.id)).includes(x)));
    check('...an iPad too, on Apple\'s test side when it is a test build', (await reg(salesPhone, { apnsEnvironment: 'sandbox' })).status === 200 && phonesKnown.get(salesPhone.id)?.apns_environment === 'sandbox' && phonesKnown.get(salesPhone.id)?.platform === 'ios');
    await reg(warePhone); await reg(foreign);
    check('sent again at every start: still one phone', (await reg(ownerPhone)).status === 200 && (await prisma.appDevice.count({ where: { clientId: C, pushApp: APP } })) === 3);
    r = await call('PUT', '/auth/device/notices', shop.tokens.SUPER_ADMIN, { token: 'push-token-web-browser', bundleId: APP });
    check('a browser sign-in: refused in words', r.status === 400 && r.reason === 'not_a_phone' && plain(r.message), r);
    for (const [n, b] of [['no token', { bundleId: APP }], ['no app', { token: 'x'.repeat(40) }], ['a huge token', { token: 'x'.repeat(5000), bundleId: APP }], ['a strange app name', { token: 'x'.repeat(40), bundleId: 'a/b?c' }], ['a list', []]] as const) {
      r = await call('PUT', '/auth/device/notices', ownerPhone.token, b); check(`${n}: refused in words`, r.status === 400 && r.reason === 'bad_push_token' && plain(r.message), r);
    }
    r = await reg(ownerPhone, { bundleId: 'com.somebody.else' });
    check('an app the push service does not know: says so, and the phone stays on', r.status === 409 && r.reason === 'app_not_set_up' && plain(r.message) && (await prisma.appDevice.findUniqueOrThrow({ where: { id: ownerPhone.id } })).pushApp === APP, r);
    failWith = 503; r = await reg(ownerPhone); failWith = 0;
    check('the push service is down: try again later', r.status === 503 && r.reason === 'try_again' && plain(r.message), r);
    check('not signed in: 401', (await call('PUT', '/auth/device/notices', undefined, {})).status === 401);

    console.log('\nONLINE ORDERS AND PAYMENTS');
    const orderAlert = await alert('ONLINE_ORDER', 'New online order SO-000123', 'Lakshmi Devi ordered 2 pieces for ₹4,250 · +919848012345. The stock is held for them.', { locationId: shop.locationId });
    let p = await go();
    check('a new order: one notice, to those who see orders, the warehouse that packs them too', p.length === 1 && to(p[0], ownerPhone, salesPhone, warePhone), p);
    check('...says which order and how much', p[0]?.message.title === 'New online order SO-000123' && /₹4,250/.test(p[0]?.message.body), p[0]);
    check('...with no customer name or number: it shows on a locked phone', !/Lakshmi|98480|ordered/.test(JSON.stringify(p)), p);
    check('...and what the app opens', p[0]?.message.data.screen === 'orders' && p[0]?.message.data.app === 'inventory' && p[0]?.message.data.shop === C && p[0]?.message.android_channel_id === 'orders', p[0]);
    check('looked at again: told once', (await go()).length === 0);
    await prisma.inventoryAlert.update({ where: { id: orderAlert.id }, data: { isRead: true, updatedAt: new Date(NOON.getTime() + 1000) } });
    check('the alert is touched: still once', (await go()).length === 0);
    const early = await alert('ONLINE_ORDER', 'New online order SO-000124', 'A ordered 1 piece for ₹900.');
    await readAlerts(NOON, C); await prisma.inventoryAlert.update({ where: { id: early.id }, data: { isResolved: true } }); pushes = []; await sendDue(NOON, C);
    check('dealt with before it left: not sent', pushes.length === 0 && (await prisma.phoneNotice.findFirstOrThrow({ where: { alertIds: { has: early.id } } })).status === 'SETTLED');
    await alert('ONLINE_ORDER', 'Order SO-000124 was cancelled', 'Lakshmi called off their online order for ₹900. Do not send it.');
    p = await go(); check('cancelled by the customer: told', p.length === 1 && /cancelled/.test(p[0].message.title) && !/Lakshmi/.test(JSON.stringify(p)), p);
    const upi = await alert('ONLINE_ORDER', 'UPI payment to check', '₹900. Open Orders...');
    p = await go(); check('a UPI payment to check: only those who may confirm it', p.length === 1 && p[0].message.data.kind === 'payments' && to(p[0], ownerPhone), p);
    const count = (n: number) => prisma.inventoryAlert.update({ where: { id: upi.id }, data: { title: n === 1 ? 'UPI payment to check' : `UPI payments to check (${n})`, updatedAt: NOON } });
    await count(3); check('three now: told', (await go()).length === 1);
    await count(2); check('one was checked, two left: quiet', (await go()).length === 0);
    await alert('ONLINE_ORDER', 'An online refund did not go through', 'Lakshmi Devi +919848012345 ₹900 could not be returned.');
    p = await go(); check('a refund that failed: told, without the customer', p.length === 1 && !/Lakshmi|98480/.test(JSON.stringify(p)), p);

    console.log('\nA CUSTOMER WAITING');
    await alert('CUSTOMER_WAITING', 'Lakshmi Devi is waiting at Main', 'Lakshmi Devi has waited 6 minutes.', { locationId: shop.locationId });
    p = await go(); check('told at once, no name', p.length === 1 && p[0].message.data.kind === 'waiting' && p[0].message.data.screen === 'floor' && !/Lakshmi/.test(JSON.stringify(p)), p);
    const night = new Date(NOON.getTime() - 9.5 * 3_600_000); // 02:30
    const late = await alert('CUSTOMER_WAITING', 'A customer is waiting at Main', 'x'); await readAlerts(NOON, C);
    pushes = []; await sendDue(new Date(NOON.getTime() + 25 * 60_000), C);
    check('25 minutes on: too late to be useful, not sent', pushes.length === 0 && (await prisma.phoneNotice.findFirstOrThrow({ where: { alertIds: { has: late.id } } })).status === 'LATE');

    console.log('\nSTOCK');
    const v2 = await prisma.productVariant.create({ data: { clientId: C, productId: (await prisma.productVariant.findUniqueOrThrow({ where: { id: shop.variantId } })).productId, variantCode: `PN2-${S}`, sku: `PN2-${S}`, sellingPrice: 10 } as any });
    const st = (type: string, variantId: string) => alert(type, 'Low Stock', 'Stock is low.', { variantId, locationId: shop.locationId });
    const a1 = await st('LOW_STOCK', shop.variantId); await st('OUT_OF_STOCK', v2.id);
    check('gathered first', (await go()).length === 0);
    p = await go(new Date(NOON.getTime() + 3 * 60_000));
    check('then one notice for both, naming the product and the store', p.length === 1 && p[0].message.title === '1 out of stock, 1 running low' && /Throwaway saree at /.test(p[0].message.body), p);
    check('...to those who see stock', p[0]?.ids.includes(ownerPhone.id) && p[0]?.ids.includes(warePhone.id) && !p[0]?.ids.includes(foreign.id), p);
    const T1 = new Date(NOON.getTime() + 6 * 60_000);
    await prisma.inventoryAlert.update({ where: { id: a1.id }, data: { type: 'OUT_OF_STOCK', updatedAt: T1 } });
    check('low, then sold out: news, but not within half an hour of the last', (await go(new Date(T1.getTime() + 3 * 60_000))).length === 0);
    const waiting = await prisma.phoneNotice.findFirstOrThrow({ where: { clientId: C, kind: 'stock', status: 'WAITING' } });
    p = await go(waiting.sendAfter); check('...then told', p.length === 1 && p[0].message.title === 'Out of stock', p);
    await prisma.inventoryAlert.update({ where: { id: a1.id }, data: { type: 'LOW_STOCK', updatedAt: NOON } });
    check('one came back: no news', (await go()).length === 0 && !(await prisma.phoneNotice.count({ where: { clientId: C, kind: 'stock', status: 'WAITING' } })));
    const old = await alert('OUT_OF_STOCK', 'Out of Stock', 'x', { createdAt: new Date(NOON.getTime() - 5 * 3_600_000), variantId: v2.id });
    check('an alert from before we looked: remembered, not told', (await go()).length === 0 && !!(await prisma.phoneNoticeAlert.findUnique({ where: { alertId: old.id } })) && !(await prisma.phoneNotice.count({ where: { alertIds: { has: old.id } } })));

    console.log('\nWHEN');
    const at = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 29, h, m) - 5.5 * 3_600_000), IST = 'Asia/Kolkata';
    check('an order at 9 in the evening: now', +whenToSend([7, 23], IST, at(21)) === +at(21));
    check('at half past 11 at night: at 7', +whenToSend([7, 23], IST, at(23, 30)) === +at(31));
    check('at 3 in the morning: at 7 the same day', +whenToSend([7, 23], IST, at(3)) === +at(7));
    check('at 7 exactly: now; 23:00 exactly: tomorrow', +whenToSend([7, 23], IST, at(7)) === +at(7) && +whenToSend([7, 23], IST, at(23)) === +at(31));
    check('a shop in London goes by its own clock', +whenToSend([7, 23], 'Europe/London', new Date('2026-12-29T03:00:00Z')) === +new Date('2026-12-29T07:00:00Z'));
    check('a customer at the door never waits for morning', +whenToSend(null, IST, at(3)) === +at(3));
    await prisma.inventoryAlert.updateMany({ where: { clientId: C }, data: { isResolved: true } });
    const nightOrder = await alert('ONLINE_ORDER', 'New online order SO-000200', 'x ₹100', { createdAt: night, updatedAt: night });
    pushes = []; await readAlerts(night, C); await sendDue(night, C);
    const kept = await prisma.phoneNotice.findFirstOrThrow({ where: { alertIds: { has: nightOrder.id } } });
    check('an order in the night is kept for 7 in the morning', pushes.length === 0 && kept.status === 'WAITING' && kept.sendAfter.toISOString().endsWith('T01:30:00.000Z'), kept);
    p = await go(kept.sendAfter); check('...and told then', p.length === 1 && /SO-000200/.test(p[0].message.title), p);

    console.log('\nWHO');
    r = await call('DELETE', '/auth/device/notices', warePhone.token);
    check('switched off on one phone: it stays signed in, the push service forgets it', r.data?.on === false && !phonesKnown.has(warePhone.id) && (await call('GET', '/auth/session', warePhone.token)).status === 200, r);
    let n = 300;
    const order = async (over: any = {}) => { await alert('ONLINE_ORDER', `New online order SO-000${n++}`, '₹1', over); return go(); };
    const second = await prisma.stockLocation.create({ data: { clientId: C, name: 'Second', code: `SEC-${S}`, type: 'STORE' } as any });
    await prisma.user.update({ where: { id: sales.id }, data: { locationIds: [second.id] } });
    check('someone of another store is not told', to((await order({ locationId: shop.locationId }))[0], ownerPhone));
    check('...but is of their own', to((await order({ locationId: second.id }))[0], ownerPhone, salesPhone));
    r = await call('GET', '/auth/me/notices', ownerPhone.token);
    check('the list of choices: plain names, CRM\'s too, all on', r.status === 200 && r.data.some((c: any) => c.kind === 'orders') && r.data.some((c: any) => c.app === 'crm') && r.data.every((c: any) => c.on && c.label && c.about) && !r.data.some((c: any) => c.kind === 'signins'), r);
    check('...a shop without CRM is not offered CRM\'s', (await call('GET', '/auth/me/notices', foreign.token)).data.every((c: any) => c.app === 'inventory'));
    r = await call('PATCH', '/auth/me/notices', ownerPhone.token, { kind: 'orders', on: false });
    check('orders switched off by the owner', r.status === 200 && r.data.find((c: any) => c.kind === 'orders').on === false && r.data.filter((c: any) => !c.on).length === 1, r);
    check('...and not sent to them', to((await order({ locationId: second.id }))[0], salesPhone));
    await Promise.all([call('PATCH', '/auth/me/notices', ownerPhone.token, { kind: 'orders', on: true }), call('PATCH', '/auth/me/notices', ownerPhone.token, { kind: 'stock', on: false })]);
    check('two switches at one moment: both kept', JSON.stringify((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).noticesOff) === '["stock"]');
    for (const b of [{ kind: 'signins', on: false }, { kind: 'toString', on: false }, { kind: 'orders' }, {}]) { r = await call('PATCH', '/auth/me/notices', ownerPhone.token, b); check(`a choice that is not one (${JSON.stringify(b)}): refused in words`, r.status === 400 && plain(r.message), r); }
    await prisma.user.update({ where: { id: sales.id }, data: { locationIds: [], status: 'INACTIVE' as any } }).catch(async () => { await prisma.user.update({ where: { id: sales.id }, data: { locationIds: [], status: 'SUSPENDED' as any } }); }); forgetIdentity(sales.id);
    check('a person switched off by the shop: not told', to((await order())[0], ownerPhone));
    await prisma.user.update({ where: { id: sales.id }, data: { status: 'ACTIVE' } }); forgetIdentity(sales.id);
    await prisma.user.update({ where: { id: sales.id }, data: { sessionVersion: { increment: 1 } } });
    check('password changed: the old phone is not told', to((await order())[0], ownerPhone));
    const lost = await signIn(owner, 'Lost phone'); await reg(lost);
    check('a second phone of the owner is told too', to((await order())[0], ownerPhone, lost));
    failWith = 503; await call('DELETE', `/auth/devices/${lost.id}`, ownerPhone.token); await pause(200); failWith = 0;
    check('signed out while the push service was down: still never told again', to((await order())[0], ownerPhone));
    const gone = await signIn(owner, 'Old phone'); await reg(gone); await call('DELETE', `/auth/devices/${gone.id}`, ownerPhone.token);
    check('signed out: the push service forgets the phone', await until(() => !phonesKnown.has(gone.id)));

    console.log('\nSIGN-INS AND SUPPORT');
    const inbox = (kind: string) => prisma.phoneNotice.findMany({ where: { clientId: C, kind }, orderBy: { createdAt: 'asc' } });
    const signins = (await inbox('signins')).length;
    const extra = await signIn(owner, 'Galaxy A15'); await until(async () => (await inbox('signins')).length > signins);
    pushes = []; await sendDue(new Date(), C);
    const mine = pushes.find(x => /Galaxy A15/.test(x.message.body));
    check('a new sign-in: the person\'s other phone is told, not the new one', to(mine, ownerPhone), pushes);
    const had = (await inbox('signins')).length; await signIn(owner, 'Galaxy A15', 'android', extra.installId); await pause(400);
    check('the same phone again: nothing', (await inbox('signins')).length === had);
    const support = new SupportTicketService();
    const ticket: any = await support.createTicket({ clientId: C, userId: owner.id, userName: owner.name, userEmail: owner.email, subject: 'Help', description: 'Please', category: 'OTHER', priority: 'NORMAL' } as any);
    await support.addMessage(ticket.id, { authorType: 'CLIENT', authorName: owner.name, body: 'Hello?' }); await pause(200);
    check('their own message: nothing', (await inbox('support')).length === 0);
    await support.addMessage(ticket.id, { authorType: 'PLATFORM_ADMIN', authorName: 'ScaleEzy', body: 'Your password is reset to SECRET' }); await until(async () => (await inbox('support')).length);
    const s0 = (await inbox('support'))[0]; pushes = []; if (s0) await sendDue(new Date(Math.max(Date.now(), +s0.sendAfter)), C);
    check('ScaleEzy answers: the one who asked is told, not what it says', pushes.some(x => x.message.data.kind === 'support' && x.message.data.id === ticket.id && to(x, ownerPhone)) && !JSON.stringify(pushes).includes('SECRET'), pushes);

    console.log('\nFROM CRM');
    const door = `/internal/modules/crm/shops/${C}/phone-notices`, T = crmPass(C);
    const note = (over: any = {}) => ({ key: 'visit-1', kind: 'crm_door', title: 'A customer is at the door', body: 'Checked in at Main.', screen: 'floor', id: 'visit-1', userIds: [owner.id, ware.id, owner2.id, 'nobody'], ...over });
    r = await call('POST', door, T, note());
    check('CRM\'s notice is taken', r.status === 200 && r.data.on === true && r.data.kept === true, r);
    check('the same again: one', (await call('POST', door, T, note())).data.kept === false);
    pushes = []; await sendDue(new Date(), C);
    p = pushes.filter(x => x.message.data.app === 'crm');
    check('sent only to this shop\'s people it names, on their phones', p.length === 1 && to(p[0], ownerPhone) && p[0].message.data.screen === 'floor', p);
    for (const [name, over] of [['another app\'s kind', { kind: 'orders' }], ['no people', { userIds: [] }], ['no title', { title: ' ' }], ['a long body', { body: 'x'.repeat(201) }], ['a phone number in it', { body: 'Call +91 98480 12345 now' }]] as const) { r = await call('POST', door, T, note({ key: name, ...over })); check(`${name}: refused in words`, r.status === 400 && /[a-z]/.test(r.message), r); }
    check('no pass 401, another shop\'s pass 403, wrong scope 403', (await call('POST', door, undefined, note())).status === 401 && (await call('POST', door, crmPass(other.clientId), note())).status === 403 && (await call('POST', door, crmPass(C, ['session:read']), note())).status === 403);

    console.log('\nWHEN THE PUSH SERVICE HAS TROUBLE');
    const base = { clientId: C, kind: 'signins' as const, title: 'T', body: 'B', screen: 'devices', audience: { userIds: [owner.id] } };
    const row = (key: string) => prisma.phoneNotice.findUniqueOrThrow({ where: { clientId_key: { clientId: C, key } } });
    await tell({ ...base, key: 'down' }); failWith = 503; pushes = []; await sendDue(new Date(), C); failWith = 0;
    let k = await row('down');
    check('down: kept, to be tried again', k.status === 'WAITING' && k.attempts === 1 && k.sendAfter > new Date() && /503/.test(k.lastError ?? ''), k);
    await sendDue(k.sendAfter, C); k = await row('down');
    check('...and sent when it is back', k.status === 'SENT' && pushes.length === 1 && pushes[0].once === k.id, k);
    await tell({ ...base, key: 'key' }); failWith = 401; await sendDue(new Date(), C); failWith = 0;
    check('our key is refused: kept as well', (await row('key')).status === 'WAITING');
    await tell({ ...base, key: 'words' }); failWith = 400; await sendDue(new Date(), C); failWith = 0;
    check('our words are refused: not tried for ever', (await row('words')).status === 'REFUSED');
    await tell({ ...base, key: 'race' }); pushes = []; await Promise.all([1, 2, 3].map(() => sendDue(new Date(), C)));
    check('three servers at one moment: sent once', pushes.filter(x => x.message.title === 'T').length === 1, pushes);
    await prisma.inventoryAlert.updateMany({ where: { clientId: C }, data: { isResolved: true } });
    await alert('ONLINE_ORDER', 'New online order SO-000900', '₹1'); await Promise.all([1, 2, 3].map(() => readAlerts(NOON, C)));
    check('three servers reading one alert: one notice', (await prisma.phoneNotice.count({ where: { clientId: C, title: 'New online order SO-000900' } })) === 1);
    check('an alert raised by the app itself has words for every kind', ['LOW_STOCK', 'OUT_OF_STOCK', 'REORDER_REQUIRED', 'ONLINE_ORDER', 'CUSTOMER_WAITING', 'STOCK_DISCREPANCY', 'SYSTEM_ERROR'].every(t => wordsFor({ type: t, title: 'A', message: 'B' })) && wordsFor({ type: 'OVERSTOCK', title: 'A', message: 'B' }) === null && !!InventoryAlertService);
    await prisma.phoneNotice.updateMany({ where: { clientId: C }, data: { createdAt: new Date(Date.now() - 15 * 86_400_000) } }); await forgetOldNotices(new Date());
    check('two weeks later they are cleaned up', (await prisma.phoneNotice.count({ where: { clientId: C } })) === 0);
    check('the other shop was never told anything', (await prisma.phoneNotice.count({ where: { clientId: other.clientId, kind: { not: 'signins' } } })) === 0);
  } finally { await shop.remove(); await other.remove(); }
}
run().catch(e => { bad++; console.log('  FAIL the test stopped ::', e?.stack ?? e); }).finally(async () => {
  server.kill(); stand.close(); await prisma.$disconnect(); console.log(`\n${good} ok, ${bad} failed`); process.exit(bad ? 1 : 0);
});

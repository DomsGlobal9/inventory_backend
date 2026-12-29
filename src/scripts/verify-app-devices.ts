/**
 * The phone app's sign-in and "a change sent twice is made once" (29 Dec 2026; services/app-devices, services/once-only).
 * LOCAL ONLY, on throwaway shops: VERIFY_API_URL, CRM_KEY_DIR. The server needs a high RATE_LIMIT_MAX.
 */
import axios from 'axios';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { forgetOldDevices } from '../services/app-devices';
import { forgetOldRequests, onceOnly } from '../services/once-only';
import { makeThrowawayShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} :: ${JSON.stringify(detail)?.slice(0, 400)}`); }
};
const plain = (m: unknown) => typeof m === 'string' && /^[A-Z].*\.$/.test(m) && !/prisma|undefined|null|token|idempot|TypeError/i.test(m);
const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const call = (method: string, path: string, headers: Record<string, string> = {}, data?: any) =>
  axios.request({ method, url: `${BASE}${path}`, data, headers, validateStatus: () => true, timeout: 60_000 });
const cookie = (r: any) => String((r.headers['set-cookie'] ?? []).find((c: string) => c.startsWith('token=')) ?? '').split(';')[0].slice(6);
const alive = async (t: string) => (await call('get', '/auth/session', as(t))).status === 200;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const crmKey = () => ({ Authorization: `Bearer ${jwt.sign({ sub: 'scaleezy-crm-test', scope: ['modules:crm', 'session:read'] }, fs.readFileSync(`${process.env.CRM_KEY_DIR}/private.pem`, 'utf8'), { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-crm-test', expiresIn: '5m', keyid: 'test-1' })}` });
const crmAsks = async (t: string) => (await call('post', '/internal/session', crmKey(), { token: t })).status;

async function main() {
  const [shop, other] = [await makeThrowawayShop('AppDev'), await makeThrowawayShop('AppDevTwo')];
  const PW = `Test-${Date.now().toString(36)}-pw1`, C = shop.clientId;
  try {
    const find = (role: string, clientId = C) => prisma.user.findFirstOrThrow({ where: { clientId, roles: { some: { role: { name: role } } } } });
    const [owner, sales, owner2] = [await find('SUPER_ADMIN'), await find('SALES'), await find('SUPER_ADMIN', other.clientId)];
    await prisma.user.updateMany({ where: { id: { in: [owner.id, sales.id, owner2.id] } }, data: { password: await AuthService.hashPassword(PW) } });
    const phone = (over: any = {}) => ({ installId: crypto.randomUUID(), name: 'Redmi Note 13', platform: 'android', appVersion: '1.0.0', ...over });
    const signIn = async (email: string, device: any = phone(), password = PW) => { const r = await call('post', '/auth/login', {}, { email, password, device }); return { r, id: r.data?.data?.device?.id as string, ...(r.data?.data?.pass ?? {}) } as { r: any; id: string; accessToken: string; renewalToken: string; accessExpiresAt: string; renewBy: string }; };
    const renew = async (renewalToken: any, extra: any = {}) => { const r = await call('post', '/auth/device/renew', {}, { renewalToken, ...extra }); return { r, status: r.status, ...(r.data?.data?.pass ?? {}) } as { r: any; status: number; accessToken: string; renewalToken: string }; };
    const later = (id: string, ms = 61_000) => prisma.appDevice.update({ where: { id }, data: { steppedAt: new Date(Date.now() - ms) } });

    console.log('\n1. Signing in');
    const a = await signIn(sales.email);
    const mins = (new Date(a.accessExpiresAt).getTime() - Date.now()) / 60_000, days = (new Date(a.renewBy).getTime() - Date.now()) / 86_400_000;
    check('the app gets both tokens, the person and their apps, and no cookie', a.r.status === 200 && !!a.accessToken && !!a.renewalToken && a.r.data.data.user.id === sales.id && Array.isArray(a.r.data.data.user.apps) && !cookie(a.r), a.r.data);
    check('...one hour, and 30 days', Math.abs(mins - 60) < 1 && Math.abs(days - 30) < 0.01, [mins, days]);
    check('...it opens Inventory, and CRM accepts it', await alive(a.accessToken) && (await crmAsks(a.accessToken)) === 200);
    const web = await call('post', '/auth/login', {}, { email: sales.email, password: PW });
    check('the website is as before: a cookie, no tokens in the answer', !!cookie(web) && !web.data.data.pass && !web.data.data.device && await alive(cookie(web)), web.data);
    check('a wrong password: refused, no device kept', (await signIn(sales.email, phone(), 'Wrong-pass-1')).r.status === 401 && (await prisma.appDevice.count({ where: { userId: sales.id } })) === 1);
    for (const [n, d] of [['null', null], ['text', 'x'], ['no installId', { platform: 'ios' }], ['another platform', phone({ platform: 'web' })], ['a long id', phone({ installId: 'x'.repeat(200) })]] as const) {
      const r = (await signIn(sales.email, d)).r; check(`device sent as ${n}: refused in plain words`, r.status === 400 && plain(r.data.message) && !cookie(r), r.data);
    }

    console.log('\n2. Staying signed in');
    const b = await renew(a.renewalToken, { appVersion: '1.0.1' });
    check('renewing gives a new pair that works', b.status === 200 && b.renewalToken !== a.renewalToken && await alive(b.accessToken), b.r.data);
    check('...and the app version is known', (await prisma.appDevice.findUniqueOrThrow({ where: { id: a.id } })).appVersion === '1.0.1');
    check('sent again straight away: the same renewal token', (await renew(a.renewalToken)).renewalToken === b.renewalToken);
    await later(a.id);
    const lost = await renew(a.renewalToken);
    check('the answer was lost, asked again much later: still signed in', lost.status === 200 && lost.renewalToken !== b.renewalToken && await alive(lost.accessToken), lost.r.data);
    await later(a.id);
    const copied = await renew(b.renewalToken);
    check('the other copy then comes: refused, sign in again', copied.status === 401 && copied.r.data.reason === 'sign_in_again' && plain(copied.r.data.message), copied.r.data);
    check('...it ends for both, Inventory and CRM', (await renew(lost.renewalToken)).status === 401 && !(await alive(lost.accessToken)) && (await crmAsks(lost.accessToken)) === 401);
    const c = await signIn(sales.email);
    const ten = await Promise.all(Array.from({ length: 10 }, () => renew(c.renewalToken)));
    check('ten renewals at one moment: one answer for all', ten.every(x => x.status === 200) && new Set(ten.map(x => x.renewalToken)).size === 1, ten.map(x => x.status));
    let t = ten[0].renewalToken; for (let i = 0; i < 5; i++) { await later(c.id); t = (await renew(t)).renewalToken; }
    check('used for days: still signed in', await alive((await renew(t)).accessToken));
    const [id, step, sig] = t.split('.');
    for (const [n, v] of [['nothing', undefined], ['a number', 5], ['an object', { a: 1 }], ['junk', 'junk'], ['a changed step', `${id}.${Number(step) + 1}.${sig}`], ['another device', `${crypto.randomUUID()}.${step}.${sig}`], ['an access token', c.accessToken], ['very long text', 'x'.repeat(50_000)]] as const) {
      const r = await renew(v); check(`${n} instead of a renewal token: 401, plain words`, r.status === 401 && plain(r.r.data.message), r.r.data);
    }
    check('...and none of that ended the real one', (await renew(t)).status === 200);
    check('a renewal token does not open anything itself', !(await alive(t)));

    console.log('\n3. When it must end');
    const idle = await signIn(sales.email); await prisma.appDevice.update({ where: { id: idle.id }, data: { lastUsedAt: new Date(Date.now() - 30 * 86_400_000 - 1000) } });
    check('not opened for 30 days', (await renew(idle.renewalToken)).status === 401);
    const half = await signIn(sales.email); await prisma.appDevice.update({ where: { id: half.id }, data: { endsAt: new Date(Date.now() - 1000) } });
    check('six months after the password was typed', (await renew(half.renewalToken)).status === 401);
    const near = await signIn(sales.email); await prisma.appDevice.update({ where: { id: near.id }, data: { endsAt: new Date(Date.now() + 600_000) } });
    const n2 = await renew(near.renewalToken); check('...and no access token outlives it', (jwt.decode(n2.accessToken) as any).exp * 1000 <= Date.now() + 601_000);
    const out = await signIn(sales.email), stay = await signIn(sales.email);
    await call('post', '/auth/logout', as(out.accessToken));
    check('sign out: this device ends in Inventory and CRM', !(await alive(out.accessToken)) && (await crmAsks(out.accessToken)) === 401 && (await renew(out.renewalToken)).status === 401);
    check('...another device stays', await alive(stay.accessToken));
    const late = await signIn(sales.email), lateNew = await renew(late.renewalToken);
    await call('post', '/auth/logout', {}, { renewalToken: lateNew.renewalToken });
    check('sign out after the access token ran out: the renewal token is enough', !(await alive(late.accessToken)) && !(await alive(lateNew.accessToken)) && (await renew(lateNew.renewalToken)).status === 401);
    check('...junk there is not an error', (await call('post', '/auth/logout', {}, { renewalToken: { x: 1 } })).status === 200);
    const viaCrm = await signIn(sales.email); await call('post', '/internal/session/end', crmKey(), { token: viaCrm.accessToken });
    check('sign out in CRM: the device cannot renew', (await renew(viaCrm.renewalToken)).status === 401);
    const p = phone(), first = await signIn(sales.email, p), second = await signIn(owner.email, p);
    check('somebody else signs in on the same phone: the person before ends', !(await alive(first.accessToken)) && (await renew(first.renewalToken)).status === 401 && await alive(second.accessToken));

    console.log('\n4. A lost phone');
    const o = await signIn(owner.email), lostPhone = await signIn(sales.email, phone({ name: '  Lost\u0007 phone  ' }));
    const list = await call('get', `/team/members/${sales.id}/devices`, as(o.accessToken));
    const row = list.data.data?.find((d: any) => d.id === lostPhone.id);
    check('the owner sees the person\'s devices, last used first', list.status === 200 && list.data.data[0].id === lostPhone.id && row?.name === 'Lost  phone' && row.platform === 'android' && !('installId' in row), list.data);
    const refused = await call('get', `/team/members/${owner.id}/devices`, as(lostPhone.accessToken));
    check('a sales person may not look', refused.status === 403, refused.data);
    const o2 = await signIn(owner2.email);
    check('another shop cannot see or end it', (await call('get', `/team/members/${sales.id}/devices`, as(o2.accessToken))).data.data?.length === 0 && (await call('delete', `/team/members/${sales.id}/devices/${lostPhone.id}`, as(o2.accessToken))).status === 404 && await alive(lostPhone.accessToken));
    check('a device under the wrong person: not found', (await call('delete', `/team/members/${owner.id}/devices/${lostPhone.id}`, as(o.accessToken))).status === 404);
    const end = await call('delete', `/team/members/${sales.id}/devices/${lostPhone.id}`, as(o.accessToken));
    check('the owner signs it out: refused at once, others stay', end.status === 200 && plain(end.data.message) && !(await alive(lostPhone.accessToken)) && (await renew(lostPhone.renewalToken)).status === 401 && await alive(stay.accessToken), end.data);
    check('...again: already signed out, in plain words', ((r: any) => r.status === 404 && plain(r.data.message))(await call('delete', `/team/members/${sales.id}/devices/${lostPhone.id}`, as(o.accessToken))));
    const mine = await call('get', '/auth/devices', as(stay.accessToken));
    check('a person sees their own, with this one marked', mine.data.data?.filter((d: any) => d.thisDevice).map((d: any) => d.id).join() === stay.id, mine.data);
    const spare = await signIn(sales.email);
    check('...and signs one out', (await call('delete', `/auth/devices/${spare.id}`, as(stay.accessToken))).status === 200 && !(await alive(spare.accessToken)));
    check('...but not somebody else\'s', (await call('delete', `/auth/devices/${o.id}`, as(stay.accessToken))).status === 404 && await alive(o.accessToken));
    await wait(400);
    const log = (await call('get', '/team/security-log?limit=100', as(o.accessToken))).data; const said = JSON.stringify(log);
    check('the Security log says all three', /signed SALES person out of a device/.test(said) && /signed out of one of their devices/.test(said) && /was used from two places, so it was ended/.test(said) && !/changed something about the team/.test(said), said.slice(0, 900));

    console.log('\n5. Password changes and people switched off');
    const o3 = await signIn(owner.email), oWeb = cookie(await call('post', '/auth/login', {}, { email: owner.email, password: PW })), NEW = `${PW}-new`;
    const ch = await call('post', '/auth/me/password', as(o.accessToken), { currentPassword: PW, newPassword: NEW });
    const cp = ch.data.data?.pass;
    check('the owner changes the password in the app: this device carries on', ch.status === 200 && !cookie(ch) && await alive(cp?.accessToken) && (await renew(cp?.renewalToken)).status === 200, ch.data);
    check('...every other device and browser ends', !(await alive(o3.accessToken)) && (await renew(o3.renewalToken)).status === 401 && !(await alive(oWeb)));
    const o4 = await signIn(owner.email, phone(), NEW), oo = await call('post', '/auth/me/sign-out-other-devices', as(o4.accessToken));
    check('"sign out other devices": this one carries on, the rest end', await alive(oo.data.data?.pass?.accessToken) && (await renew(oo.data.data.pass.renewalToken)).status === 200 && (await renew(cp.renewalToken)).status === 401, oo.data);
    const oT = as(oo.data.data.pass.accessToken);
    const webNew = await call('post', '/auth/login', {}, { email: owner.email, password: NEW }), oo2 = await call('post', '/auth/me/sign-out-other-devices', { Cookie: `token=${cookie(webNew)}`, Origin: 'http://localhost:5173' });
    check('the same from a browser: still a cookie, no tokens', oo2.status === 200 && !!cookie(oo2) && !oo2.data.data, oo2.data);
    const o5 = await signIn(owner.email, phone(), NEW), O = as(o5.accessToken); void oT;
    const off = await signIn(sales.email);
    await call('patch', `/team/members/${sales.id}/status`, O, { status: 'INACTIVE' });
    check('a person switched off: stops at once and cannot renew', !(await alive(off.accessToken)) && (await renew(off.renewalToken)).status === 401);
    await call('patch', `/team/members/${sales.id}/status`, O, { status: 'ACTIVE' });
    check('...switched on again: the old device does not come back', (await renew(off.renewalToken)).status === 401 && await alive((await signIn(sales.email)).accessToken));
    const none = await call('get', `/team/members/${sales.id}/devices`, O); check('...and only the new one is listed', none.data.data?.length === 1, none.data);

    console.log('\n6. A change sent twice is made once');
    const key = () => crypto.randomUUID(), K = (k: string, h = O) => ({ ...h, 'Idempotency-Key': k });
    const cust = (k: string | null, name: string, h = O) => call('post', '/suppliers', k ? K(k, h) : h, { name });
    const count = (name: string) => prisma.supplier.count({ where: { clientId: C, name } });
    const k1 = key(), s1 = await cust(k1, 'Once Mills'), s2 = await cust(k1, 'Once Mills');
    check('sent twice: one supplier, the same answer', s1.status < 300 && s2.status === s1.status && JSON.stringify(s2.data) === JSON.stringify(s1.data) && (await count('Once Mills')) === 1 && s2.headers['idempotent-replay'] === 'true' && !s1.headers['idempotent-replay'], [s1.status, s1.data, s2.data]);
    const k2 = key(), eight = await Promise.all(Array.from({ length: 8 }, () => cust(k2, 'Once Weavers')));
    check('eight at one moment: made once', (await count('Once Weavers')) === 1 && eight.filter(r => r.status < 300).length >= 1 && eight.every(r => r.status < 300 || (r.status === 409 && r.data.reason === 'still_saving' && plain(r.data.message))), eight.map(r => [r.status, r.data.reason]));
    const reused = await cust(k1, 'Another Mills');
    check('the same key for a different change: refused, nothing made', reused.status === 409 && reused.data.reason === 'key_reused' && plain(reused.data.message) && (await count('Another Mills')) === 0, reused.data);
    const k3 = key(), bad = await cust(k3, ''), good = await cust(k3, 'Fixed Mills');
    check('refused (a name missing), corrected and sent with the same key: saved', bad.status === 400 && good.status < 300 && (await count('Fixed Mills')) === 1, [bad.data, good.data]);
    const mineToo = await cust(k1, 'Once Mills', as((await signIn(owner2.email)).accessToken));
    check('the same key in another shop is another change', mineToo.status < 300 && mineToo.headers['idempotent-replay'] === undefined && (await prisma.supplier.count({ where: { clientId: other.clientId, name: 'Once Mills' } })) === 1, mineToo.data);
    const badKey = await cust('short', 'Bad Key'); check('a key that is not one: refused in plain words', badKey.status === 400 && plain(badKey.data.message) && (await count('Bad Key')) === 0, badKey.data);
    const noKey = await prisma.onceRequest.count({ where: { clientId: C } }); await cust(null, 'Plain One'); await cust(null, 'Plain One Two');
    check('without a key nothing is kept (the website)', noKey === (await prisma.onceRequest.count({ where: { clientId: C } })) && (await count('Plain One')) === 1);
    check('reading with a key is just reading', ((r: any) => r.status === 200 && !r.headers['idempotent-replay'])(await call('get', '/suppliers', K(k1))));
    const kept = await prisma.onceRequest.findFirstOrThrow({ where: { clientId: C, key: k1 } });
    check('the kept answer is not readable in the database', !!kept.answer && !/Once Mills/.test(kept.answer));
    const setRow = (k: string, data: any) => prisma.onceRequest.updateMany({ where: { clientId: C, key: k }, data });
    await setRow(k1, { status: 0, answer: null }); const wait1 = await cust(k1, 'Once Mills');
    check('still being saved: told to wait', wait1.status === 409 && wait1.data.reason === 'still_saving' && !!wait1.headers['retry-after'], wait1.data);
    await setRow(k1, { createdAt: new Date(Date.now() - 180_000) }); const dead = await cust(k1, 'Once Mills');
    check('the server stopped half-way: says check first, never saves again', dead.status === 409 && dead.data.reason === 'save_unknown' && plain(dead.data.message) && (await count('Once Mills')) === 1, dead.data);
    const before = await prisma.auditLog.count({ where: { clientId: C, entityType: 'SUPPLIER' } }); await cust(k2, 'Once Weavers'); await wait(300);
    check('a repeat is not written in the activity list', (await prisma.auditLog.count({ where: { clientId: C, entityType: 'SUPPLIER' } })) === before);

    console.log('\n6b. Stock and orders');
    const held = async () => (await prisma.inventoryStock.findFirst({ where: { clientId: C, variantId: shop.variantId } }))?.quantity ?? 0;
    const move = (k: string | null, quantity: number) => call('post', '/inventory/adjustment', k ? K(k) : O, { variantId: shop.variantId, locationId: shop.locationId, quantity, notes: 'verify' });
    const h0 = await held(), ks = key(), m1 = await move(ks, 10), m2 = await move(ks, 10), m3 = await move(ks, 10);
    check('10 sarees added, sent three times: 10 more, not 30', m1.status < 300 && m2.status === m1.status && m3.status === m1.status && (await held()) === h0 + 10, [m1.status, m1.data, await held(), h0]);
    const kr = key(); await Promise.all(Array.from({ length: 6 }, () => move(kr, 5)));
    check('six at one moment: 5 more, once', (await held()) === h0 + 15, await held());
    const over = key(), no1 = await move(over, -5000); check('more than there is: refused, and the key is free', no1.status >= 400 && no1.status < 500 && (await prisma.onceRequest.count({ where: { clientId: C, key: over } })) === 0, [no1.status, no1.data]);
    const ko = key(), order = () => call('post', '/sales-orders/full', K(ko), { customer: { id: shop.customerId }, locationId: shop.locationId, items: [{ variantId: shop.variantId, quantity: 1 }] });
    const o1 = await order(), o6 = await order();
    check('an order sent twice: one order, the same number', o1.status < 300 && o6.status === o1.status && o6.data.data?.id === o1.data.data?.id && (await prisma.salesOrder.count({ where: { clientId: C } })) === 1, [o1.status, o1.data]);

    console.log('\n6b2. A customer is erased');
    const kn = key(), who = { name: 'Lakshmi Test', phone: `98${String(Date.now()).slice(-8)}` }, make = () => call('post', '/customers', K(kn), who);
    const made = await make(), madeId = made.data.data?.id, keptFor = (k: string) => prisma.onceRequest.findFirst({ where: { clientId: C, key: k } });
    check('a customer made in the app: the answer is kept', made.status < 300 && !!(await keptFor(kn))?.answer, made.data);
    const kd = key(), del = await call('delete', `/customers/${madeId}`, K(kd), { confirm: who.phone.slice(-4) });
    check('erased: no kept answer holds anything, the delete\'s own included', del.status === 200 && (await prisma.onceRequest.count({ where: { clientId: C, answer: { not: null } } })) === 0 && (await keptFor(kd))?.status === 200, [del.status, del.data]);
    const remake = await make();
    check('...and the old save sent again does not bring them back', remake.data.repeated === true && !/Lakshmi/.test(JSON.stringify(remake.data)) && (await prisma.customer.count({ where: { clientId: C, name: 'Lakshmi Test', deletedAt: null } })) === 0, remake.data);

    console.log('\n6c. Answers of every kind (the same code, on a tiny server)');
    const app = express(); let ran = 0, holdOn = Promise.resolve();
    app.use(express.json(), (req: any, _res: any, next: any) => { req.user = { id: sales.id, clientId: C }; next(); }, onceOnly as any);
    app.post('/fails', (_q: any, s: any) => { ran++; s.status(500).json({ success: false, message: 'x' }); });
    app.post('/throws', () => { ran++; throw new Error('x'); });
    app.post('/empty', (_q: any, s: any) => { ran++; s.status(204).end(); });
    app.post('/file', (_q: any, s: any) => { ran++; s.type('application/pdf').send(Buffer.from('%PDF')); });
    app.post('/large', (_q: any, s: any) => { ran++; s.json({ success: true, text: 'x'.repeat(400_000) }); });
    app.post('/slow', async (_q: any, s: any) => { ran++; await holdOn; s.status(201).json({ success: true, made: ran }); });
    app.use((_e: any, _q: any, s: any, _n: any) => s.status(500).json({ success: false, message: 'x' }));
    const srv = app.listen(0), at = `http://127.0.0.1:${(srv.address() as any).port}`;
    const tiny = (path: string, k: string, signal?: AbortSignal) => axios.post(at + path, { a: 1 }, { headers: { 'Idempotency-Key': k }, validateStatus: () => true, signal });
    for (const path of ['/fails', '/throws']) {
      const k = key(); ran = 0; const f1 = await tiny(path, k), f2 = await tiny(path, k);
      check(`the server failed (${path}): a repeat does not run again, it says check first`, f1.status === 500 && f2.status === 409 && f2.data.reason === 'save_unknown' && ran === 1, [f1.status, f2.data, ran]);
    }
    for (const [path, status] of [['/empty', 204], ['/file', 200], ['/large', 200]] as const) {
      const k = key(); ran = 0; const f1 = await tiny(path, k); await wait(60); const f2 = await tiny(path, k);
      check(`${path} sent twice: runs once, answers saved`, f1.status === status && f2.status === status && ran === 1 && (status === 204 || (f2.data.success === true && plain(f2.data.message))), [f2.status, f2.data, ran]);
    }
    { const k = key(); ran = 0; let go = () => {}; holdOn = new Promise<void>(x => { go = x; }); const ctl = new AbortController();
      const gone = tiny('/slow', k, ctl.signal).catch(() => 'cut'); while (!ran) await wait(5); ctl.abort(); const cut = await gone;
      const during = await tiny('/slow', k); go(); await wait(120); const after = await tiny('/slow', k);
      check('the connection was cut in the middle of the save: wait, then its real answer, run once', cut === 'cut' && during.data.reason === 'still_saving' && after.status === 201 && after.data.made === 1 && ran === 1, [cut, during.data, after.data, ran]); }
    srv.close();

    console.log('\n7. The connection drops while it is saving');
    const kc = key(), ctl = new AbortController();
    const going = axios.post(`${BASE}/suppliers`, { name: 'Dropped Mills' }, { headers: K(kc), signal: ctl.signal }).catch(() => null);
    await wait(12); ctl.abort(); await going; await wait(1500);
    const again = await cust(kc, 'Dropped Mills');
    check('the app never heard, and asks again: one supplier, and its answer', again.status < 300 && (await count('Dropped Mills')) === 1, again.data);

    console.log('\n8. Clean-up');
    await setRow(k2, { createdAt: new Date(Date.now() - 3 * 86_400_000) });
    await prisma.appDevice.update({ where: { id: off.id }, data: { endedAt: new Date(Date.now() - 31 * 86_400_000) } });
    await forgetOldRequests(new Date()); await forgetOldDevices(new Date());
    check('old answers and long-ended devices go, the rest stay', (await prisma.onceRequest.count({ where: { clientId: C, key: k2 } })) === 0 && (await prisma.onceRequest.count({ where: { clientId: C, key: k3 } })) === 1 && !(await prisma.appDevice.findUnique({ where: { id: off.id } })) && !!(await prisma.appDevice.findUnique({ where: { id: o5.id } })));
  } finally { await shop.remove(); await other.remove(); }
  check('removing a shop removes its devices and kept answers', (await prisma.appDevice.count({ where: { clientId: C } })) === 0 && (await prisma.onceRequest.count({ where: { clientId: C } })) === 0);
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { console.log(failures.map(f => ` - ${f}`).join('\n')); process.exitCode = 1; }
  await prisma.$disconnect();
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

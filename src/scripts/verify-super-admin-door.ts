/**
 * Super Admin's private door (PLAN-super-admin.md): the signature, everything that must be refused, that the Console's own
 * code answers behind it, who the audit log names, and support opening a shop with a ticket. LOCAL ONLY, on a throwaway shop.
 *   VERIFY_ORIGIN=http://localhost:4046 SUPERADMIN_CONSOLE_KEY=<the server's> npx tsx src/scripts/verify-super-admin-door.ts
 */
import axios from 'axios';
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma';
import { signatureOf } from '../services/super-admin/signing';
import { makeThrowawayShop } from './lib/throwaway-shop';

const ORIGIN = process.env.VERIFY_ORIGIN || 'http://localhost:4046', KEY = process.env.SUPERADMIN_CONSOLE_KEY || '';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/^http:\/\/localhost:\d+$/.test(ORIGIN) || KEY.length < 32) { console.error('Refusing: not a local server, or no key.'); process.exit(2); }

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => { if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} :: ${JSON.stringify(detail)?.slice(0, 300)}`); } };
const S = Date.now().toString(36), EMAIL = `door-${S}@example.com`, NAME = 'Priya రెడ్డి';
type Opt = { key?: string; at?: number; actor?: string; address?: string; headers?: Record<string, string>; sendBody?: string; sendPath?: string };
const call = (method: string, path: string, body?: unknown, o: Opt = {}) => {
  const raw = body === undefined ? '' : JSON.stringify(body), full = `/api/internal/superadmin${path}`;
  const [p = '', query = ''] = full.split(/\?(.*)/s);
  const actor = o.actor ?? `${EMAIL}; name=${encodeURIComponent(NAME)}`, address = o.address ?? '203.0.113.9', timestamp = String(o.at ?? Math.floor(Date.now() / 1000));
  const signature = signatureOf(o.key ?? KEY, { timestamp, method, path: decodeURIComponent(p), query, actor, address, body: Buffer.from(raw) });
  return axios.request({ method, url: `${ORIGIN}${o.sendPath ? `/api/internal/superadmin${o.sendPath}` : full}`, data: o.sendBody ?? (raw || undefined), transformRequest: [d => d], validateStatus: () => true, timeout: 60_000,
    headers: { 'Content-Type': 'application/json', 'X-Console-Timestamp': timestamp, 'X-Console-Actor': actor, 'X-Console-Address': address, 'X-Console-Signature': signature, ...o.headers } });
};
const app = (method: string, path: string, body?: unknown, token?: string) => axios.request({ method, url: `${ORIGIN}/api/v1${path}`, data: body, headers: token ? { Authorization: `Bearer ${token}` } : {}, validateStatus: () => true, timeout: 60_000 });
const cookie = (r: any) => String((r.headers['set-cookie'] ?? []).find((c: string) => c.startsWith('token=')) ?? '').split(';')[0].slice(6);
const secret = () => { const verifier = crypto.randomBytes(32).toString('base64url'); return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }; };

async function main() {
  const shop = await makeThrowawayShop('AdminDoor'), id = shop.clientId;
  try {
    console.log('\n1. The signature');
    check('a signed call is let in', (await call('GET', '/ping')).data?.data?.module === 'inventory');
    check('no signature: refused', (await axios.get(`${ORIGIN}/api/internal/superadmin/ping`, { validateStatus: () => true })).status === 401);
    check('another key: refused', (await call('GET', '/ping', undefined, { key: 'x'.repeat(40) })).status === 401);
    const now = Math.floor(Date.now() / 1000);
    check('two minutes old: refused', (await call('GET', '/ping', undefined, { at: now - 120 })).status === 401);
    check('two minutes ahead: refused', (await call('GET', '/ping', undefined, { at: now + 120 })).status === 401);
    check('the body changed on the way: refused', (await call('PATCH', `/clients/${id}/modules`, { a: 1 }, { sendBody: '{"a":2}' })).status === 401);
    check('the address changed on the way: refused', (await call('GET', '/clients', undefined, { sendPath: '/leads' })).status === 401);
    check('the question changed on the way: refused', (await call('GET', '/leads?status=NEW', undefined, { sendPath: '/leads?status=LOST' })).status === 401);
    check('another person written in: refused', (await call('GET', '/ping', undefined, { headers: { 'X-Console-Actor': 'boss@example.com' } })).status === 401);
    check('nobody named: refused', (await call('GET', '/ping', undefined, { actor: 'nobody' })).status === 401);
    const outside = await call('GET', '/ping', undefined, { headers: { 'CF-Ray': 'abc' } });
    check('through Cloudflare it does not exist', outside.status === 404 && !/console|admin/i.test(outside.data?.message), outside.data);
    check('a body that is not JSON: said plainly', (await call('POST', `/clients/${id}/visit`, undefined, {})).status === 400);

    console.log('\n2. The Console answers behind it');
    const clients = await call('GET', '/clients');
    check('the shops are listed, this one too', clients.status === 200 && clients.data.data?.some((c: any) => c.clientId === id), clients.data);
    for (const p of ['/leads', '/users', '/support-tickets', '/audit-log', '/client-errors', '/offers-health', '/till-health', '/photo-limits', '/boutique-join-requests', `/clients/${id}`, `/clients/${id}/connections`, `/clients/${id}/modules`, `/clients/${id}/deletion-preview`]) { const r = await call('GET', p); if (r.status !== 404) check(`GET ${p}`, r.status === 200, [r.status, r.data]); else console.log(`  --   ${p} is not a Console address`); }
    check('the Console itself still needs its own sign-in', (await app('GET', '/admin/clients')).status === 401);
    check('the signature opens nothing but this door', (await axios.get(`${ORIGIN}/api/v1/admin/clients`, { headers: { 'X-Console-Actor': EMAIL, 'X-Console-Signature': 'x' }, validateStatus: () => true })).status === 401);

    console.log('\n3. What stays out');
    const user = await prisma.user.findFirstOrThrow({ where: { clientId: id } });
    for (const [m, p] of [['GET', '/platform-admins'], ['POST', '/platform-admins'], ['POST', `/users/${user.id}/password/view`], ['GET', `/users/${user.id}/password/view`], ['GET', `/users/${user.id}/PASSWORD/View/`], ['POST', `/clients/${id}/assume`], ['POST', `/clients/${id}/Assume/`], ['GET', '/live'], ['POST', '/sessions/x/end'], ['GET', '/nothing-here']] as const) {
      const r = await call(m, p, m === 'POST' ? {} : undefined);
      check(`${m} ${p.replace(id, ':shop').replace(user.id, ':user')} is not there`, r.status === 404, [r.status, r.data]);
    }

    console.log('\n4. Who did it');
    const mine = await prisma.platformAdmin.findMany({ where: { email: EMAIL } });
    check('the person has one row here, with their own name', mine.length === 1 && mine[0]!.name === NAME, mine.map(m => m.name));
    check('and cannot sign in to the old Console with it', mine[0]?.status === 'INACTIVE');
    const both = `two-${S}@example.com`;
    await Promise.all([1, 2, 3, 4].map(() => call('GET', '/ping', undefined, { actor: both })));
    check('four first requests at once still make one row', await prisma.platformAdmin.count({ where: { email: both } }) === 1);

    console.log('\n5. Support opens the shop');
    const s = secret();
    check('without a secret: refused', (await call('POST', `/clients/${id}/visit`, {})).status === 400);
    check('a shop that is not there: said plainly', (await call('POST', '/clients/no-such-shop-at-all/visit', { challenge: s.challenge })).status === 404);
    const t = await call('POST', `/clients/${id}/visit`, { challenge: s.challenge });
    check('a ticket comes back, and no sign-in', t.status === 200 && typeof t.data?.data?.ticket === 'string' && !t.headers['set-cookie'], t.data);
    check('the ticket is worth nothing at the other app door', (await app('POST', '/auth/open', { ticket: t.data.data.ticket, verifier: s.verifier })).status === 410);
    check('and that try used it up', (await app('POST', '/auth/visit/enter', { ticket: t.data.data.ticket, verifier: s.verifier })).status === 410);
    const s2 = secret(), t2 = (await call('POST', `/clients/${id}/visit`, { challenge: s2.challenge })).data.data.ticket;
    check('with another secret: refused', (await app('POST', '/auth/visit/enter', { ticket: t2, verifier: secret().verifier })).status === 410);
    const s3 = secret(), t3 = (await call('POST', `/clients/${id}/visit`, { challenge: s3.challenge })).data.data.ticket;
    const inside = await app('POST', '/auth/visit/enter', { ticket: t3, verifier: s3.verifier }), token = cookie(inside);
    check('with its own secret: in', inside.status === 200 && !!token && inside.data.data.clientId === id, inside.data);
    check('twice: refused', (await app('POST', '/auth/visit/enter', { ticket: t3, verifier: s3.verifier })).status === 410);
    const session = await app('GET', '/auth/session', undefined, token);
    check('the shop opens, and only Inventory', session.status === 200 && session.data.client?.id === id && JSON.stringify(session.data.apps) === '["inventory"]', session.data);
    const open = await prisma.platformAdminSession.findMany({ where: { clientId: id, endedAt: null } });
    check('the shop\'s record shows one visit going on', open.length === 1 && open[0]!.id === inside.data.data.sessionId, open);
    const logged = await prisma.platformAdminAction.findFirst({ where: { action: 'ASSUME_CLIENT', targetId: id }, orderBy: { createdAt: 'desc' } });
    check('the audit log names the person and their own address', logged?.adminEmail === EMAIL && logged?.ipAddress === '203.0.113.9', logged);
    const s4 = secret(), t4 = (await call('POST', `/clients/${id}/visit`, { challenge: s4.challenge })).data.data.ticket;
    check('opening again ends the visit before it', (await app('GET', '/auth/session', undefined, token)).status === 401);
    const again = cookie(await app('POST', '/auth/visit/enter', { ticket: t4, verifier: s4.verifier }));
    check('leaving works', (await app('POST', '/auth/visit/leave', {}, again)).status === 200);
    check('and that sign-in is finished', (await app('GET', '/auth/session', undefined, again)).status === 401);
    check('with no visit left open', await prisma.platformAdminSession.count({ where: { clientId: id, endedAt: null } }) === 0);
  } finally {
    const admins = await prisma.platformAdmin.findMany({ where: { email: { in: [EMAIL, `two-${S}@example.com`] } }, select: { id: true } });
    await prisma.platformAdminSession.deleteMany({ where: { platformAdminId: { in: admins.map(a => a.id) } } });
    await prisma.platformAdmin.deleteMany({ where: { id: { in: admins.map(a => a.id) } } }).catch(e => console.log('left an admin row:', e.message));
    await shop.remove();
  }
  console.log(`\n${passed} ok, ${failures.length} failed`); failures.forEach(f => console.log(`  - ${f}`));
  process.exitCode = failures.length ? 1 : 0;
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

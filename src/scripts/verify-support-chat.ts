/**
 * Support messages sent straight to the open screens (24 Dec 2026): who hears them, how fast, and never twice.
 * Over the real routes of a LOCAL server, on throwaway shops.
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-support-chat.ts
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
const BASE = new URL(process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1');
if (!/localhost|127\.0\.0\.1/.test(BASE.hostname)) { console.error('Refusing: not a local server.'); process.exit(2); }
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => { if (ok) { passed++; console.log(`  ok   ${name}`); } else { failed++; console.log(`  FAIL ${name} -- ${JSON.stringify(detail)}`); } };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Line = { news: any[]; ready: any; status: number; ended: boolean; close: () => void };
const open = (path: string, cookie: string) => new Promise<Line>(resolve => {
  const line: Line = { news: [], ready: null, status: 0, ended: false, close: () => req.destroy() };
  const req = http.get({ hostname: BASE.hostname, port: BASE.port, path: BASE.pathname + path, headers: { Cookie: cookie } }, res => {
    line.status = res.statusCode ?? 0;
    let buf = '';
    res.setEncoding('utf8');
    res.on('end', () => { line.ended = true; });
    res.on('data', chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const block = buf.slice(0, i), event = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
        if (event === 'support') line.news.push({ ...JSON.parse(data!), at: Date.now() });
        if (event === 'ready') line.ready = JSON.parse(data!);
      }
    });
    resolve(line);
  });
  req.on('error', () => { line.ended = true; resolve(line); });
});
const call = async (method: string, path: string, cookie: string, body?: unknown) => {
  const r = await fetch(BASE.href.replace(/\/$/, '') + path, { method, headers: { Cookie: cookie, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, data: ((await r.json().catch(() => ({}))) as any).data };
};

async function main() {
  const shops: string[] = [];
  const admin = await prisma.platformAdmin.create({ data: { name: 'Support Tester', email: `sc-${Date.now()}@example.invalid`, password: await AuthService.hashPassword(crypto.randomUUID()), status: 'ACTIVE' } as any });
  const lines: Line[] = [];
  try {
    const A = await makeThrowawayShop('ScA'), B = await makeThrowawayShop('ScB'); shops.push(A.clientId, B.clientId);
    const person = async (clientId: string, role: string) => {
      const u = await prisma.user.findFirstOrThrow({ where: { clientId, roles: { some: { role: { name: role } } } } });
      return { id: u.id, cookie: `token=${AuthService.generateToken({ userId: u.id, clientId, sessionVersion: (u as any).sessionVersion } as any)}` };
    };
    const owner = await person(A.clientId, 'SUPER_ADMIN'), sales = await person(A.clientId, 'SALES'), stock = await person(A.clientId, 'WAREHOUSE'), other = await person(B.clientId, 'SUPER_ADMIN');
    const console_ = `platform_admin_token=${AuthService.generatePlatformAdminToken({ platformAdminId: admin.id, sessionVersion: (admin as any).sessionVersion })}`;
    const [lo, ls, lw, lx, lc] = await Promise.all([open('/live', owner.cookie), open('/live', sales.cookie), open('/live', stock.cookie), open('/live', other.cookie), open('/admin/live', console_)]);
    lines.push(lo, ls, lw, lx, lc);
    await sleep(400);
    check('every line opens and says it brings support messages', lines.every(l => l.status === 200 && l.ready?.support === true), lines.map(l => [l.status, l.ready]));
    check('the Console line refuses a shop person and nobody', (await open('/admin/live', owner.cookie)).status === 401 && (await open('/admin/live', '')).status === 401);

    const t = await call('POST', '/support-tickets', sales.cookie, { subject: 'Labels', description: 'How do I print?' });
    await sleep(300);
    check('a new ticket reaches the Console, its writer and the owner', [lc, ls, lo].every(l => l.news.length === 1 && l.news[0].message?.body === 'How do I print?'), [lc, ls, lo].map(l => l.news));
    check('...not a colleague without the right to see it, nor another shop', !lw.news.length && !lx.news.length, [lw.news, lx.news]);

    const id = crypto.randomUUID(), sent = Date.now();
    const r = await call('POST', `/admin/support-tickets/${t.data.id}/messages`, console_, { id, body: 'Open Products.' });
    await sleep(300);
    check('our answer keeps the id the screen gave it', r.status === 201 && r.data.id === id, r);
    check('...and is on the shop\'s line within 250 ms', !!ls.news[1] && ls.news[1].message.id === id && ls.news[1].at - sent < 250, ls.news[1]?.at - sent);
    const again = await call('POST', `/admin/support-tickets/${t.data.id}/messages`, console_, { id, body: 'Open Products.' });
    await sleep(300);
    check('sent again with the same id: same message, saved once, told once', again.status === 201 && again.data.id === id && await prisma.supportTicketMessage.count({ where: { ticketId: t.data.id } }) === 2 && ls.news.length === 2, [again, ls.news.length]);
    const t2 = await call('POST', '/support-tickets', other.cookie, { subject: 'Ours', description: 'Private' });
    const steal = await call('POST', `/support-tickets/${t2.data.id}/messages`, other.cookie, { id, body: 'x' });
    check('an id already used in another ticket gives nothing away', steal.status === 404 && !steal.data, steal);
    check('a bad id and an empty message are refused', (await call('POST', `/support-tickets/${t.data.id}/messages`, sales.cookie, { id: 'x', body: 'a' })).status === 400 && (await call('POST', `/support-tickets/${t.data.id}/messages`, sales.cookie, { body: '   ' })).status === 400);
    check('a message without an id still works (an app not refreshed yet)', (await call('POST', `/support-tickets/${t.data.id}/messages`, sales.cookie, { body: 'Thank you' })).status === 201);
    await sleep(300);
    check('the first shop heard nothing of the second shop\'s ticket; the Console did', [lo, ls, lw].every(l => l.news.every(n => n.ticketId === t.data.id)) && lc.news.some(n => n.ticketId === t2.data.id));

    const seen = ls.news.length;
    await call('PATCH', `/admin/support-tickets/${t.data.id}`, console_, { status: 'RESOLVED' });
    await sleep(200);
    check('a changed status arrives too', ls.news[seen]?.status === 'RESOLVED', ls.news[seen]);
    await call('POST', `/support-tickets/${t.data.id}/messages`, sales.cookie, { body: 'Not solved' });
    await sleep(200);
    check('the shop writing again opens it again', ls.news[seen + 1]?.status === 'OPEN', ls.news[seen + 1]);

    // Another server saved it (a deploy: two run for a minute): only ids travel, this server reads the message.
    const long = 'Long. '.repeat(3000);
    const m = await prisma.supportTicketMessage.create({ data: { ticketId: t.data.id, authorType: 'PLATFORM_ADMIN', authorName: 'Other server', body: long } });
    const n = ls.news.length;
    await prisma.$executeRaw`SELECT pg_notify('inventory_live', ${JSON.stringify({ c: A.clientId, t: 'support', about: { ticket: t.data.id, message: m.id, from: 'other' } })})`;
    await sleep(500);
    check('saved by another server, 18,000 letters long: arrives whole, once', ls.news.length === n + 1 && ls.news[n].message.body === long, ls.news.length - n);

    await call('POST', '/auth/logout', sales.cookie);
    await prisma.user.update({ where: { id: sales.id }, data: { status: 'INACTIVE' } as any });
    await sleep(31_000); // the server remembers who somebody is for up to 30 seconds
    const before = ls.news.length, cBefore = lc.news.length;
    await call('POST', `/admin/support-tickets/${t.data.id}/messages`, console_, { body: 'Are you there?' });
    await sleep(400);
    check('switched off or signed out: hears nothing more and the line is closed', ls.news.length === before && ls.ended, [ls.news.length - before, ls.ended]);
    check('...while the owner still hears it', lo.news.at(-1)?.message?.body === 'Are you there?' && lc.news.length === cBefore + 1);
    await prisma.platformAdmin.update({ where: { id: admin.id }, data: { sessionVersion: { increment: 1 } } as any });
    const c = lc.news.length;
    await call('POST', `/support-tickets/${t.data.id}/messages`, owner.cookie, { body: 'Yes' });
    await sleep(300);
    check('a Console person signed out elsewhere: the same, at once', lc.news.length === c && lc.ended, lc.ended);
  } finally {
    lines.forEach(l => l.close());
    for (const s of shops) { await prisma.supportTicket.deleteMany({ where: { clientId: s } }); await removeShop(s); }
    await prisma.platformAdmin.delete({ where: { id: admin.id } });
  }
  console.log(`${passed} ok, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

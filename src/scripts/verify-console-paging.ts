/**
 * The Console's lists come one page at a time (30 Dec 2026): every page together is the whole list, nothing twice and
 * nothing missing; counts, search and filters are right; and without a page each list answers as the old Console expects.
 * Reads the local server's own data, plus three errors, a ticket and an activity row of a throwaway shop. LOCAL ONLY.
 *   VERIFY_ORIGIN=http://localhost:4046 SUPERADMIN_CONSOLE_KEY=<the server's> npx tsx src/scripts/verify-console-paging.ts
 */
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { signatureOf } from '../services/super-admin/signing';
import { makeThrowawayShop } from './lib/throwaway-shop';

const ORIGIN = process.env.VERIFY_ORIGIN || 'http://localhost:4046', KEY = process.env.SUPERADMIN_CONSOLE_KEY || '';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/^http:\/\/localhost:\d+$/.test(ORIGIN) || KEY.length < 32) { console.error('Refusing: not a local server, or no key.'); process.exit(2); }

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => { if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} :: ${JSON.stringify(detail)?.slice(0, 300)}`); } };
const get = async (path: string) => {
  const [p = '', query = ''] = `/api/internal/superadmin${path}`.split(/\?(.*)/s);
  const timestamp = String(Math.floor(Date.now() / 1000)), actor = 'paging@example.com; name=Paging', address = '203.0.113.9';
  const signature = signatureOf(KEY, { timestamp, method: 'GET', path: decodeURIComponent(p), query, actor, address, body: Buffer.from('') });
  return axios.get(`${ORIGIN}${p}${query ? `?${query}` : ''}`, { validateStatus: () => true, timeout: 60_000, headers: { 'X-Console-Timestamp': timestamp, 'X-Console-Actor': actor, 'X-Console-Address': address, 'X-Console-Signature': signature } });
};
const keyOf = (row: any) => row.id ?? (row.title !== undefined ? JSON.stringify([row.clientId, row.source, row.title]) : row.clientId);
const LISTS = { 'audit-log': 'data', 'client-errors': 'data', 'support-tickets': 'data', 'tryon-failures': 'rows', 'offers-health': 'clients', 'till-health': 'clients', 'stock-health': 'data', 'crm-clients': 'data', 'photo-limits': 'shops' } as const;

async function main() {
  const shop = await makeThrowawayShop('Paging'), id = shop.clientId, word = `paging${Date.now().toString(36)}`;
  try {
    const user = await prisma.user.findFirstOrThrow({ where: { clientId: id } });
    for (const at of [3, 2, 1]) await prisma.clientErrorLog.create({ data: { clientId: id, source: 'BACKEND', message: `${word} broke`, route: `/r${at}`, createdAt: new Date(Date.now() - at * 60_000) } });
    await prisma.clientErrorLog.create({ data: { clientId: id, source: 'FRONTEND', message: `${word} on the screen` } });
    await prisma.supportTicket.create({ data: { clientId: id, createdByUserId: user.id, createdByName: user.name, createdByEmail: user.email, subject: `${word} help` } });
    await prisma.auditLog.create({ data: { clientId: id, userId: user.id, action: 'CREATED', entityType: 'PRODUCT', entityId: 'x' } });

    for (const [list, shape] of Object.entries(LISTS)) {
      const whole = await get(`/${list}`), old = whole.data?.data;
      check(`${list}: without a page it answers as before`, whole.status === 200 && !whole.data.meta && Array.isArray(shape === 'data' ? old : old?.[shape]), whole.data);
      const first = await get(`/${list}?page=1&pageSize=7`), meta = first.data?.meta;
      check(`${list}: a page says where it is`, first.status === 200 && Array.isArray(first.data.data) && first.data.data.length <= 7 && meta?.page === 1 && meta.totalPages === Math.max(1, Math.ceil(meta.total / 7)), first.data);
      const pages = await Promise.all(Array.from({ length: Math.min(meta.totalPages, 6) }, (_, i) => get(`/${list}?page=${i + 1}&pageSize=7`)));
      const keys = pages.flatMap(p => p.data.data.map(keyOf));
      check(`${list}: no row twice over ${pages.length} pages, none missing`, new Set(keys).size === keys.length && keys.length === Math.min(meta.total, 42), [keys.length, new Set(keys).size, meta.total]);
      const beyond = await get(`/${list}?page=9999&pageSize=7`);
      check(`${list}: past the end gives the last page`, beyond.data?.meta?.page === beyond.data?.meta?.totalPages && (meta.total === 0 || beyond.data.data.length > 0), beyond.data?.meta);
      check(`${list}: nobody called that gives an empty page, not an error`, (await get(`/${list}?page=1&q=zzqqxx`)).data?.meta?.total === 0);
    }

    const errors = (await get(`/client-errors?page=1&q=${word}`)).data;
    const broke = errors.data.find((e: any) => e.source === 'BACKEND');
    check('errors: the same one three times is one line, newest first', errors.meta.total === 2 && broke?.times === 3 && broke.examples.length === 3 && broke.examples[0].route === '/r1', errors);
    check('errors: counted by where they happened', errors.meta.counts.BACKEND === 1 && errors.meta.counts.FRONTEND === 1);
    check('errors: only the screen when asked', (await get(`/client-errors?page=1&q=${word}&show=FRONTEND`)).data.data.length === 1);
    const byShop = (await get(`/client-errors?page=1&q=${encodeURIComponent(broke.shopName)}`)).data;
    check('errors: found by the shop name, which is on the row', byShop.meta.total === 2 && /Paging/.test(broke.shopName), byShop.meta);

    const ticket = (await get(`/support-tickets?page=1&q=${word}`)).data;
    check('support: found by its words, waiting for us', ticket.meta.total === 1 && ticket.meta.counts.going === 1 && ticket.data[0].shopName, ticket);
    check('support: not among the done ones', (await get(`/support-tickets?page=1&q=${word}&show=done`)).data.meta.total === 0);

    const activity = (await get(`/audit-log?page=1&q=${encodeURIComponent(broke.shopName)}`)).data;
    check('activity: found by shop, said in words', activity.data.some((e: any) => e.title.includes('added a product')), activity);
    check('activity: found by what was done', (await get('/audit-log?page=1&q=added%20a%20product&show=shops')).data.data.every((e: any) => e.title.includes('added a product')));
    check('activity: our team only', (await get('/audit-log?page=1&show=ours&pageSize=50')).data.data.every((e: any) => e.type !== 'USER_ACTIVITY'));
    check('activity: passwords only', (await get('/audit-log?page=1&show=passwords&pageSize=50')).data.data.every((e: any) => /PASSWORD/.test(e.action)));
    const times = (await get('/audit-log?page=1&pageSize=50')).data.data.map((e: any) => +new Date(e.timestamp));
    check('activity: newest first across all three tables', times.every((t: number, i: number) => !i || times[i - 1] >= t));
    check('activity: a quote or a percent sign in the search is only text', (await get(`/audit-log?page=1&q=${encodeURIComponent(`%_'"\\`).replace(/'/g, '%27')}`)).data.meta.total === 0);
    for (const bad of ['page=0', 'page=x', 'page=1&pageSize=5000']) check(`a page that makes no sense (${bad}) is refused in words`, (await get(`/audit-log?${bad}`)).status === 400);
  } finally {
    await shop.remove();
    await prisma.clientErrorLog.deleteMany({ where: { clientId: id } });
    await prisma.supportTicket.deleteMany({ where: { clientId: id } });
    await prisma.auditLog.deleteMany({ where: { clientId: id } });
  }
  console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join('; ')}` : ''}`);
}
main().catch(e => { console.error(e); failures.push(String(e)); }).finally(async () => { await prisma.$disconnect(); process.exit(failures.length ? 1 : 0); });

/**
 * CRM READS INVENTORY ONLY THROUGH APIs (22 Dec 2026, D:\villy\crm\PLAN-api-only.md). Every new read route answers
 * exactly what CRM read straight from this database before, field for field:
 *   A  /rows/:table, paged in small pages, against a direct read with CRM's own select, for all eleven tables;
 *      by ids: rows, plus `gone` for another shop's ids, deleted ones and made-up ones
 *   B  /team against CRM's own SQL (everyone, active or not, owner = active SUPER_ADMIN or '*')
 *   C  /stores/:id/pieces, /pieces, /customers/hearts against CRM's own SQL
 *   D  refused: another shop's token, a shop without CRM, an unknown table, users (by name through /team), a wrong
 *      order, a bad cursor, more than 200 ids, no phone
 * READ ONLY on the shared test shop verify-suites-tenant (every kind of row is there); nothing is written.
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 \
 *   CRM_KEY_DIR=dev-keys/test-crm-keys npx tsx src/scripts/verify-crm-api-reads.ts
 */
import fs from 'node:fs';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { TABLES } from '../services/crm-reads/rows';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
const SHOP = process.env.CRM_READS_SHOP || 'verify-suites-tenant';
const privateKey = fs.readFileSync(`${process.env.CRM_KEY_DIR || 'dev-keys/test-crm-keys'}/private.pem`, 'utf8');
const token = (claims: Record<string, unknown> = {}) => jwt.sign({ sub: 'scaleezy-crm-test', scope: ['modules:crm'], ...claims }, privateKey,
  { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-crm-test', keyid: 'test-1', expiresIn: '10m' });
const call = (path: string, claims: Record<string, unknown> = { clientId: SHOP }) =>
  axios.get(`${BASE}/internal/modules/crm${path}`, { headers: { Authorization: `Bearer ${token(claims)}` }, validateStatus: () => true, timeout: 120_000 });
const at = (path: string) => `/shops/${SHOP}${path}`;

let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 600)}`}`);
};
const brief = (r: any) => `${r.status} ${JSON.stringify(r.data).slice(0, 300)}`;
const json = (x: unknown) => JSON.parse(JSON.stringify(x));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const firstDiff = (a: any[], b: any[]) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if (!same(a[i], b[i])) return { i, api: a[i], db: b[i] }; return null; };

async function main() {
  const otherShop = (await prisma.moduleSubscription.findFirst({ where: { module: 'crm', clientId: { not: SHOP } }, select: { clientId: true } }))?.clientId;

  console.log('A  rows, paged, against a direct read with CRM\'s select');
  for (const [table, spec] of Object.entries(TABLES)) {
    const by = spec.by[0];
    const direct: any[] = await (prisma as any)[spec.model].findMany({
      where: { clientId: SHOP, ...(spec.notDeleted ? { deletedAt: null } : {}) }, orderBy: [{ [by]: 'asc' }, { id: 'asc' }], ...spec.args
    });
    const want = json(spec.after ? await spec.after(SHOP, direct) : direct);
    const got: any[] = []; let after = ''; let pages = 0; let failed: string | null = null;
    while (pages < 100) {
      const r = await call(at(`/rows/${table}?by=${by}&limit=97${after ? `&after=${encodeURIComponent(after)}` : ''}`));
      if (r.status !== 200) { failed = brief(r); break; }
      got.push(...r.data.data.rows); pages++;
      if (!r.data.data.next) break;
      after = r.data.data.next;
    }
    check(`${table}: ${want.length} rows over ${pages} page(s), field for field`, !failed && same(got, want), failed ?? firstDiff(got, want));
  }

  console.log('A  rows by id');
  const someBills = await prisma.salesOrder.findMany({ where: { clientId: SHOP, deletedAt: null }, take: 3, select: { id: true } });
  const deletedBill = await prisma.salesOrder.findFirst({ where: { clientId: SHOP, deletedAt: { not: null } }, select: { id: true } });
  const foreign = await prisma.salesOrder.findFirst({ where: { clientId: { not: SHOP } }, select: { id: true } });
  const ids = [...someBills.map(b => b.id), ...(deletedBill ? [deletedBill.id] : []), ...(foreign ? [foreign.id] : []), 'not-a-real-id'];
  const r1 = await call(at(`/rows/sales_orders?ids=${ids.join(',')}`));
  const direct1 = json(await prisma.salesOrder.findMany({ where: { clientId: SHOP, deletedAt: null, id: { in: ids } }, ...TABLES.sales_orders.args }));
  const sortById = (xs: any[]) => [...xs].sort((a, b) => (a.id < b.id ? -1 : 1));
  check('sales_orders by ids: the same rows as a direct read', r1.status === 200 && same(sortById(r1.data.data.rows), sortById(direct1)), brief(r1));
  const gone = new Set(r1.data?.data?.gone ?? []);
  check('gone: the made-up id', gone.has('not-a-real-id'));
  check(deletedBill ? 'gone: a deleted bill' : '(no deleted bill here to test)', !deletedBill || gone.has(deletedBill.id));
  check(foreign ? 'gone: another shop\'s bill (never shown)' : '(no other shop to test)', !foreign || (gone.has(foreign.id) && !r1.data.data.rows.some((r: any) => r.id === foreign.id)));
  const delCust = await prisma.customer.findFirst({ where: { clientId: SHOP, deletedAt: { not: null } }, select: { id: true, deletedAt: true } });
  const liveCust = await prisma.customer.findFirst({ where: { clientId: SHOP, deletedAt: null }, select: { id: true } });
  const foreignCust = await prisma.customer.findFirst({ where: { clientId: { not: SHOP }, deletedAt: { not: null } }, select: { id: true } });
  if (delCust && liveCust) {
    const rc = await call(at(`/rows/customers?ids=${[liveCust.id, delCust.id, ...(foreignCust ? [foreignCust.id] : []), 'not-a-real-id'].join(',')}`));
    const d = rc.data?.data?.deleted ?? {};
    check('customers by ids: a deleted one is gone, with when it was deleted', rc.status === 200 && rc.data.data.gone.includes(delCust.id) && d[delCust.id] === delCust.deletedAt!.toISOString(), brief(rc));
    check('deleted names only this shop\'s soft-deleted ids (not made-up, not another shop\'s, not live ones)', Object.keys(d).length === 1 && !(liveCust.id in d), d);
  } else check('(no deleted customer here to test)', true);
  const pts = await prisma.loyaltyEntry.findMany({ where: { clientId: SHOP, salesOrderId: { not: null } }, take: 2, select: { id: true, salesOrderId: true } });
  if (pts.length) {
    const r2 = await call(at(`/rows/loyalty_entries?ids=${pts.map(p => p.id).join(',')}`));
    const nums = await prisma.salesOrder.findMany({ where: { id: { in: pts.map(p => p.salesOrderId!) } }, select: { id: true, orderNumber: true } });
    const ok = r2.status === 200 && r2.data.data.rows.every((row: any) => row.orderNumber === nums.find(n => n.id === row.salesOrderId)?.orderNumber && 'returnNumber' in row);
    check('loyalty entries carry their bill number (and returnNumber)', ok, brief(r2));
  }

  console.log('B  team');
  const rt = await call(at('/team'));
  const users = await prisma.$queryRaw<{ id: string; name: string | null; status: string }[]>`SELECT id, name, status::text AS status FROM users WHERE client_id = ${SHOP}`;
  const owners = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
      LEFT JOIN role_permissions rp ON rp.role_id = r.id LEFT JOIN permissions p ON p.id = rp.permission_id
     WHERE u.client_id = ${SHOP} AND u.status = 'ACTIVE' AND (r.name = 'SUPER_ADMIN' OR p.key = '*')`;
  const people = rt.data?.data?.people ?? [];
  check(`everyone (${users.length}), active or not`, rt.status === 200 && people.length === users.length && users.every(u => people.some((p: any) => p.id === u.id && p.active === (u.status === 'ACTIVE'))), brief(rt));
  check(`owners (${owners.length}) marked, nobody else`, people.filter((p: any) => p.owner).map((p: any) => p.id).sort().join() === owners.map(o => o.id).sort().join(), people.filter((p: any) => p.owner));

  console.log('C  Shop floor');
  const store = (await prisma.$queryRaw<{ location_id: string; n: number }[]>`
    SELECT s.location_id, COUNT(*)::int AS n FROM inventory_stocks s JOIN inventory_product_variants v ON v.id = s.variant_id
      JOIN inventory_products p ON p.id = v.product_id
     WHERE p.client_id = ${SHOP} AND s.quantity - COALESCE(s.reserved_qty, 0) > 0 AND p.trashed_at IS NULL AND COALESCE(p.is_service, false) = false
     GROUP BY s.location_id ORDER BY n DESC LIMIT 1`)[0];
  if (store) {
    const rp = await call(at(`/stores/${store.location_id}/pieces`));
    const pieces = rp.data?.data?.pieces ?? [];
    check(`pieces in stock in the store: ${store.n}`, rp.status === 200 && pieces.length === store.n, brief(rp));
    const priced = (await prisma.$queryRaw<{ variant_id: string; price: unknown; here: number }[]>`
      SELECT v.id AS variant_id, COALESCE(v.selling_price, p.base_price) * CASE p.sold_by WHEN 'METRE' THEN 100 WHEN 'KILOGRAM' THEN 1000 ELSE 1 END AS price,
             (s.quantity - COALESCE(s.reserved_qty, 0))::int AS here
        FROM inventory_stocks s JOIN inventory_product_variants v ON v.id = s.variant_id JOIN inventory_products p ON p.id = v.product_id
       WHERE p.client_id = ${SHOP} AND s.location_id = ${store.location_id} AND s.quantity - COALESCE(s.reserved_qty, 0) > 0
         AND p.trashed_at IS NULL AND COALESCE(p.is_service, false) = false`);
    const byV = new Map(priced.map(x => [x.variant_id, x]));
    check('each price (as CRM works it) and "here" match', pieces.every((p: any) => { const d = byV.get(p.variantId); return d && String(d.price) === p.price && Number(d.here) === p.here; }), pieces[0]);
    check('each piece has its photos list and flags', pieces.every((p: any) => Array.isArray(p.photos) && typeof p.newIn === 'boolean' && typeof p.hearted === 'boolean' && 'productCode' in p && 'soldBy' in p));
    const pick = pieces.slice(0, 3).map((p: any) => p.variantId);
    const rb = await call(at(`/pieces?variantIds=${pick.join(',')}`));
    check('pieces by id: the same pieces, any store', rb.status === 200 && rb.data.data.pieces.length === pick.length && pick.every((v: string) => rb.data.data.pieces.some((x: any) => x.variantId === v)), brief(rb));
  } else check('(no store with stock here to test)', true);
  const liker = (await prisma.$queryRaw<{ phone: string }[]>`SELECT phone FROM shop_product_views WHERE client_id = ${SHOP} AND liked_at > now() - interval '90 days' AND phone IS NOT NULL LIMIT 1`)[0];
  if (liker) {
    const key = liker.phone.replace(/\D/g, '').slice(-10);
    const want = await prisma.$queryRaw<{ product_id: string }[]>`SELECT DISTINCT product_id FROM shop_product_views WHERE client_id = ${SHOP} AND liked_at IS NOT NULL AND liked_at > now() - interval '90 days' AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ${key}`;
    const rh = await call(at(`/customers/hearts?phone=${encodeURIComponent('+91 ' + key)}&days=90`));
    check(`hearts: ${want.length} liked in 90 days`, rh.status === 200 && rh.data.data.count === want.length && same([...rh.data.data.productIds].sort(), want.map(w => w.product_id).sort()), brief(rh));
  } else check('(nobody liked anything lately here)', true);

  console.log('D  refused');
  if (otherShop) {
    const r = await call(at('/rows/customers?limit=1'), { clientId: otherShop });
    check('a token for another shop: 403', r.status === 403, brief(r));
  }
  const noCrm = await call('/shops/no-such-shop-xyz/rows/customers?limit=1', {});
  check('a shop without CRM: 404', noCrm.status === 404, brief(noCrm));
  const cases: [string, string, number, RegExp][] = [
    ['an unknown table', '/rows/inventory_products?limit=1', 404, /No such table/],
    ['users (names come from /team)', '/rows/users?ids=x', 404, /No such table/],
    ['a wrong order for the table', '/rows/customers?by=lastAt', 400, /read in order of updatedAt/],
    ['a bad cursor', '/rows/customers?after=yesterday', 400, /ISO time/],
    ['limit 0', '/rows/customers?limit=0', 400, /1 to 500/],
    ['no ids given', '/rows/customers?ids=', 400, /ids to read/],
    ['more than 200 ids', `/rows/customers?ids=${Array.from({ length: 201 }, (_, i) => `x${i}`).join(',')}`, 400, /200/],
    ['hearts with no phone', '/customers/hearts?phone=12', 400, /phone/],
    ['pieces with nothing asked', '/pieces', 400, /variantIds or productIds/],
    ['a store of another shop', '/stores/not-a-store/pieces', 400, /not in this shop/]
  ];
  for (const [name, path, status, says] of cases) {
    const r = await call(at(path));
    check(`${name}: ${status}, in words`, r.status === status && says.test(r.data?.message ?? ''), brief(r));
  }
  const capped = await call(at('/rows/loyalty_entries?limit=9999'));
  check('limit above 500 reads 500 at most', capped.status === 200 && capped.data.data.rows.length <= 500, brief(capped));

  await prisma.$disconnect();
  console.log(`\n${good} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

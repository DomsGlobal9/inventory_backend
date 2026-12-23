/**
 * A shop chooses its apps on the public form, and "Make their shop" makes exactly that (23 Dec 2026).
 * Real server (TEST_API_URL), LOCAL database only. Makes a few shops and leads, and removes them all.
 */
import { prisma } from '../lib/prisma';
import { removeShop } from './lib/throwaway-shop';
import { AuthService } from '../services/auth.service';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(1); }
const BASE = process.env.TEST_API_URL || 'http://localhost:4036/api/v1';
let bad = 0, n = 0; const ok = (name: string, v: unknown, d: unknown = '') => { n++; if (!v) bad++; console.log(`${v ? 'ok  ' : 'FAIL'} ${name}${v ? '' : ` -- ${JSON.stringify(d)}`}`); };
const S = Date.now().toString(36), mail = (t: string) => `apps-${t}-${S}@example.invalid`;
const made: string[] = []; let cookie = '';
const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) as any }; };
const lead = async (tag: string, extra: object = {}, phone = '9848022338') => {
  const r = await call('POST', '/leads', { companyName: `Apps ${tag} ${S}`, contactName: 'Lakshmi', email: mail(tag), phone, ...extra });
  return { r, row: await prisma.signupLead.findFirst({ where: { email: mail(tag) }, orderBy: { createdAt: 'desc' } }) };
};
const make = async (id: string, body: object = {}) => { const r = await call('POST', `/admin/leads/${id}/convert`, body); if (r.json?.data?.clientId) made.push(r.json.data.clientId); return r; };
const onOf = async (c: string) => (await prisma.clientModule.findMany({ where: { clientId: c, on: true } })).map(m => m.module).sort().join();
const sellsOf = async (c: string) => (await prisma.clientSettings.findUnique({ where: { clientId: c } }) as any)?.sells ?? null;

(async () => {
  const admin = await prisma.platformAdmin.findFirstOrThrow();
  cookie = `platform_admin_token=${(AuthService as any).generatePlatformToken ? (AuthService as any).generatePlatformToken(admin) : process.env.CONSOLE_TOKEN}`;
  if (process.env.CONSOLE_TOKEN) cookie = `platform_admin_token=${process.env.CONSOLE_TOKEN}`;

  // ── The form
  const old = await lead('old'); ok('an old page without the new boxes still works', old.r.status === 201 && old.row?.modules.length === 0 && old.row?.sells === null, old.r.json);
  const all = await lead('all', { modules: ['inventory', 'pos', 'crm'], sells: 'BOTH' }); ok('three apps and what they sell are kept', all.row?.modules.join() === 'inventory,pos,crm' && all.row?.sells === 'BOTH', all.row);
  const odd = await lead('odd', { modules: ['POS', 'pos', 'boutique', 'spaceship', 7, null], sells: 'ROCKETS' }); ok('unknown and repeated names, and Boutique (not ours to offer), are left out, the enquiry is kept', odd.r.status === 201 && odd.row?.modules.join() === 'pos' && odd.row?.sells === null, odd.row);
  const shape = await lead('shape', { modules: 'inventory', sells: { a: 1 } }); ok('a wrong shape is not an error', shape.r.status === 201 && shape.row?.modules.length === 0, shape.r.json);
  const log = await lead('log', { modules: ['logistics'], sells: 'READY_MADE' }); ok('couriers bring Inventory', log.row?.modules.join() === 'inventory,logistics' && log.row?.sells === 'READY_MADE', log.row);
  const crm = await lead('crm', { modules: ['crm'], sells: 'BOTH' }); ok('no Inventory: what they sell is not kept', crm.row?.modules.join() === 'crm' && crm.row?.sells === null, crm.row);
  ok('the public answer never shows the stored row', JSON.stringify(Object.keys(all.r.json?.data ?? {})) === '["id"]', all.r.json);
  const list = await call('GET', `/admin/leads?search=${encodeURIComponent(mail('all'))}`); ok('Leads shows what they asked for', list.json?.data?.[0]?.modules?.join() === 'inventory,pos,crm', list.json);

  // ── Making the shop
  const noSells = await make(old.row!.id); ok('nobody chose: refused in plain words, nothing made', noSells.status === 400 && /what the shop sells/i.test(noSells.json?.message ?? ''), noSells);
  ok('the lead is still waiting after a refusal', (await prisma.signupLead.findUnique({ where: { id: old.row!.id } }))?.status === 'NEW');
  const none = await make(old.row!.id, { modules: [] }); ok('no app at all is refused', none.status === 400 && /at least one/i.test(none.json?.message ?? ''), none);
  const strange = await make(old.row!.id, { modules: ['spaceship'] }); ok('an unknown app is refused here', strange.status === 400, strange);
  const fixed = await make(old.row!.id, { modules: ['inventory', 'pos'], sells: 'READY_MADE' }); ok('ScaleEzy chooses on the call', fixed.status === 201 && await onOf(fixed.json.data.clientId) === 'inventory,pos' && await sellsOf(fixed.json.data.clientId) === 'READY_MADE', fixed.json);
  const [a, b] = await Promise.all([make(all.row!.id), make(all.row!.id)]); const good = [a, b].find(x => x.status === 201);
  ok('two presses at once make one shop', [a.status, b.status].sort().join() === '201,409', [a.status, b.status]);
  const c = good?.json?.data?.clientId; ok('their own choice is used as it is', c && await onOf(c) === 'crm,inventory,pos' && await sellsOf(c) === 'BOTH', good?.json);
  ok('their number is the shop phone and the owner mobile', c && (await prisma.clientSettings.findUnique({ where: { clientId: c } }))?.businessPhone === '9848022338' && (await prisma.user.findFirst({ where: { clientId: c } }))?.phone === '+919848022338');
  ok('the shop is recorded as a client', c && !!(await prisma.platformClient.findUnique({ where: { clientId: c } })));
  const only = await make(crm.row!.id); ok('CRM only: made without Inventory and without "sells"', only.status === 201 && await onOf(only.json.data.clientId) === 'crm' && await sellsOf(only.json.data.clientId) === null, only.json);
  const ship = await make(log.row!.id); ok('Inventory with Logistics', ship.status === 201 && (await onOf(ship.json.data.clientId)).startsWith('inventory'), ship.json);
  const bout = await make(odd.row!.id, { modules: ['boutique'] }); ok('Boutique without its account is refused in words', bout.status === 400 && /Boutique/.test(bout.json?.message ?? ''), bout);
  const land = await lead('land', { modules: ['pos'] }, '(0866) 247-1100'); const landed = await make(land.row!.id); ok('a landline still makes the shop', landed.status === 201 && (await prisma.clientSettings.findUnique({ where: { clientId: landed.json.data.clientId } }))?.businessPhone === '(0866) 247-1100', landed.json);
  // One owner may have several shops (sign-in asks which one), so the same email is a new shop and the first is untouched.
  const again = await lead('all', { modules: ['pos'] }); const second = await make(again.row!.id);
  ok('the same owner asking again gets a separate shop, the first unchanged', second.status === 201 && second.json.data.clientId !== c && await onOf(second.json.data.clientId) === 'pos' && await onOf(c) === 'crm,inventory,pos', second.json?.message);
})().catch(e => { bad++; console.error('CRASH', e.message); }).finally(async () => {
  for (const c of made) { await removeShop(c); await prisma.clientModule.deleteMany({ where: { clientId: c } }).catch(() => 0); await prisma.platformClient.deleteMany({ where: { clientId: c } }).catch(() => 0); }
  await prisma.signupLead.deleteMany({ where: { email: { contains: `-${S}@example.invalid` } } });
  console.log(`\n${n - bad} of ${n} ok`); await prisma.$disconnect(); process.exit(bad ? 1 : 0);
});

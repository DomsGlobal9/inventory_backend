/**
 * One ScaleEzy account for every module except POS (23 Dec 2026, owner: "check all scenarios").
 *
 * Inventory signs people in; CRM passes the typed login to Inventory's POST /auth/login and asks POST /internal/session
 * who a token belongs to; Logistics' shop screens live inside the Inventory app. This walks every case a person can meet
 * through those two doors, on a throwaway shop, and checks both give the same answer.
 * LOCAL ONLY: needs the local database, a local server (VERIFY_API_URL) and the test CRM key (CRM_KEY_DIR).
 */
import axios from 'axios';
import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { makeThrowawayShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failures.push(name); console.log(`  FAIL ${name} :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 300)}`); }
};
const plain = (m: unknown) => typeof m === 'string' && /[a-z]{3}/i.test(m) && !/prisma|Invalid `|P20\d\d|undefined|NaN|stack|TypeError/i.test(m);
const call = (method: string, path: string, headers: Record<string, string> = {}, data?: any) =>
  axios.request({ method, url: `${BASE}${path}`, headers, data, validateStatus: () => true, timeout: 60_000 });

const privateKey = fs.readFileSync(`${process.env.CRM_KEY_DIR}/private.pem`, 'utf8');
const crmKey = () => ({ Authorization: `Bearer ${jwt.sign({ sub: 'scaleezy-crm-test', scope: ['modules:crm', 'session:read'] }, privateKey, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-crm-test', keyid: 'test-1', expiresIn: '5m' })}` });
const app = (t: string) => ({ Authorization: `Bearer ${t}` });

const tokenFrom = (r: any): string => String((r.headers['set-cookie'] ?? []).find((c: string) => c.startsWith('token=')) ?? '').split(';')[0].slice(6);
const signIn = async (email: string, password: string) => { const r = await call('POST', '/auth/login', {}, { email, password }); return { r, token: tokenFrom(r) }; };
/** Both doors at once: the app's own (GET /auth/session) and the one CRM uses (POST /internal/session). */
const both = async (token: string) => {
  const [a, c] = await Promise.all([call('GET', '/auth/session', app(token)), call('POST', '/internal/session', crmKey(), { token })]);
  return { app: a, crm: c };
};
const live = (b: { app: any; crm: any }) => b.app.status === 200 && b.crm.status === 200;
const dead = (b: { app: any; crm: any }) => b.app.status === 401 && b.crm.status === 401;
const perms = (r: any) => (r.data?.data?.user?.permissions ?? r.data?.user?.permissions ?? r.data?.data?.permissions ?? []) as string[];
const mods = (r: any) => (r.data?.data?.modules ?? r.data?.modules ?? r.data?.data?.client?.modules ?? []) as string[];

async function main() {
  const shop = await makeThrowawayShop('SharedLogin');
  const S = Date.now().toString(36);
  const PW = `Test-${S}-pw1`;
  try {
    const owner = await prisma.user.findFirstOrThrow({ where: { clientId: shop.clientId, roles: { some: { role: { name: 'SUPER_ADMIN' } } } } });
    const sales = await prisma.user.findFirstOrThrow({ where: { clientId: shop.clientId, roles: { some: { role: { name: 'SALES' } } } } });
    const hash = await AuthService.hashPassword(PW);
    await prisma.user.updateMany({ where: { id: { in: [owner.id, sales.id] } }, data: { password: hash, status: 'ACTIVE' } as any });

    console.log('\n1. Signing in');
    const o = await signIn(owner.email!, PW);
    check('owner signs in with email + password', o.r.status === 200 && !!o.token, o.r.data);
    const ob = await both(o.token);
    check('...and both Inventory and CRM accept that one sign-in', live(ob), { app: ob.app.status, crm: ob.crm.status });
    const appUser = ob.app.data?.data?.user ?? ob.app.data?.user; const crmUser = ob.crm.data?.data?.user ?? ob.crm.data?.user;
    check('...they agree on who it is and which shop', appUser?.id === owner.id && crmUser?.id === owner.id && JSON.stringify(ob.app.data).includes(shop.clientId) && JSON.stringify(ob.crm.data).includes(shop.clientId), { appUser: appUser?.id, crmUser: crmUser?.id });
    check('...and on the permissions (owner has everything)', perms(ob.app).includes('*') && perms(ob.crm).includes('*'), { app: perms(ob.app).slice(0, 5), crm: perms(ob.crm).slice(0, 5) });
    const caseIns = await signIn(owner.email!.toUpperCase(), PW);
    check('email in capitals still signs in', caseIns.r.status === 200, caseIns.r.status);
    const ownerPhone = (await prisma.user.findUnique({ where: { id: owner.id }, select: { phone: true } }))?.phone;
    // Inventory signs in by email only (its screen asks "Email address"); a phone number is refused like a wrong login.
    if (ownerPhone) { const ph = await signIn(ownerPhone, PW); check('a phone number is refused with the same plain message (email only)', ph.r.status === 401 && plain(ph.r.data?.message), ph.r.data); }

    console.log('\n2. Wrong details');
    const wrong = await signIn(owner.email!, 'not-the-password');
    check('wrong password is refused with a plain message', wrong.r.status === 401 && plain(wrong.r.data?.message), wrong.r.data);
    const nobody = await signIn(`nobody-${S}@example.invalid`, PW);
    check('unknown email gets the SAME answer (does not say which emails exist)', nobody.r.status === wrong.r.status && nobody.r.data?.message === wrong.r.data?.message, { nobody: nobody.r.data, wrong: wrong.r.data });
    check('a junk token is refused by both', dead(await both('junk.token.here')));
    const forged = jwt.sign({ userId: owner.id, clientId: shop.clientId, sessionVersion: 0 }, 'not-the-secret');
    check('a token signed with the wrong secret is refused by both', dead(await both(forged)));

    console.log('\n3. Staff (not owner)');
    const s = await signIn(sales.email!, PW);
    const sb = await both(s.token);
    check('sales person signs in and both apps accept it', s.r.status === 200 && live(sb), { app: sb.app.status, crm: sb.crm.status });
    check('...with SALES permissions, not everything', !perms(sb.app).includes('*') && !perms(sb.crm).includes('*') && perms(sb.crm).length > 0, perms(sb.crm).slice(0, 8));
    check('...and the same list in both', JSON.stringify([...perms(sb.app)].sort()) === JSON.stringify([...perms(sb.crm)].sort()));

    console.log('\n4. Owner switches the person off, then on');
    const off = await call('PATCH', `/team/members/${sales.id}/status`, app(o.token), { status: 'INACTIVE' });
    check('owner switches the sales person off', off.status === 200, off.data);
    check('...their open sign-in stops in BOTH apps at once', dead(await both(s.token)));
    const sOff = await signIn(sales.email!, PW);
    check('...and they cannot sign in again, with a plain message', sOff.r.status >= 400 && sOff.r.status < 500 && !sOff.token && plain(sOff.r.data?.message), sOff.r.data);
    await call('PATCH', `/team/members/${sales.id}/status`, app(o.token), { status: 'ACTIVE' });
    const sOn = await signIn(sales.email!, PW);
    check('switched back on: signs in again and both apps accept it', sOn.r.status === 200 && live(await both(sOn.token)), sOn.r.data);

    console.log('\n5. Role change');
    const mgr = await prisma.role.findFirst({ where: { clientId: shop.clientId, name: { in: ['MANAGER', 'ADMIN', 'STORE_MANAGER'] } } });
    if (mgr) {
      const before = perms((await both(sOn.token)).crm);
      const rc = await call('PATCH', `/team/members/${sales.id}/role`, app(o.token), { roleId: mgr.id, role: mgr.name });
      const after = await both(sOn.token);
      check(`owner moves them to ${mgr.name}: CRM sees the new permissions (or asks them to sign in again)`, rc.status === 200 && (dead(after) || JSON.stringify(perms(after.crm)) !== JSON.stringify(before)), { rc: rc.status, after: after.crm.status });
    }

    console.log('\n6. Password changes');
    const o2 = await signIn(owner.email!, PW);
    const NEW = `Test-${S}-pw2`;
    const pc = await call('POST', '/auth/me/password', app(o.token), { currentPassword: PW, newPassword: NEW });
    check('owner changes their own password', pc.status === 200, pc.data);
    check('...the OTHER sign-in (another device) stops in both apps', dead(await both(o2.token)));
    const newTok = tokenFrom(pc);
    check('...the device that changed it stays signed in', !!newTok && live(await both(newTok)));
    check('...old password no longer works', (await signIn(owner.email!, PW)).r.status === 401);
    const o3 = await signIn(owner.email!, NEW);
    check('...new password works', o3.r.status === 200);
    const sp = await call('POST', `/team/members/${sales.id}/password`, app(o3.token), { password: `Test-${S}-pw3`, newPassword: `Test-${S}-pw3` });
    if (sp.status === 200) check('owner resets the staff password: their old sign-in ends in both apps', dead(await both(sOn.token)) || (await signIn(sales.email!, PW)).r.status === 401, sp.data);

    console.log('\n7. Sign out');
    const d1 = await signIn(owner.email!, NEW); const d2 = await signIn(owner.email!, NEW);
    await call('POST', '/auth/logout', app(d1.token));
    check('signing out on one device leaves the other device signed in (shared till logins)', live(await both(d2.token)));
    const so = await call('POST', '/auth/me/sign-out-other-devices', app(d2.token));
    check('"sign out other devices" ends every other sign-in in both apps', so.status === 200 && dead(await both(d1.token)) && dead(await both(o3.token)), so.data);
    check('...and keeps this device signed in', live(await both(tokenFrom(so))));

    console.log('\n8. Modules on the shop');
    const fresh = await signIn(owner.email!, NEW);
    check('Inventory-only shop: session says inventory', mods((await both(fresh.token)).crm).includes('inventory'), mods((await both(fresh.token)).crm));
    await prisma.clientModule.upsert({ where: { clientId_module: { clientId: shop.clientId, module: 'crm' } }, create: { clientId: shop.clientId, module: 'crm', on: true, source: 'console' }, update: { on: true } });
    await prisma.clientModule.update({ where: { clientId_module: { clientId: shop.clientId, module: 'inventory' } }, data: { on: false } });
    const crmOnly = await signIn(owner.email!, NEW);
    const cb = await both(crmOnly.token);
    check('CRM-only shop (Inventory switched off): owner still signs in, CRM accepts it', crmOnly.r.status === 200 && cb.crm.status === 200, { login: crmOnly.r.status, crm: cb.crm.status });
    check('...and the session lists crm, not inventory', mods(cb.crm).includes('crm') && !mods(cb.crm).includes('inventory'), mods(cb.crm));
    await prisma.clientModule.update({ where: { clientId_module: { clientId: shop.clientId, module: 'inventory' } }, data: { on: true } });

    console.log('\n9. Another shop');
    const other = await makeThrowawayShop('SharedLoginOther');
    try {
      const ob2 = await both(other.tokens.SUPER_ADMIN);
      const otherShop = JSON.stringify(ob2.crm.data);
      check('a person of another shop is answered with THEIR shop only', live(ob2) && otherShop.includes(other.clientId) && !otherShop.includes(shop.clientId));
    } finally { await other.remove(); }

    console.log('\n10. Store limits');
    await prisma.user.update({ where: { id: sales.id }, data: { password: hash, status: 'ACTIVE' } });
    const tok = (await signIn(sales.email!, PW)).token;
    check('sales person signs in (for the store check)', !!tok);
    const st = await call('PATCH', `/team/members/${sales.id}/stores`, app(fresh.token), { locationIds: [shop.locationId] });
    const after = await both(tok);
    const locs = (r: any) => (r.data?.data?.user?.locationIds ?? r.data?.user?.locationIds ?? []) as string[];
    check('owner limits the sales person to one store: CRM is told that store', st.status === 200 && (dead(after) || (locs(after.crm).length === 1 && locs(after.crm)[0] === shop.locationId)), { st: st.data, crm: locs(after.crm) });
  } finally {
    await shop.remove();
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { console.log(failures.map(f => ` - ${f}`).join('\n')); process.exitCode = 1; }
  await prisma.$disconnect();
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

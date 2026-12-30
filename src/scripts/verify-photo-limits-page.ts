/**
 * The Console's Photo limits page and what is counted (10 Dec 2026), on a LOCAL server:
 *   1. what counts: a finished set does, a failed try and product photos alone do not; the limit bites at the number set
 *   2. a shopper's try-on is counted as before (failures too)
 *   3. every shop on one page: used, limit, left, product photos, failures, today's failures
 *   4. a new shop starts with the number set (50 until changed), an existing shop is never moved by it
 *   5. nonsense is refused; only ScaleEzy may look or change
 *   6. making photos and the customers' Try-On, switched off and on: nothing is made while off, the limit comes back
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4067/api/v1 npx tsx src/scripts/verify-photo-limits-page.ts
 */
import { execSync } from 'node:child_process';
import axios from 'axios';
import { prisma } from '../lib/prisma';
import { tryOnUsageService, NEW_SHOP_DEFAULT } from '../services/tryon/usage.service';
import { photoJobQueue } from '../services/photo-jobs/queue';
import { wearIt } from '../services/shopper-tryon/wear.service';
import { makeThrowawayShop, type Throwaway } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4067/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)?.slice(0, 500)}`); };
const CONSOLE = execSync('npx tsx src/scripts/print-local-console-token.ts', { env: process.env, encoding: 'utf8' }).match(/eyJ[A-Za-z0-9._-]+/)![0];
const call = async (method: string, p: string, data?: unknown, cookie = `platform_admin_token=${CONSOLE}`) => {
  const r = await axios.request({ method, url: `${BASE}/admin${p}`, data, validateStatus: () => true, timeout: 60_000, headers: { Cookie: cookie, Origin: 'http://localhost:5183', 'Content-Type': 'application/json' } });
  return { status: r.status, data: r.data?.data, message: r.data?.message as string | undefined };
};
const limitOf = async (clientId: string) => (await prisma.clientServiceLimit.findUnique({ where: { uq_client_service_limit: { clientId, service: 'CATALOG_TRYON' } } }))?.monthlyLimit;
const over = (c: string, s?: 'SHOPPER_TRYON') => tryOnUsageService.assertWithinLimit(c, s).then(() => false, () => true);
const times = async (n: number, f: () => Promise<unknown>) => { for (let i = 0; i < n; i++) await f(); };

async function main() {
  const shops: Throwaway[] = [];
  const was = await prisma.clientServiceLimit.findFirst({ where: { clientId: '*new-shops*' } });
  await prisma.clientServiceLimit.deleteMany({ where: { clientId: '*new-shops*' } });
  try {
    console.log('1. A NEW SHOP, AND WHAT COUNTS');
    const a = await makeThrowawayShop('LimA'); shops.push(a); const A = a.clientId;
    check(`a new shop starts with ${NEW_SHOP_DEFAULT} a month`, NEW_SHOP_DEFAULT === 50 && await limitOf(A) === 50, await limitOf(A));
    await times(3, () => tryOnUsageService.record(A, { started: true, completed: true, viewsGenerated: 3 }));
    await tryOnUsageService.record(A, { completed: true, colour: true });
    await times(6, () => tryOnUsageService.record(A, { failed: true }));
    await tryOnUsageService.record(A, { cancelled: true });
    await times(2, () => tryOnUsageService.recordShots(A, { completed: true })); await tryOnUsageService.recordShots(A, { failed: true }); await tryOnUsageService.recordShots(A, {});
    const s = await tryOnUsageService.summary(A);
    check('4 sets finished count; 6 failed, 1 stopped and 2 product-only do not', s.generations === 4 && s.remaining === 46 && s.failed === 6 && s.productPhotos === 2 && s.viewsGenerated === 9, s);
    await call('PATCH', `/clients/${A}/tryon-limit`, { monthlyLimit: 5 });
    check('a limit of 5 with 4 used: still goes', !(await over(A)));
    await times(3, () => tryOnUsageService.record(A, { failed: true }));
    check('three more failures do not use it up', !(await over(A)));
    await tryOnUsageService.record(A, { completed: true });
    check('the fifth finished set does', await over(A));
    await call('PATCH', `/clients/${A}/tryon-limit`, { monthlyLimit: 6 });
    check('raised to 6: goes again', !(await over(A)));

    console.log('2. A SHOPPER TRYING ON: AS BEFORE');
    await prisma.clientServiceLimit.create({ data: { clientId: A, service: 'SHOPPER_TRYON', monthlyLimit: 2, updatedByAdmin: 'verify' } });
    await tryOnUsageService.record(A, { completed: true }, 'SHOPPER_TRYON'); await tryOnUsageService.record(A, { failed: true }, 'SHOPPER_TRYON');
    check('its failures still count', await over(A, 'SHOPPER_TRYON') && (await tryOnUsageService.summary(A, undefined, 'SHOPPER_TRYON')).generations === 2);

    console.log('3. EVERY SHOP ON ONE PAGE');
    let page = await call('GET', '/photo-limits');
    const mine = page.data?.shops?.find((x: any) => x.clientId === A);
    check('the shop by its name, with used, limit, left, product photos, failures and today\'s', mine && /^Throwaway LimA/.test(mine.name) && mine.used === 5 && mine.limit === 6 && mine.left === 1 && mine.productPhotos === 2 && mine.failed === 9 && mine.failedToday === 9, mine);
    check('every shop once, the busiest first, and the new-shop number is not a shop', new Set(page.data.shops.map((x: any) => x.clientId)).size === page.data.shops.length && page.data.shops.every((x: any, i: number, l: any[]) => !i || l[i - 1].used >= x.used) && !page.data.shops.some((x: any) => x.clientId.includes('*')), page.data.shops.slice(0, 3));
    check('the starting number is on it', page.data.newShops === 50, page.data.newShops);

    console.log('4. THE STARTING NUMBER');
    check('changed to 80', (await call('PATCH', '/photo-limits/new-shops', { monthlyLimit: 80 })).data?.newShops === 80);
    check('the shop there already is not moved', await limitOf(A) === 6, await limitOf(A));
    const b = await makeThrowawayShop('LimB'); shops.push(b);
    check('a shop made now starts with 80', await limitOf(b.clientId) === 80, await limitOf(b.clientId));
    check('changed to no limit', (await call('PATCH', '/photo-limits/new-shops', { monthlyLimit: null })).data?.newShops === null);
    const c = await makeThrowawayShop('LimC'); shops.push(c); page = await call('GET', '/photo-limits');
    const cs = page.data.shops.find((x: any) => x.clientId === c.clientId);
    check('a shop made now has no limit, and the page says so', (await limitOf(c.clientId)) === undefined && cs?.limit === null && cs?.left === null && !(await over(c.clientId)), cs);

    console.log('5. WHO AND WHAT IS REFUSED');
    for (const bad of [-1, 2.5, 'ten', {}, undefined]) { const r = await call('PATCH', '/photo-limits/new-shops', { monthlyLimit: bad }); check(`"${JSON.stringify(bad)}" is refused in words`, r.status === 400 && !!r.message && !/prisma|NaN|undefined/i.test(r.message), r); }
    check('a shop owner cannot see or change it', (await call('GET', '/photo-limits', undefined, `token=${a.tokens.SUPER_ADMIN}`)).status === 401 && (await call('PATCH', '/photo-limits/new-shops', { monthlyLimit: 1 }, `token=${a.tokens.SUPER_ADMIN}`)).status === 401);

    console.log('6. OFF AND ON');
    const flip = (on: unknown, service?: string) => call('PUT', `/clients/${A}/tryon-switch`, { on, ...(service && { service }) });
    const why = (s?: 'SHOPPER_TRYON') => tryOnUsageService.assertWithinLimit(A, s).then(() => null, (e) => e);
    await call('PATCH', `/clients/${A}/tryon-limit`, { monthlyLimit: 100 });
    const off = await flip(false);
    check('photos off: refused in words that say so, and the limit is kept', off.status === 200 && off.data.switchedOff && off.data.overLimit && off.data.monthlyLimit === 100 && /switched off/.test((await why())?.message), off);
    check('product photos alone are refused too', await tryOnUsageService.assertSwitchedOn(A).then(() => false, (e) => e.switchedOff === true));
    const waits = await photoJobQueue.limitState(A);
    check('the shop is told before the press, for both kinds', /switched off/.test(waits.views ?? '') && /switched off/.test(waits.shots ?? ''), waits);
    check('another shop is not touched', !(await over(b.clientId)));
    const row = async () => (await call('GET', '/photo-limits')).data.shops.find((x: any) => x.clientId === A);
    let r = await row();
    check('the page shows photos off, Try-On still on with its own count and limit', r.on === false && r.limit === 100 && r.tryOn.on === true && r.tryOn.used === 2 && r.tryOn.limit === 2, r);
    await call('PATCH', `/clients/${A}/tryon-limit`, { monthlyLimit: 120 });
    check('changing the limit while off does not switch it on', (await row()).on === false && await limitOf(A) === 120);
    const back = await flip(true); r = await row();
    check('photos on again: as before, with the limit', back.data.switchedOff === false && !(await over(A)) && r.on === true && r.limit === 120, back);
    await call('PATCH', `/clients/${A}/tryon-limit`, { monthlyLimit: null, service: 'SHOPPER_TRYON' });
    check('Try-On goes, then off, then on', !(await over(A, 'SHOPPER_TRYON')) && (await flip(false, 'SHOPPER_TRYON')).data.switchedOff && /Try-On is switched off/.test((await why('SHOPPER_TRYON'))?.message)
      && !(await over(A)) && !(await flip(true, 'SHOPPER_TRYON')).data.switchedOff && !(await over(A, 'SHOPPER_TRYON')));
    await flip(false, 'SHOPPER_TRYON');
    const worn = await wearIt({ clientId: A, garment: { imageUrl: 'https://example.invalid/a.jpg', title: 'Saree' }, photoBase64: '', from: 'SHOP_PAGE' }).then(() => null, (e) => e);
    check('a shopper reads a plain sentence, not that ScaleEzy switched it off', worn?.statusCode === 503 && worn.message === 'Try-on is not available just now.', worn?.message);
    for (const [on, service] of [['no', undefined], [undefined, undefined], [true, 'PAYROLL']] as const) { const x = await flip(on, service); check(`"${on}" for "${service ?? 'photos'}" is refused in words`, x.status === 400 && !!x.message, x); }
    check('a shop owner cannot switch it', (await call('PUT', `/clients/${A}/tryon-switch`, { on: true }, `token=${a.tokens.SUPER_ADMIN}`)).status === 401);
    check('the audit log says who switched what', !!(await prisma.platformAdminAction.findFirst({ where: { action: 'SET_TRYON_SWITCH', targetLabel: { contains: 'Try-On off' }, targetId: A } })));
  } finally {
    for (const s of shops) await s.remove().catch(() => undefined);
    await prisma.clientServiceLimit.deleteMany({ where: { clientId: '*new-shops*' } });
    if (was) await prisma.clientServiceLimit.create({ data: was as any });
  }
}
main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.message ?? e); }).finally(async () => {
  console.log(`\n${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0);
});

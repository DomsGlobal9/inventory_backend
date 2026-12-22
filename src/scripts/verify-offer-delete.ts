/**
 * DELETING RETIRED OFFERS (22 Dec 2026, owner: "no option to delete retired offers"). Against the REAL local server
 * and database, a throwaway shop:
 *   A  a retired offer never used: deleted, with its versions and targets
 *   B  a retired offer used on a bill (usage count, or a redemption row): refused in words, kept
 *   C  a running offer: refused ("retire it first")
 *   D  a retired offer whose Shopify copy is still being removed: refused ("try again in a few minutes")
 *   E  delete all unused retired at once: the unused go, the used stay, and the answer counts both
 *   F  a salesperson (no offer:archive): refused; another shop's offer: not found
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 npx tsx src/scripts/verify-offer-delete.ts
 */
import axios, { AxiosInstance } from 'axios';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};
const brief = (r: any) => `${r.status} ${JSON.stringify(r.data).slice(0, 300)}`;
const plain = (m: unknown) => typeof m === 'string' && /[a-z]{4}/i.test(m) && !/prisma|Invalid `|constraint|P20\d\d|undefined|[0-9a-f]{8}-[0-9a-f]{4}-/i.test(m);
const api = (token: string): AxiosInstance => axios.create({ baseURL: BASE, headers: { Authorization: `Bearer ${token}` }, validateStatus: () => true, timeout: 60_000 });
const S = Date.now().toString(36);

async function main() {
  const shop = await makeThrowawayShop('OfferDel');
  const other = await makeThrowawayShop('OfferDelOther');
  const C = shop.clientId;
  const own = api(shop.tokens.SUPER_ADMIN), sales = api(shop.tokens.SALES), stranger = api(other.tokens.SUPER_ADMIN);
  let n = 0;
  const offer = async (status: string, extra: any = {}) => {
    const o = await prisma.offer.create({ data: { clientId: C, offerCode: `OD-${S}-${++n}`, name: `Test offer ${n}`, valueType: 'PERCENTAGE' as any, value: 10, startsAt: new Date(Date.now() - 86_400_000), status: status as any, ...extra } });
    await prisma.offerVersion.create({ data: { offerId: o.id, version: 1, snapshot: {} } as any }).catch(() => undefined);
    return o;
  };
  const exists = async (id: string) => !!(await prisma.offer.findUnique({ where: { id } }));
  try {
    console.log('A  unused retired');
    const a = await offer('ARCHIVED');
    const ra = await own.delete(`/offers/${a.id}`);
    check('deleted (200), named', ra.status === 200 && ra.data?.data?.name === a.name, brief(ra));
    check('gone from the database, versions too', !(await exists(a.id)) && (await prisma.offerVersion.count({ where: { offerId: a.id } })) === 0);

    console.log('B  used on a bill');
    const b = await offer('ARCHIVED', { usageCount: 3 });
    const rb = await own.delete(`/offers/${b.id}`);
    check('refused (409) in words', rb.status === 409 && /used on bills/.test(rb.data?.message) && plain(rb.data?.message), brief(rb));
    check('kept', await exists(b.id));

    console.log('C  running');
    const c = await offer('ACTIVE');
    const rc = await own.delete(`/offers/${c.id}`);
    check('refused: retire it first', rc.status === 409 && /Retire it first/.test(rc.data?.message), brief(rc));
    check('kept', await exists(c.id));

    console.log('D  Shopify copy still being removed');
    const d = await offer('ARCHIVED');
    const inst = await prisma.shopifyInstallation.findFirst({ select: { id: true } });
    if (inst) {
      await prisma.offerExternalMirror.create({ data: { clientId: C, offerId: d.id, installationId: inst.id, status: 'REMOVING' } as any });
      const rd = await own.delete(`/offers/${d.id}`);
      check('refused: try again in a few minutes', rd.status === 409 && /few minutes/.test(rd.data?.message), brief(rd));
      check('kept, with its Shopify copy', await exists(d.id) && (await prisma.offerExternalMirror.count({ where: { offerId: d.id } })) === 1);
      await prisma.offerExternalMirror.deleteMany({ where: { offerId: d.id } });
    } else check('(no Shopify installation in the local database to test with)', true);

    console.log('F  who may');
    const f = await offer('ARCHIVED');
    const rs = await sales.delete(`/offers/${f.id}`);
    check('a salesperson is refused (403)', rs.status === 403, brief(rs));
    const rx = await stranger.delete(`/offers/${f.id}`);
    check('another shop: not found (404), kept', rx.status === 404 && await exists(f.id), brief(rx));

    console.log('E  all unused retired at once');
    const e1 = await offer('ARCHIVED'), e2 = await offer('ARCHIVED');
    const re = await own.post('/offers/retired/delete-unused');
    // Unused retired now: d (mirror gone), f, e1, e2 = 4; used: b = 1.
    check('4 deleted, 1 kept, said in numbers', re.status === 200 && re.data?.data?.deleted === 4 && re.data?.data?.kept === 1, brief(re));
    check('the used one and the running one stay', await exists(b.id) && await exists(c.id) && !(await exists(e1.id)) && !(await exists(e2.id)));
    const again = await own.post('/offers/retired/delete-unused');
    check('pressed again: nothing more to delete', again.data?.data?.deleted === 0, brief(again));
    const rsa = await sales.post('/offers/retired/delete-unused');
    check('a salesperson cannot delete them all (403)', rsa.status === 403, brief(rsa));
  } finally {
    await removeShop(C).catch(e => console.error('cleanup failed', e));
    await removeShop(other.clientId).catch(e => console.error('cleanup failed', e));
    await prisma.$disconnect();
  }
  console.log(`\n${good} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

/**
 * A BOUTIQUE WITH INVENTORY SWITCHED OFF KEEPS WORKING (22 Dec 2026, owner: "nothing should stop, every flow should work";
 * jyoti-atelier). Rule agreed with CRM: a client's data is in Inventory while Inventory OR Boutique is on. On a throwaway
 * shop, through the real module switch (setModules) and the real routes on the local server:
 *   A  CRM + Boutique on, then Inventory off: the CRM feed stays, CRM's reads answer, the picture still lists the stores,
 *      the Inventory staff screens stay closed (409 no_inventory)
 *   B  Logistics may be switched on with Boutique (Inventory off): not refused with "switch Inventory on"
 *   C  Boutique off too: the CRM feed ends, CRM's reads answer no_inventory
 *   D  Boutique on again: the feed comes back; a feed dropped behind the switch's back is put back by reconcileCrmFeeds
 *   E  Inventory on again: nothing changes for CRM
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> VERIFY_API_URL=http://localhost:4036/api/v1 \
 *   CRM_KEY_DIR=dev-keys/test-crm-keys npx tsx src/scripts/verify-boutique-inventory-off.ts
 */
import fs from 'node:fs';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import * as modules from '../services/client-modules';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
const privateKey = fs.readFileSync(`${process.env.CRM_KEY_DIR || 'dev-keys/test-crm-keys'}/private.pem`, 'utf8');
const crmToken = (clientId: string) => jwt.sign({ sub: 'scaleezy-crm-test', scope: ['modules:crm'], clientId }, privateKey,
  { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-crm-test', keyid: 'test-1', expiresIn: '10m' });
const crmRead = (clientId: string) => axios.get(`${BASE}/internal/modules/crm/shops/${clientId}/rows/customers?limit=5`,
  { headers: { Authorization: `Bearer ${crmToken(clientId)}` }, validateStatus: () => true, timeout: 60_000 });

let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 400)}`}`);
};
const brief = (r: any) => `${r.status} ${JSON.stringify(r.data).slice(0, 250)}`;
const by = { userId: 'verify-boutique-inventory-off', name: 'Verify' };
const set = (clientId: string, m: Record<string, boolean>, extra: any = {}) =>
  modules.setModules(clientId, { modules: m as any, by, source: 'console', quiet: true, ...extra });
const feed = async (clientId: string) => !!(await prisma.moduleSubscription.findUnique({ where: { clientId_module: { clientId, module: 'crm' } } }));
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main() {
  const shop = await makeThrowawayShop('BtqInvOff');
  const C = shop.clientId;
  const tenant = `btq-off-${Date.now().toString(36)}`;
  try {
    console.log('A  CRM + Boutique on, then Inventory off');
    await set(C, { crm: true, boutique: true }, { boutique: { tenant } });
    check('set up: CRM feed on', await feed(C));
    await set(C, { inventory: false });
    await wait(16_000);   // the server keeps "is Inventory on" for 15 s
    check('Inventory off: the CRM feed stays', await feed(C));
    check('data is still here (Inventory OR Boutique)', await modules.dataInInventory(C));
    const r1 = await crmRead(C);
    check('CRM\'s reads answer (200)', r1.status === 200, brief(r1));
    const pic = await modules.pictureOf(C);
    check(`the picture still lists the stores (${pic.stores.length})`, pic.stores.length > 0, pic.stores);
    const staff = await axios.get(`${BASE}/products?limit=1`, { headers: { Authorization: `Bearer ${shop.tokens.SUPER_ADMIN}` }, validateStatus: () => true });
    check('the Inventory staff screens stay closed (409 no_inventory)', staff.status === 409 && staff.data?.reason === 'no_inventory', brief(staff));

    console.log('B  Logistics with Boutique');
    let refused = '';
    try { await set(C, { logistics: true }); } catch (e: any) { refused = e?.message ?? String(e); }
    check('not refused for having Inventory off', !/Switch Inventory/.test(refused), refused);
    await set(C, { logistics: false }).catch(() => undefined);

    console.log('C  Boutique off too');
    await set(C, { boutique: false });
    await wait(16_000);
    check('the CRM feed ends', !(await feed(C)));
    const r2 = await crmRead(C);
    check('CRM\'s reads answer no_inventory (409)', r2.status === 409 && r2.data?.reason === 'no_inventory', brief(r2));
    const pic2 = await modules.pictureOf(C);
    check('the picture lists no stores', pic2.stores.length === 0, pic2.stores);

    console.log('D  Boutique on again; a dropped feed put back');
    await set(C, { boutique: true }, { boutique: { tenant } });
    check('the feed comes back', await feed(C));
    await prisma.moduleSubscription.deleteMany({ where: { clientId: C, module: 'crm' } });
    const mended = await modules.reconcileCrmFeeds();
    const vBefore = (await prisma.platformClient.findUnique({ where: { clientId: C }, select: { version: true } }))?.version ?? 0;
    await prisma.moduleSubscription.deleteMany({ where: { clientId: C, module: 'crm' } });
    const mended2 = await modules.reconcileCrmFeeds();
    const told = await prisma.moduleConnect.findUnique({ where: { clientId_module: { clientId: C, module: 'crm' } } });
    check('reconcileCrmFeeds puts a dropped feed back', mended.includes(C) && mended2.includes(C) && await feed(C), { mended, mended2 });
    check('...and CRM is told again with a newer version (so it catches up)', told?.action === 'connect' && (told?.version ?? 0) > vBefore, { told, vBefore });
    const again = await modules.reconcileCrmFeeds();
    check('run again: nothing more to mend for this shop', !again.includes(C), again);

    console.log('E  Inventory on again');
    await set(C, { inventory: true });
    check('the feed stays', await feed(C));
    await wait(16_000);
    const r3 = await crmRead(C);
    check('CRM\'s reads answer (200)', r3.status === 200, brief(r3));
  } finally {
    await prisma.boutiqueLink.deleteMany({ where: { clientId: C } }).catch(() => undefined);
    await removeShop(C).catch(e => console.error('cleanup failed', e));
    await prisma.$disconnect();
  }
  console.log(`\n${good} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

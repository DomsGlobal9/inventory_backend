/**
 * Till link re-sent for a boutique with Inventory off (22 Dec 2026, jyoti-atelier). reconcileBoutiquePosLinks picks only
 * POS on + Inventory OFF + Boutique ON with no working till key: a newer version and a pos connect queued. A shop with
 * Inventory on is left to the key doctor. LOCAL database; throwaway shops.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-boutique-pos-relink.ts
 */
import { prisma } from '../lib/prisma';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';
import * as modules from '../services/client-modules';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not local.`); process.exit(2); }
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)}`); };
const mods = async (clientId: string, on: Record<string, boolean>) => {
  for (const [module, v] of Object.entries(on)) await prisma.clientModule.upsert({ where: { clientId_module: { clientId, module } } as any, create: { clientId, module, on: v, source: 'console' } as any, update: { on: v } });
  await prisma.platformClient.upsert({ where: { clientId }, create: { clientId, name: clientId, version: 3 }, update: { version: 3 } });
};
async function main() {
  const a = await makeThrowawayShop('PosRelinkA'), b = await makeThrowawayShop('PosRelinkB');
  try {
    await mods(a.clientId, { pos: true, inventory: false, boutique: true, crm: true });
    await mods(b.clientId, { pos: true, inventory: true, boutique: true });
    const done = await modules.reconcileBoutiquePosLinks();
    check('Boutique on + Inventory off + no till key: picked', done.includes(a.clientId), done);
    check('Inventory on: left to the key doctor', !done.includes(b.clientId), done);
    const row = await prisma.moduleConnect.findUnique({ where: { clientId_module: { clientId: a.clientId, module: 'pos' } } });
    check('a pos connect queued with a newer version (4)', row?.action === 'connect' && row?.version === 4, row);
    check('nothing queued for CRM by it', !(await prisma.moduleConnect.findUnique({ where: { clientId_module: { clientId: a.clientId, module: 'crm' } } })));
  } finally {
    await removeShop(a.clientId).catch(() => undefined); await removeShop(b.clientId).catch(() => undefined); await prisma.$disconnect();
  }
  console.log(`\n${good} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

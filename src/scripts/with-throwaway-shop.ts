/**
 * Runs a suite that wants ROLE_TOKENS and IDS files on a shop made just for it, and removes the shop after (11 Dec 2026).
 * The files used to be made by hand and their logins expire in a day, so those suites quietly stopped being run.
 *   DATABASE_URL=<local> DIRECT_URL=<local> TEST_API_URL=... npx tsx src/scripts/with-throwaway-shop.ts verify-couriers [more...]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { prisma } from '../lib/prisma';
import { inventoryMutationService } from '../services/inventory-mutation.service';
import { makeThrowawayShop } from './lib/throwaway-shop';

async function main() {
  let bad = 0;
  for (const suite of process.argv.slice(2).filter(s => /^verify-[a-z0-9-]+$/.test(s))) {
    const shop = await makeThrowawayShop('Suite'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-'));
    try {
      await inventoryMutationService.applyMovement({ clientId: shop.clientId, variantId: shop.variantId, locationId: shop.locationId, movementType: 'IN', reason: 'PURCHASE_RECEIPT', quantityDelta: 200, unitCost: 400 } as any);
      // A second store, and an online shop that is open: some suites move between stores or look at the customer's page.
      const first = await prisma.stockLocation.findUniqueOrThrow({ where: { id: shop.locationId } });
      await prisma.stockLocation.create({ data: { clientId: shop.clientId, name: 'Second Store', type: first.type, active: true, code: 'SUITE2' } as any });
      const shopSlug = `suite-${Date.now().toString(36)}`;
      await prisma.onlineShop.upsert({ where: { clientId: shop.clientId }, create: { clientId: shop.clientId, slug: shopSlug, isLive: true } as any, update: { slug: shopSlug, isLive: true } });
      fs.writeFileSync(path.join(dir, 'tokens.json'), JSON.stringify(shop.tokens));
      fs.writeFileSync(path.join(dir, 'ids.json'), JSON.stringify({ clientId: shop.clientId, locationId: shop.locationId, customerId: shop.customerId, variantId: shop.variantId, shopSlug }));
      const r = spawnSync(`npx tsx src/scripts/${suite}.ts`, { shell: true, stdio: 'inherit', env: { ...process.env, ROLE_TOKENS: path.join(dir, 'tokens.json'), IDS: path.join(dir, 'ids.json') } });
      console.log(`== ${suite}: ${r.status === 0 ? 'OK' : `exit ${r.status}`}`); if (r.status !== 0) bad++;
    } finally { await shop.remove().catch(() => undefined); fs.rmSync(dir, { recursive: true, force: true }); }
  }
  await prisma.$disconnect(); process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

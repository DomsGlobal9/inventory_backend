/**
 * A till for the whole-app walk's shop (local copy only), so a robot story can sell gift vouchers the way the POS does.
 * The till key goes to a git-ignored file beside the robot and is never printed.
 *
 *   DATABASE_URL=<local> npx tsx src/scripts/app-walk-till.ts [path to app-walk-shop.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../lib/prisma';
import { posConnectionService } from '../services/pos/pos-connection.service';

async function main() {
  const shopFile = process.argv[2] || '../PLAN-help/robot/app-walk-shop.json';
  const shop = JSON.parse(fs.readFileSync(shopFile, 'utf8'));
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) throw new Error('Local copy only: DATABASE_URL must point at localhost.');
  const till = await posConnectionService.create(shop.clientId, { locationId: shop.storeId, name: 'Walk till' });
  const out = path.join(path.dirname(shopFile), '.walk-till.local.json');
  fs.writeFileSync(out, JSON.stringify({ clientId: shop.clientId, key: till.key }));
  console.log(`till made for ${shop.clientId}; key written to ${path.basename(out)}`);
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());

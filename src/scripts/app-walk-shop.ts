/**
 * A brand-new, EMPTY local shop for the whole-app walk (PLAN-help/robot/app-walk.mjs, 17 Dec 2026, owner: "test the whole
 * app, not with old suites"). Made the way ScaleEzy makes one (the Console's onboarding: roles, owner, first store),
 * Inventory only, and one person for each ready-made role. Nothing else: no product, customer, supplier or online shop --
 * the walk makes all of those through the screens, so every number it checks is one it caused.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/app-walk-shop.ts            make one, print its logins
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/app-walk-shop.ts remove <id> remove it
 * LOCAL DATABASE ONLY. Emails go to @example.invalid.
 */
import fs from 'node:fs';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { removeShop } from './lib/throwaway-shop';

async function main() {
  for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
    if (!/localhost:55433/.test(process.env[k] ?? '')) throw new Error(`Refusing: ${k} is not the local database.`);
  }
  if (process.argv[2] === 'remove') {
    await removeShop(process.argv[3]);
    console.log(`removed ${process.argv[3]}`);
    return;
  }
  const { platformAdminService } = await import('../services/platform-admin.service');
  const S = Date.now().toString(36);
  const made: any = await platformAdminService.onboardClient(`Walk Silks ${S}`, 'Lakshmi Owner', `walk-owner-${S}@example.invalid`, null,
    { ownerPhone: '9848012345', modules: ['inventory'] } as any);
  const clientId: string = made.clientId;
  // WALK_SELLS=BOTH (or FABRICS): what ScaleEzy sets at onboarding in the Console, for the fabric stories (17 Dec 2026).
  if (process.env.WALK_SELLS) {
    const { seedSells } = await import('../services/shop-setup');
    await seedSells(clientId, process.env.WALK_SELLS as any);
  }
  await prisma.platformClient.upsert({ where: { clientId }, create: { clientId, name: `Walk Silks ${S}`, version: 1 }, update: {} });
  await prisma.clientModule.upsert({ where: { clientId_module: { clientId, module: 'inventory' } }, create: { clientId, module: 'inventory', on: true, source: 'console' }, update: {} });
  const owner = await prisma.user.findFirstOrThrow({ where: { clientId, roles: { some: { role: { name: 'SUPER_ADMIN' } } } } });
  const token = (u: any) => AuthService.generateToken({ userId: u.id, clientId, sessionVersion: u.sessionVersion } as any);
  const people: Record<string, string> = { SUPER_ADMIN: token(owner) };
  for (const role of ['ADMIN', 'INVENTORY_MANAGER', 'SALES', 'WAREHOUSE']) {
    const r = await prisma.role.findFirst({ where: { clientId, name: role } });
    if (!r) { console.log(`(no ${role} role in a new shop)`); continue; }
    const u = await prisma.user.create({ data: { clientId, name: `${role.toLowerCase().replace('_', ' ')} person`, email: `walk-${role.toLowerCase()}-${S}@example.invalid`, password: 'x', status: 'ACTIVE' } as any });
    await prisma.userRole.create({ data: { userId: u.id, roleId: r.id } });
    people[role] = token(u);
  }
  const store = await prisma.stockLocation.findFirstOrThrow({ where: { clientId, active: true }, orderBy: { createdAt: 'asc' } });
  const out = { clientId, storeId: store.id, storeName: store.name, made: new Date().toISOString(), people };
  // WALK_SHOP_FILE: a second shop beside the first (the fabric stories run on their own shop, 17 Dec 2026).
  fs.writeFileSync(process.env.WALK_SHOP_FILE || '../PLAN-help/robot/app-walk-shop.json', JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ clientId, storeName: store.name, roles: Object.keys(people) }));
}

main().catch(e => { console.error(e?.message ?? e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

/**
 * Switching a client off and on again (30 Dec 2026): everything of theirs stops, and exactly what was on comes back.
 *   npx tsx src/scripts/verify-client-pause.ts   (local database only)
 */
import { generateKeyPairSync } from 'crypto';
import { prisma } from '../lib/prisma';
import { platformAdminService } from '../services/platform-admin.service';
import { posConnectionService } from '../services/pos/pos-connection.service';
import { checkShop } from '../services/pos-switch/doctor';
import { switchOn } from '../services/pos-switch';
import { makeThrowawayShop } from './lib/throwaway-shop';

let good = 0, bad = 0;
const check = (name: string, ok: unknown, saw?: unknown) => { if (ok) { good++; console.log(`  ok   ${name}`); } else { bad++; console.error(`  FAIL ${name}`, saw === undefined ? '' : JSON.stringify(saw)); } };

async function main() {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) throw new Error('Local database only.');
  // Set, so the key doctor does not stop at "POS is not set up". Nothing listens there.
  process.env.POS_API_URL = 'http://127.0.0.1:9'; process.env.INVENTORY_KEY_ID = 'test';
  process.env.INVENTORY_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const shop = await makeThrowawayShop('Pause'), other = await makeThrowawayShop('PauseB');
  const { clientId } = shop;
  try {
    const people = () => prisma.user.findMany({ where: { clientId }, orderBy: { email: 'asc' }, select: { id: true, status: true } });
    const all = await people();
    const left = all.at(-1)!;
    await prisma.user.update({ where: { id: left.id }, data: { status: 'INACTIVE' } });
    const store = await prisma.stockLocation.findFirstOrThrow({ where: { clientId, active: true } });
    const till = await posConnectionService.create(clientId, { locationId: store.id, name: 'POS' });
    const paused = await posConnectionService.create(clientId, { locationId: store.id, name: 'Old till' });
    await prisma.storefrontConnection.update({ where: { id: paused.id }, data: { status: 'DISABLED' } });
    const tillWas = (await prisma.storefrontConnection.findUniqueOrThrow({ where: { id: till.id } })).status;
    const website = await prisma.onlineShop.upsert({ where: { clientId }, create: { clientId, slug: `pause-${Date.now().toString(36)}`, isLive: true } as any, update: { isLive: true } });
    const now = async () => ({
      people: (await people()).filter(p => p.status === 'ACTIVE').length,
      till: (await prisma.storefrontConnection.findUniqueOrThrow({ where: { id: till.id } })).status,
      oldTill: (await prisma.storefrontConnection.findUniqueOrThrow({ where: { id: paused.id } })).status,
      open: (await prisma.onlineShop.findUniqueOrThrow({ where: { id: website.id } })).isLive
    });
    const before = await now();
    const session = (await prisma.user.findUniqueOrThrow({ where: { id: all[0].id } })).sessionVersion;

    console.log('OFF');
    const off = await platformAdminService.setClientSuspended(clientId, true);
    check('nobody can sign in, the till and the online shop are closed', JSON.stringify(await now()) === JSON.stringify({ people: 0, till: 'DISABLED', oldTill: 'DISABLED', open: false }), await now());
    check('it says how many', off.usersAffected === all.length - 1 && off.connectionsPaused === 1, off);
    check('sign-ins made before are finished', (await prisma.user.findUniqueOrThrow({ where: { id: all[0].id } })).sessionVersion === session + 1);
    const doctor = await checkShop(clientId, { oldKeyUsed: true, now: Date.now() + 86_400_000 });
    check('a till that keeps calling is not given a new key', doctor.action === 'skipped' && /switched this client off/.test(doctor.why), doctor);
    check('nor can POS be switched on for it', await switchOn(clientId, { userId: 'x', name: 'x' } as any).then(() => false, (e) => /switched off/.test(e.message)));
    await Promise.all([platformAdminService.setClientSuspended(clientId, true), platformAdminService.setClientSuspended(clientId, true)]);
    check('the other shop is not touched', !(await platformAdminService.isClientSuspended(other.clientId)));

    console.log('ON');
    const on = await platformAdminService.setClientSuspended(clientId, false);
    check('exactly what was on is on, even after being switched off three times', JSON.stringify(await now()) === JSON.stringify(before) && before.till === tillWas, { before, now: await now() });
    check('somebody the shop had switched off stays off', (await prisma.user.findUniqueOrThrow({ where: { id: left.id } })).status === 'INACTIVE');
    check('it says how many came back', on.usersAffected === all.length - 1 && on.connectionsBack === 1, on);
    check('switching on twice changes nothing', (await platformAdminService.setClientSuspended(clientId, false)).usersAffected === 0 && JSON.stringify(await now()) === JSON.stringify(before));

    console.log('A SHOP THAT WAS CLOSED, AND ONE SWITCHED OFF BEFORE THIS WAS WRITTEN DOWN');
    await prisma.onlineShop.update({ where: { id: website.id }, data: { isLive: false } });
    await platformAdminService.setClientSuspended(clientId, true); await platformAdminService.setClientSuspended(clientId, false);
    check('an online shop the owner had closed stays closed', !(await now()).open);
    await prisma.user.updateMany({ where: { clientId: other.clientId }, data: { status: 'INACTIVE' } });
    await platformAdminService.setClientSuspended(other.clientId, false);
    check('an older one: everybody comes back', !(await platformAdminService.isClientSuspended(other.clientId)));
  } finally {
    await prisma.onlineShop.deleteMany({ where: { clientId } }); await prisma.clientPause.deleteMany({ where: { clientId } });
    await shop.remove().catch(() => undefined); await other.remove().catch(() => undefined);
  }
}
main().catch(e => { bad++; console.error('  FAIL the test stopped ::', e?.message ?? e); }).finally(async () => {
  console.log(`\n${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0);
});

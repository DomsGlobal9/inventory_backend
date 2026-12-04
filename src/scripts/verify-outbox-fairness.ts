/**
 * The module outbox never lets one module starve another (4 Dec 2026, found by the CRM chat on local).
 *
 * The dispatcher used to take the 50 oldest waiting shops across EVERY module and only then skip modules this server
 * has no address for -- so 61 shops waiting for an unreachable module filled every place on every pass and CRM's
 * events never went at all. Here, with the REAL dispatcher and a stand-in inbox:
 *   1. 60 shops wait (older) for a module with no address; 1 shop waits (newer) for a reachable one: it is sent
 *   2. a reachable module with 60 waiting shops and a second reachable module: both are served in the same pass
 *   3. within a shop, events still go oldest first, in one batch, and the unreachable module's rows stay waiting
 *
 * Made-up module names and shop ids only, so a running local server (which has no address for them) never touches
 * these rows; they are removed at the end. LOCAL DATABASE ONLY.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-outbox-fairness.ts
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';

if (!/localhost:55433/.test(process.env.DATABASE_URL ?? '') || !/localhost:55433/.test(process.env.DIRECT_URL ?? '')) {
  console.error('Refusing: local database only.'); process.exit(2);
}
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail).slice(0, 400)}`}`); }
};

const STAMP = Date.now().toString(36);
const NODEST = `nodesttest${STAMP}`, REACH = `starvetest${STAMP}`, REACH2 = `fairtest${STAMP}`;
const shop = (tag: string, i: number) => `fair-${STAMP}-${tag}-${i}`;

(async () => {
  const received: { module: string; clientId: string; seqs: number[] }[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = (() => { try { return JSON.parse(raw); } catch { return null; } })();
      received.push({ module: body?.module, clientId: body?.clientId, seqs: (body?.events ?? []).map((e: any) => Number(e.sequence)) });
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/inbox`;
  for (const m of [REACH, REACH2]) { process.env[`${m.toUpperCase()}_EVENTS_URL`] = url; process.env[`${m.toUpperCase()}_EVENTS_SECRET`] = 'fairness-test-secret'; }

  const { prisma } = await import('../lib/prisma');
  const { ModuleOutboxDispatcher } = await import('../services/module-outbox');
  const add = (module: string, clientId: string, n = 1) => prisma.moduleEvent.createMany({
    data: Array.from({ length: n }, (_, k) => ({ clientId, module, kind: 'test.created', sourceTable: 'test', rowId: `${clientId}-${k}`, payload: { k } }))
  });
  const all: string[] = [];
  try {
    console.log('\n1. AN UNREACHABLE MODULE CANNOT STARVE A REACHABLE ONE');
    for (let i = 0; i < 60; i++) { await add(NODEST, shop('n', i)); all.push(shop('n', i)); }
    await add(REACH, shop('r', 0), 3); all.push(shop('r', 0));
    let r = await ModuleOutboxDispatcher.runOnce({ onlyClients: all });
    const toReach = received.filter(x => x.module === REACH);
    check('60 older shops waiting for a module with no address, 1 newer shop for a reachable one: the reachable one is sent this pass',
      r.delivered === 3 && toReach.length === 1 && toReach[0].clientId === shop('r', 0), { r, received });
    check('  ...its three events in one batch, oldest first', JSON.stringify(toReach[0]?.seqs) === JSON.stringify([...(toReach[0]?.seqs ?? [])].sort((a, b) => a - b)) && toReach[0]?.seqs.length === 3, toReach[0]);
    const stillWaiting = await prisma.moduleEvent.count({ where: { module: NODEST, status: 'PENDING', attempts: 0 } });
    check('  ...the unreachable module\'s 60 stay waiting, untouched (no attempts, nothing sent)', stillWaiting === 60 && !received.some(x => x.module === NODEST), stillWaiting);
    const delivered = await prisma.moduleEvent.count({ where: { module: REACH, status: 'DELIVERED' } });
    check('  ...and are marked delivered', delivered === 3, delivered);

    console.log('\n2. EACH REACHABLE MODULE GETS ITS OWN PLACES');
    received.length = 0;
    const many: string[] = [];
    for (let i = 0; i < 60; i++) { await add(REACH, shop('m', i)); many.push(shop('m', i)); all.push(shop('m', i)); }
    await add(REACH2, shop('f', 0)); all.push(shop('f', 0));
    r = await ModuleOutboxDispatcher.runOnce({ onlyClients: all });
    const first = received.filter(x => x.module === REACH).length, second = received.filter(x => x.module === REACH2).length;
    check('60 shops waiting for one module and 1 (newer) for another: the other is served in the same pass', second === 1, { first, second });
    check('  ...the busy module gets its 50 places this pass, and the other 10 the next', first === 50, first);
    r = await ModuleOutboxDispatcher.runOnce({ onlyClients: all });
    const left = await prisma.moduleEvent.count({ where: { module: { in: [REACH, REACH2] }, status: { in: ['PENDING', 'RETRYING'] } } });
    check('  ...after the next pass every reachable event is delivered', left === 0 && received.filter(x => x.module === REACH).length === 60, { left, r });
  } catch (e: any) {
    failed++; console.log(`  FAIL stopped: ${String(e?.stack ?? e).slice(0, 500)}`);
  } finally {
    const gone = await prisma.moduleEvent.deleteMany({ where: { module: { in: [NODEST, REACH, REACH2] } } });
    const left = await prisma.moduleEvent.count({ where: { module: { in: [NODEST, REACH, REACH2] } } });
    check(`the test rows are removed afterwards (${gone.count})`, left === 0, left);
    server.close(); await prisma.$disconnect();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();

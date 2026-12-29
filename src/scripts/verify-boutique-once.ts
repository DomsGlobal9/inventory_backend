/**
 * Boutique's purchase-order and shelf changes are made once, also when the server stops or fails half-way (29 Dec 2026).
 * LOCAL ONLY, on a throwaway shop.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '../lib/prisma';
import { onceOutside } from '../services/boutique';
import { makeThrowawayShop } from './lib/throwaway-shop';

let passed = 0, failed = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { if (ok) passed++; else failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ` :: ${JSON.stringify(d)?.slice(0, 300)}`}`); };
async function main() {
  const shop = await makeThrowawayShop('BtqOnce'), C = shop.clientId;
  try {
    let ran = 0;
    const ask = (id: string, run: () => Promise<any> = async () => { ran++; return { status: 201, answer: { made: ran } }; }, print = 'p') => onceOutside(C, id, print, run).then(r => r as any, e => ({ error: e }));
    const age = (id: string) => prisma.boutiqueRequest.updateMany({ where: { clientId: C, requestId: id }, data: { createdAt: new Date(Date.now() - 6 * 60_000) } });
    const a = randomUUID(), one = await ask(a), two = await ask(a);
    check('sent twice: made once, the same answer', ran === 1 && one.answer.made === 1 && two.answer.made === 1 && two.repeat === true, [one, two]);
    check('the same id for another change: refused', (await ask(a, undefined, 'q')).error?.statusCode === 409 && ran === 1);
    const b = randomUUID(); ran = 0;
    await prisma.boutiqueRequest.create({ data: { clientId: C, requestId: b, status: 102, answer: { pending: true }, fingerprint: 'p' } });
    check('still being saved: told to wait', /still being saved/.test((await ask(b)).error?.message) && ran === 0);
    await age(b); const stuck = await ask(b);
    check('the server stopped half-way, asked after 5 minutes: refused, not made again', stuck.error?.statusCode === 409 && /could not confirm/.test(stuck.error.message) && ran === 0, stuck);
    const c = randomUUID(); await ask(c, async () => { throw new Error('the database went away'); }); const after = await ask(c);
    check('the server failed: a repeat is refused, not made again', after.error?.statusCode === 409 && ran === 0, after);
    const d = randomUUID(); await ask(d, async () => { throw Object.assign(new Error('Choose a supplier.'), { statusCode: 400 }); });
    check('refused, then corrected with the same id: made', (await ask(d)).answer?.made === 1);
    const e = randomUUID(); ran = 0; await ask(e, async () => { throw Object.assign(new Error('conflict'), { code: 'P2034' }); });
    check('undone because another save won: a repeat makes it', (await ask(e)).answer?.made === 1);
    const f = randomUUID(); ran = 0; const lost = await ask(f, async () => { ran++; return { status: 201, answer: { made: 'a\u0000b' } }; });
    await age(f); const f2 = await ask(f);
    check('saved, but its answer could not be kept: a repeat is refused, not made again', !lost.error && ran === 1 && f2.error?.statusCode === 409, [String(lost.error), String(f2.error)]);
    const g = randomUUID(); ran = 0; const many = await Promise.all(Array.from({ length: 8 }, () => ask(g, async () => { ran++; await new Promise(x => setTimeout(x, 150)); return { status: 201, answer: { made: 1 } }; })));
    check('eight at one moment: made once', ran === 1 && many.filter(r => !r.error).length === 1, many.map(r => r.error?.message));
  } finally { await shop.remove(); }
  console.log(`\n${passed} passed, ${failed} failed`); if (failed) process.exitCode = 1; await prisma.$disconnect();
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });

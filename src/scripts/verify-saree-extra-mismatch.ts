/**
 * "Extra photo N shows a different saree" never stops a job (owner 9 Dec: "even if they are from the same saree we
 * uploaded, we shouldn't stop"). The runner is real and so is the database (the LOCAL copy); only the studio's answer
 * is played back, because the real studio cannot be made to refuse on cue.
 *   DATABASE_URL=postgresql://postgres:localpw@localhost:55433/inventory DIRECT_URL=<same> npx tsx src/scripts/verify-saree-extra-mismatch.ts
 */
import { prisma } from '../lib/prisma';
import { PhotoJobRunner } from '../services/photo-jobs';
import { mismatchedExtra } from '../services/photo-jobs/runner';
import { catalogTryOnService } from '../services/tryon';

if (!/localhost:55433/.test(process.env.DATABASE_URL || '')) { console.error('refusing: LOCAL database only'); process.exit(1); }
let fails = 0;
const check = (what: string, good: boolean, got?: unknown) => { console.log(`${good ? 'PASS' : 'FAIL'}  ${what}${good ? '' : `  (got ${JSON.stringify(got)})`}`); if (!good) fails++; };
const C = 'verify-suites-tenant';

// What the studio answers next: a refusal before anything starts, or an ERROR frame in the stream.
let answer: () => Response = () => new Response('{}', { status: 500 });
let sent: any = null;
(catalogTryOnService as any).streamGenerateCatalog = async (payload: any) => { sent = payload; return answer(); };
const refuseBefore = (body: object) => () => new Response(JSON.stringify(body), { status: 422, headers: { 'Content-Type': 'application/json' } });
const refuseInStream = (frame: object) => () => new Response(`data: ${JSON.stringify({ type: 'ERROR', ...frame })}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

async function main() {
  const product = await prisma.product.findFirst({ where: { clientId: C, status: 'ACTIVE' }, select: { id: true, variants: { select: { id: true }, take: 1 } } });
  if (!product) throw new Error('no product in the local test shop');
  await prisma.photoJob.deleteMany({ where: { clientId: C, jobKey: { startsWith: 'mismatch-test-' } } });
  const make = (extras: number) => prisma.photoJob.create({ data: {
    clientId: C, productId: product.id, kind: 'SHOTS', productShots: true, status: 'QUEUED', colourName: 'Test', colourKey: 'test',
    variantIds: product.variants.map(v => v.id), sourceImageUrl: 'https://example.invalid/main.jpg', jobKey: `mismatch-test-${Date.now()}-${Math.random()}`,
    category: 'SAREE', modelId: '', viewsTotal: 3,
    extraSourceImageIds: Array.from({ length: extras }, (_, i) => `img-${i + 1}`), extraSourceUrls: Array.from({ length: extras }, (_, i) => `https://example.invalid/extra-${i + 1}.jpg`)
  } });
  const run = async (id: string) => { const j = await prisma.photoJob.findUniqueOrThrow({ where: { id } }); await PhotoJobRunner.runJob({ ...j, status: 'RUNNING', attempts: j.attempts + 1 } as any); return prisma.photoJob.findUniqueOrThrow({ where: { id } }); };

  // 0. the reader
  check('reads the code and the photo number', JSON.stringify(mismatchedExtra({ code: 'SAREE_EXTRA_MISMATCH', error: 'Extra photo 2 (sareeExtras) shows a different saree', details: [{ extra: 2 }] })) === '{"which":2}');
  check('a different error is not a mismatch', mismatchedExtra({ code: 'AI_LIMIT_REACHED', error: 'busy' }) === null);

  // 1. refused BEFORE starting, naming extra photo 2: back in line without it, never FAILED
  let job = await make(3);
  answer = refuseBefore({ code: 'SAREE_EXTRA_MISMATCH', error: 'Extra photo 2 (sareeExtras) shows a different saree from the main photo.', details: [{ extra: 2 }] });
  job = await run(job.id);
  check('refused before start: QUEUED again, not FAILED', job.status === 'QUEUED', job.status);
  check('extra photo 2 is left out, 1 and 3 kept', JSON.stringify(job.extraSourceUrls) === JSON.stringify(['https://example.invalid/extra-1.jpg', 'https://example.invalid/extra-3.jpg']) && JSON.stringify(job.extraSourceImageIds) === '["img-1","img-3"]', job.extraSourceUrls);
  check('the shop is told which one, in words', /^Made without extra photo 2: the photo studio took it for a different saree/.test(job.message ?? ''), job.message);
  check('it can start again at once', job.notBefore === null);

  // 2. claimNext keeps the note while it runs
  const claimed = await PhotoJobRunner.claimNext();
  check('claimNext keeps the "Made without" note', claimed?.id === job.id && /^Made without extra photo 2/.test(claimed?.message ?? ''), claimed && { id: claimed.id, message: claimed.message });
  if (claimed && claimed.id !== job.id) await prisma.photoJob.update({ where: { id: claimed.id }, data: { status: 'QUEUED' } });

  // 3. refused IN THE STREAM, no number given: all extras left out, still not FAILED; the note grows
  answer = refuseInStream({ code: 'SAREE_EXTRA_MISMATCH', error: 'An extra photo shows a different saree.' });
  job = await run(job.id);
  check('refused in the stream: QUEUED again', job.status === 'QUEUED', job.status);
  check('no number given: all extras left out', job.extraSourceUrls.length === 0, job.extraSourceUrls);
  check('the note names both', /^Made without extra photo 2 and the extra photos:/.test(job.message ?? ''), job.message);
  check('the retry was sent without the photo it named before', JSON.stringify(sent?.sareeExtras) === JSON.stringify(['https://example.invalid/extra-1.jpg', 'https://example.invalid/extra-3.jpg']), sent?.sareeExtras);

  // 4. nothing left to leave out: it does not go round forever -- it ends like any other refusal
  answer = refuseBefore({ code: 'SAREE_EXTRA_MISMATCH', error: 'Extra photo 1 shows a different saree.' });
  job = await run(job.id);
  check('no extras left: ends (FAILED), no endless loop', job.status === 'FAILED', job.status);

  // 5. a photo marked as the pallu goes as { image, part }; an unmarked one stays a plain link (on by default, 9 Dec)
  const anyImg = await prisma.productImage.findFirst({ where: { productId: product.id }, select: { id: true } })
    ?? await prisma.productImage.findFirst({ where: { product: { clientId: C } }, select: { id: true } });
  const pallu = await prisma.productImage.create({ data: { productId: product.id, url: 'https://example.invalid/pallu.jpg', imageType: 'GALLERY', slot: 'pallu', storagePath: `${C}/mismatch-test/pallu.jpg` } });
  let j5 = await make(0);
  j5 = await prisma.photoJob.update({ where: { id: j5.id }, data: { extraSourceImageIds: [pallu.id, anyImg?.id ?? 'none'], extraSourceUrls: ['https://example.invalid/pallu.jpg', 'https://example.invalid/plain.jpg'] } });
  answer = () => new Response(JSON.stringify({ error: 'stop here' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  sent = null;
  await run(j5.id);
  check('a pallu-marked extra is sent as { image, part: "pallu" }, an unmarked one as a plain link',
    JSON.stringify(sent?.sareeExtras) === JSON.stringify([{ image: 'https://example.invalid/pallu.jpg', part: 'pallu' }, 'https://example.invalid/plain.jpg']), sent?.sareeExtras);
  await prisma.productImage.delete({ where: { id: pallu.id } });

  await prisma.photoJob.deleteMany({ where: { clientId: C, jobKey: { startsWith: 'mismatch-test-' } } });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
}
main().catch(e => { console.error('ERROR', e); process.exitCode = 1; }).finally(() => prisma.$disconnect().then(() => process.exit(fails ? 1 : process.exitCode ?? 0)));

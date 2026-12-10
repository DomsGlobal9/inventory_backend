/**
 * A BUSY PHOTO STUDIO NEVER ENDS A JOB (30 Nov 2026, owner: "if it says busy it is not restarting, it ends completely
 * -- nothing should stop, nothing should be manual; when the queue is free or the API works, make the photos
 * automatically").
 *
 * The REAL runner (PhotoJobRunner.runJob) against a stand-in for the far-away photo studio -- the one thing that cannot
 * be asked to be busy on demand. Each answer the studio can give is played and the job row is read back:
 *
 *   busy / rate limit / "try again" in the stream, 503 / 429 / 502 / 504 before it, the connection dropping, the studio
 *   going quiet: the job is WAITING (queued, a time to try again, "tries again by itself", nothing charged, not an
 *   attempt); the wait grows for a job that has waited long; after three days a person is told
 *   the month's limit, a photo the studio cannot use: ended, in words (a person must act)
 *   jobs that ENDED on "busy" before today: picked up again by themselves -- not when the shop asked again since, not
 *   one that made some photos, not one stopped by the monthly limit
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-photo-jobs-busy.ts
 */
import { prisma } from '../lib/prisma';
import { PhotoJobRunner, photoJobQueue } from '../services/photo-jobs';
import { catalogTryOnService } from '../services/tryon';
import { makeThrowawayShop, removeShop } from './lib/throwaway-shop';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 500)}`}`);
};

/** The stand-in studio: what the next call answers. */
let answer: () => Promise<Response> = async () => new Response('', { status: 500 });
(catalogTryOnService as any).streamGenerateCatalog = async () => answer();
const sse = (...events: object[]) => new Response(new ReadableStream({
  start(c) { for (const e of events) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`)); c.close(); }
}), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

async function main() {
  const shop = await makeThrowawayShop('PhotoBusy');
  const C = shop.clientId;
  const v = await prisma.productVariant.findUniqueOrThrow({ where: { id: shop.variantId } });
  let n = 0;
  const job = async (o: Record<string, unknown> = {}) => prisma.photoJob.create({
    data: {
      clientId: C, productId: v.productId, kind: 'SHOTS', productShots: true, colourName: 'Light Pink', colourKey: `lp-${++n}`,
      variantIds: [v.id], sourceImageUrl: 'https://example.invalid/saree.jpg', jobKey: `busy-${n}-${Date.now()}`, category: 'SAREE', modelId: 'saree1',
      status: 'RUNNING', attempts: 1, startedAt: new Date(), ...o
    } as any
  });
  const runWith = async (respond: () => Promise<Response>, o: Record<string, unknown> = {}) => {
    answer = respond;
    const j = await job(o);
    await PhotoJobRunner.runJob(j as any);
    return prisma.photoJob.findUniqueOrThrow({ where: { id: j.id } });
  };
  const waiting = (r: any, minMin: number, maxMin: number) => {
    const mins = r.notBefore ? (new Date(r.notBefore).getTime() - Date.now()) / 60_000 : -1;
    return r.status === 'QUEUED' && mins >= minMin - 0.2 && mins <= maxMin + 0.2 && /tries again by itself/.test(r.message ?? '') && /Nothing was made or charged/.test(r.message ?? '') && r.finishedAt === null;
  };

  try {
    console.log('A. "NOT NOW": THE JOB WAITS AND TRIES AGAIN BY ITSELF');
    let r = await runWith(async () => sse({ type: 'ERROR', code: 'AI_LIMIT_REACHED', error: 'Rate limit reached for the model. Please try again later.' }));
    check('the studio says "limit reached, try again" mid-job: waiting (about 3 min), not ended, nothing charged', waiting(r, 3, 3), r);
    check('...the wait is not counted as an attempt', r.attempts === 0, r.attempts);
    r = await runWith(async () => sse({ type: 'ERROR', error: 'The service is at capacity, please retry shortly' }));
    check('"at capacity, retry shortly" with no code: waiting', waiting(r, 3, 3), r);
    r = await runWith(async () => sse({ type: 'ERROR', error: 'The AI provider has reached its spending limit for this service, so generation is unavailable until the limit is raised. Retrying will not help.' }));
    check('the AI provider\'s SPENDING CAP (Swathy, 30 Nov): waiting, asked every 30 min, says what it is (not "busy")', waiting(r, 30, 30) && /spending limit is reached/.test(r.message ?? '') && !/busy/.test(r.message ?? ''), r);
    r = await runWith(async () => new Response(JSON.stringify({ error: { message: 'Your project has exceeded its monthly spending cap' } }), { status: 429 }));
    check('...the same cap as a 429 before the job starts: waiting 30 min, said as the spending limit', waiting(r, 30, 30) && /spending limit/.test(r.message ?? ''), r);
    r = await runWith(async () => sse({ type: 'ERROR', code: 'SERVICE_BUSY', error: 'busy', retryAfterSec: 600 }));
    check('the studio asks for 10 minutes: waits 10', waiting(r, 10, 10), r);
    r = await runWith(async () => new Response(JSON.stringify({ error: 'Service at capacity.' }), { status: 503 }));
    check('503 before anything starts: waiting', waiting(r, 2, 2), r);
    r = await runWith(async () => new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 }));
    check('429 too many requests: waiting', waiting(r, 5, 5), r);
    r = await runWith(async () => new Response('<html>Bad gateway</html>', { status: 502 }));
    check('502 bad gateway (the studio down): waiting', waiting(r, 3, 3), r);
    r = await runWith(async () => new Response('', { status: 504 }));
    check('504 gateway time-out: waiting', waiting(r, 3, 3), r);
    r = await runWith(async () => { throw new TypeError('fetch failed'); });
    check('the connection fails ("fetch failed"): waiting', waiting(r, 2, 2), r);
    r = await runWith(async () => sse({ type: 'ERROR', code: 'AI_LIMIT_REACHED', error: 'limit' }), { createdAt: new Date(Date.now() - 3 * 3600_000) });
    check('a job that has been waiting 3 hours: the next wait is longer (30 min), not every few minutes all day', waiting(r, 30, 30), r);
    r = await runWith(async () => sse({ type: 'ERROR', code: 'AI_LIMIT_REACHED', error: 'limit' }), { createdAt: new Date(Date.now() - 5 * 24 * 3600_000) });
    check('a studio down for 5 days: still waiting, it makes the photos when it is back', waiting(r, 30, 30), r);
    r = await runWith(async () => sse({ type: 'ERROR', code: 'AI_LIMIT_REACHED', error: 'limit' }), { createdAt: new Date(Date.now() - 8 * 24 * 3600_000) });
    check('after a week of trying: ended, so a person sees it', r.status === 'FAILED' && /busy/i.test(r.message ?? ''), r);

    console.log('\nB. LIMITS ARE WAITED OUT (an hour at a time); ONLY A BAD PHOTO ENDS IT');
    r = await runWith(async () => sse({ type: 'ERROR', code: 'MONTHLY_LIMIT_REACHED', error: "This month's limit is used up" }));
    check('the month\'s photo limit reached during a job: waiting (an hour), made by itself once raised', waiting(r, 60, 60) && /made by itself once ScaleEzy raises it/.test(r.message ?? ''), r);
    r = await runWith(async () => new Response(JSON.stringify({ code: 'MONTHLY_LIMIT_REACHED' }), { status: 402 }));
    check('402 (the month\'s limit) before starting: waiting an hour, not ended', waiting(r, 60, 60), r);
    r = await runWith(async () => new Response(JSON.stringify({ error: 'Invalid API Key', code: 'UNAUTHORIZED_API_KEY' }), { status: 401 }));
    check('the shop\'s photo key switched off (401): waiting an hour, made by itself once ScaleEzy fixes it', waiting(r, 60, 60) && /once ScaleEzy fixes it/.test(r.message ?? ''), r);
    r = await runWith(async () => sse({ type: 'ERROR', error: 'The saree image could not be downloaded' }));
    check('a photo the studio cannot open: ended, says choose another photo (a person must act)', r.status === 'FAILED' && /could not be opened/.test(r.message ?? ''), r);

    console.log('\nB2. ASKING FOR PHOTOS WHEN A LIMIT IS ALREADY REACHED (Swathy, 30 Nov: no job was made, nothing could start)');
    await prisma.clientServiceLimit.deleteMany({ where: { clientId: C } }); // a new shop starts with one (10 Dec 2026)
    await prisma.clientServiceLimit.create({ data: { clientId: C, service: 'CATALOG_TRYON', monthlyLimit: 0, updatedByAdmin: 'verify-photo-jobs-busy' } as any });
    await prisma.product.update({ where: { id: v.productId }, data: { dressType: 'Saree' } as any });
    await prisma.productVariant.update({ where: { id: v.id }, data: { colorName: 'Salmon' } });
    await prisma.productImage.create({ data: { productId: v.productId, variantId: v.id, url: 'https://example.invalid/salmon-saree.jpg', imageType: 'GALLERY', isPrimary: true } as any });
    const asked = await photoJobQueue.enqueue({ clientId: C, productId: v.productId, kind: 'VIEWS', colours: ['Salmon'] }).catch((e: any) => ({ error: e?.message ?? e }));
    const made: any = (asked as any).made?.[0];
    check('the shop\'s allowance used up: the job is STILL made, waiting, and the shop is told it waits', !!made && made.status === 'QUEUED' && !!made.notBefore
      && /made by themselves once ScaleEzy raises it/.test(made.message ?? '') && /waiting|made by themselves/.test((asked as any).waiting ?? ''), asked);
    answer = async () => sse({ type: 'COMPLETE' });
    await PhotoJobRunner.runJob({ ...made, status: 'RUNNING', attempts: 1 } as any);
    const still = await prisma.photoJob.findUniqueOrThrow({ where: { id: made.id } });
    check('...when its turn comes and the allowance is still used up: waiting again (an hour), recorded as LIMIT for the console', waiting(still, 60, 60), still);
    await prisma.clientServiceLimit.deleteMany({ where: { clientId: C } });

    console.log('\nC. OUR OWN SERVER RESTARTED IN THE MIDDLE (a redeploy)');
    const old = new Date(Date.now() - 10 * 60_000);
    const cut = await job({ colourName: 'Mint', status: 'RUNNING', attempts: 2, startedAt: old, heartbeatAt: old });
    const cutPartial = await job({ colourName: 'Wine', status: 'RUNNING', attempts: 2, startedAt: old, heartbeatAt: old, shotsDone: 1 });
    await PhotoJobRunner.recoverStranded();
    const [cutNow, cutPartialNow] = await Promise.all([cut, cutPartial].map(x => prisma.photoJob.findUniqueOrThrow({ where: { id: x.id } })));
    check('a job cut off by a restart before its first photo, already on its 2nd try: back in the queue (not given up)', cutNow.status === 'QUEUED' && cutNow.attempts === 0, cutNow);
    check('...one that had made a photo and was on its last try: ended, the made photo kept (not made twice)', cutPartialNow.status === 'FAILED', cutPartialNow.status);

    console.log('\nD. JOBS THAT ALREADY ENDED ON "BUSY" BEFORE TODAY');
    const ended = (o: Record<string, unknown>) => job({ status: 'FAILED', finishedAt: new Date(), attempts: 1, ...o });
    const lp = await ended({ message: 'The photo studio is busy just now. Please try again in a few minutes.', createdAt: new Date(Date.now() - 26 * 3600_000) });
    const partial = await ended({ colourName: 'Rose', viewsDone: 2, message: 'The photo studio is busy just now. The 2 views already made are kept.' });
    const interrupted = await ended({ colourName: 'Plum', message: 'This was interrupted and did not finish. Anything already made is kept -- please run it again.' });
    const monthly = await ended({ colourName: 'Teal', message: "This month's photo limit is used up. Ask ScaleEzy to raise the limit, then try again." });
    const retried = await PhotoJobRunner.retryBusyEndings();
    const [lpNow, partialNow, monthlyNow] = await Promise.all([lp, partial, monthly].map(x => prisma.photoJob.findUniqueOrThrow({ where: { id: x.id } })));
    check('"The Light Pink photographs did not finish: busy" (yesterday): waiting again by itself, nobody taps anything', retried >= 1 && lpNow.status === 'QUEUED' && /tries again by itself/.test(lpNow.message ?? '') && lpNow.attempts === 0, lpNow);
    check('...not one that had made some photos (those are kept, said)', partialNow.status === 'FAILED', partialNow.status);
    check('...and one ended by a restart before its first photo: waiting again too', (await prisma.photoJob.findUniqueOrThrow({ where: { id: interrupted.id } })).status === 'QUEUED');
    check('...not one stopped by the month\'s limit', monthlyNow.status === 'FAILED', monthlyNow.status);
    const gold = await ended({ colourName: 'Gold', message: 'The photo studio is busy just now. Please try again in a few minutes.', createdAt: new Date(Date.now() - 3600_000) });
    await job({ colourName: 'Gold', colourKey: (await prisma.photoJob.findUniqueOrThrow({ where: { id: gold.id } })).colourKey + '', status: 'DONE', finishedAt: new Date(), jobKey: `gold-again-${Date.now()}` });
    await PhotoJobRunner.retryBusyEndings();
    check('...not one the shop has asked for again since (no second set)', (await prisma.photoJob.findUniqueOrThrow({ where: { id: gold.id } })).status === 'FAILED');
    // Ended because ScaleEzy had to act: looked at again 6 hours on, restarted once the shop is allowed.
    const keyOff = await ended({ colourName: 'Coral', finishedAt: new Date(Date.now() - 7 * 3600_000), message: 'Making photos is paused for this shop. Ask ScaleEzy to switch it back on. Nothing was made or charged.' });
    const keyOffNew = await ended({ colourName: 'Lemon', finishedAt: new Date(Date.now() - 3600_000), message: 'Making photos is paused for this shop. Ask ScaleEzy to switch it back on. Nothing was made or charged.' });
    const stopped = await job({ colourName: 'Sky', status: 'CANCELLED', finishedAt: new Date(Date.now() - 7 * 3600_000), message: 'Stopped.' });
    await PhotoJobRunner.retryBusyEndings();
    const [keyOffNow, keyOffNewNow, stoppedNow] = await Promise.all([keyOff, keyOffNew, stopped].map(x => prisma.photoJob.findUniqueOrThrow({ where: { id: x.id } })));
    check('photos paused for the shop, 7 hours ago (product photos, never charged): tried again by itself (ScaleEzy may have switched it on)', keyOffNow.status === 'QUEUED', keyOffNow.status);
    check('...but not one paused only an hour ago (looked at every 6 hours, not every minute)', keyOffNewNow.status === 'FAILED', keyOffNewNow.status);
    check('a job the shop STOPPED is never started again', stoppedNow.status === 'CANCELLED', stoppedNow.status);
    const again = await PhotoJobRunner.retryBusyEndings();
    check('running the pick-up twice changes nothing more', again === 0, again);
  } finally {
    await prisma.photoJob.deleteMany({ where: { clientId: C } });
    await removeShop(C).catch(e => console.error('cleanup failed', e));
  }
}

main()
  .catch(e => { bad++; console.error('CRASH', e); })
  .finally(async () => { console.log(`\n${good} passed, ${bad} problems`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });

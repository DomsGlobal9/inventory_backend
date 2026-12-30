import sharp from 'sharp';
import { MAX_PIXELS } from '../../lib/imagePrep';
import { withHeavySlot } from '../../lib/heavyWork';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { safeMessage } from '../../lib/safeMessage';
import { catalogTryOnService, tryOnUsageService, jobKeyFor, recordTryOnFailure, forgetCatalogLimit } from '../tryon';
import { imageService } from '../image.service';
import { VIEW_ORDER, API_VIEW_TO_LOCAL, isWanted, PRODUCT_SHOTS, PRODUCT_SHOT_LABEL } from './catalog';

/**
 * Doing the work the browser used to do.
 *
 * Everything here was in the page: opening the stream to the photo studio, reading the frames,
 * cropping a contact sheet down to one pose, putting the bytes in storage and registering a row
 * for every size of the colour. It ran for the better part of a minute and it only existed while
 * that tab stayed on that screen.
 *
 * It is the same sequence, moved. Two things had to change in the moving, and both are marked
 * where they happen: the stall timer (a browser going away used to end a hung generation, and
 * nothing does that now) and replacing rather than adding a view (nobody re-ran a generation by
 * accident when it needed somebody sitting there, and a retry after a redeploy does exactly that).
 */

/**
 * How long a stream may say nothing before we give up on it.
 *
 * A generation takes about a minute in total and frames arrive throughout, so four minutes of
 * complete silence is not slowness, it is a stream that has died without closing. Nothing else
 * would ever end it: the socket stays open, and the job would sit on RUNNING forever holding up
 * every other colour that shop has queued.
 */
const STALL_AFTER_MS = 4 * 60 * 1000;

/** How often the row is touched, and the stop flag read. Cheap, and the only way a cancel on another instance reaches us. */
const HEARTBEAT_MS = 10 * 1000;

/**
 * One automatic retry, and no more.
 *
 * Every push redeploys this service, which strands whatever was running. Retrying once is the
 * difference between the shop getting their photographs and coming back to "it did not work,
 * press it again" -- which is the exact experience this whole change exists to remove. Retrying
 * forever would spend a shop's monthly allowance on a generation that may be failing for a
 * reason no amount of trying will fix.
 */
export const MAX_ATTEMPTS = 2;

/** The job kinds this code can run. A worker never claims a kind it does not know (see claimNext). */
export const KNOWN_KINDS = ['VIEWS', 'COLOUR', 'SHOTS'];

/** How many jobs this process runs at once, across all shops. One shop still only ever gets one. */
const MAX_CONCURRENT = 2;

/**
 * Which shops this instance will work for.
 *
 * Empty means all of them, which is what production wants. A development machine points at the
 * production database, so an unscoped laptop would happily claim a real shop's colour, spend
 * their paid generation on it, and strand the job the moment the laptop sleeps. Set to the test
 * shop while testing and a suite cannot reach into somebody's real product.
 */
const ONLY_CLIENTS = String(env.PHOTO_JOBS_ONLY_CLIENTS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

let running = 0;

/** The picture, whether the far end sent the bytes inline or a place to fetch them from. */
async function bytesFor(image: string): Promise<Buffer> {
  if (image.startsWith('data:')) {
    const comma = image.indexOf(',');
    if (comma < 0) throw new Error('The photo studio sent a picture we could not read.');
    return Buffer.from(image.slice(comma + 1), 'base64');
  }
  const res = await fetch(image);
  if (!res.ok) throw new Error('The photo studio sent a picture we could not read.');
  return Buffer.from(await res.arrayBuffer());
}

/**
 * The far end occasionally returns one "view" as a contact sheet -- several near-identical renders
 * side by side on one backdrop -- instead of a single photograph. A real full-body shot is
 * portrait; a composite is landscape, roughly N times wider than one panel. When we see that
 * shape, assume N equal panels and keep the first.
 *
 * The same rule the browser used, done with sharp instead of a canvas. It is better here: the
 * canvas version re-encoded every picture whether it cropped or not, and this returns the
 * original bytes untouched unless there is really something to cut.
 */
/*
 * The photo the right way up (2 Dec 2026). A phone photo is often stored sideways with a "turn me" note (EXIF
 * orientation); a browser obeys it, sharp's measurements and the studio do not -- a tall saree read as wide was taken
 * for a strip of poses and cut, and went to the studio sideways. Turned by its note, the note dropped. A photo with no
 * note (or note 1) is returned untouched, byte for byte.
 */
export async function upright(bytes: Buffer): Promise<Buffer> {
  try {
    const meta = await sharp(bytes, { limitInputPixels: MAX_PIXELS }).metadata();
    if (!meta.orientation || meta.orientation === 1) return bytes;
    return await withHeavySlot(() => sharp(bytes, { limitInputPixels: MAX_PIXELS }).rotate().jpeg({ quality: 90 }).toBuffer());
  } catch {
    return bytes;   // rather the original than nothing
  }
}

export async function keepFirstPoseOnly(bytes: Buffer): Promise<Buffer> {
  try {
    const meta = await sharp(bytes, { limitInputPixels: MAX_PIXELS }).metadata();
    if (!meta.width || !meta.height) return bytes;

    const ratio = meta.width / meta.height;
    if (ratio <= 1.15) return bytes;                       // an ordinary portrait shot

    const panels = Math.round(ratio / 0.75) || 1;          // ~0.75 = one full-body portrait
    if (panels <= 1) return bytes;

    return await withHeavySlot(() => sharp(bytes, { limitInputPixels: MAX_PIXELS })
      .extract({ left: 0, top: 0, width: Math.floor(meta.width / panels), height: meta.height })
      .jpeg({ quality: 85 })
      .toBuffer());
  } catch {
    return bytes;   // rather the original than nothing
  }
}

type Job = Awaited<ReturnType<typeof prisma.photoJob.findFirstOrThrow>>;

/**
 * Saves one view against every size of the colour, and says how many stuck.
 *
 * The bytes go up ONCE and several rows point at them: red/S, red/M and red/L are one colour
 * with one photograph, and uploading it per size would store three copies of identical bytes.
 * imageService.deleteImage already knows this -- it removes the file only when the last row
 * using it goes.
 */
async function saveView(job: Job, view: string, image: string, superseded: Set<string>, shot = false): Promise<number> {
  // A product shot is one picture by design (no model, no contact sheet): kept as sent.
  // Upright first: measured and cut as the shop sees it, not as the camera stored it.
  const cropped = shot ? await upright(await bytesFor(image)) : await keepFirstPoseOnly(await upright(await bytesFor(image)));
  const stored = await imageService.storeBytes(
    job.productId, job.clientId, `${view}.jpg`, cropped, 'image/jpeg'
  );

  /*
   * The flat-lay this was made from may have been deleted while the job ran. Checked rather than
   * assumed, because addImage refuses a generatedFromId it cannot find and would turn a deleted
   * reference into a failed view. Losing the note of where a picture came from is a small thing;
   * losing the picture is not.
   */
  const sourceStillThere = job.sourceImageId
    ? (await prisma.productImage.count({ where: { id: job.sourceImageId, productId: job.productId } })) > 0
    : false;

  // Product shots come after the three views.
  const order = shot ? VIEW_ORDER.length + PRODUCT_SHOTS.indexOf(view) : VIEW_ORDER.indexOf(view);
  let saved = 0;

  for (const variantId of job.variantIds) {
    /*
     * Replacing, not adding. A job retried after a redeploy generates all the views again, and
     * appending them would leave the colour with eight photographs: two fronts, two backs, and
     * no way for the shop to tell which is which.
     *
     * The old row is noted here and removed only once the whole job is over, NOT the moment its
     * replacement lands. That matters since a colour stopped part-way is now re-run from the
     * front view it already has: that front view is this job's source, the far end fetches it by
     * URL, and deleting the file the moment view one arrived would pull the source out from
     * under views two, three and four. Waiting costs a few seconds of the colour showing both
     * the old picture and the new one; not waiting risks the rest of the set.
     */
    const previous = await prisma.productImage.findMany({
      where: { productId: job.productId, variantId, generated: true, view },
      select: { id: true }
    });

    try {
      await imageService.addImage(job.productId, job.clientId, {
        variantId,
        url: stored.publicUrl,
        storagePath: stored.storagePath,
        fileName: stored.fileName,
        fileSize: stored.fileSize,
        altText: shot ? `${job.colourName}, ${(PRODUCT_SHOT_LABEL[view] ?? view).toLowerCase()}` : `${job.colourName}, ${view} view`,
        // The front leads. If the front never arrives, whatever came first leads instead, so a
        // half-finished colour still has a main photograph rather than none.
        // A product shot never leads: the model's front view is the colour's main photograph.
        isPrimary: !shot && (view === 'front' || job.viewsDone === 0),
        imageType: 'GALLERY',
        generated: true,
        view,
        ...(sourceStillThere && job.sourceImageId ? { generatedFromId: job.sourceImageId } : {}),
        orderIndex: order < 0 ? 0 : order
      });
      saved++;
    } catch (err: any) {
      // That size was deleted while this ran. The other sizes of the colour are still worth
      // saving, so this is noted and stepped over rather than ending the job.
      console.warn(`[photo-jobs] ${job.id}: could not save ${view} against variant ${variantId}:`, err?.message);
      continue;
    }

    for (const old of previous) superseded.add(old.id);
  }

  return saved;
}

/**
 * Removes the pictures this job replaced, once it can no longer need them.
 *
 * Run whatever the outcome, including a cancel: a view that really was replaced should not be
 * left behind as a duplicate just because the job stopped after it. Anything that is now gone
 * anyway is ignored -- this is tidying, and it must never be the reason a finished job reports
 * a failure.
 */
async function removeSuperseded(job: Job, superseded: Set<string>) {
  for (const id of superseded) {
    await imageService.deleteImage(id, job.clientId).catch(() => { /* already gone */ });
  }
}

/**
 * What to say when somebody pressed Stop.
 *
 * In one place because there are two ways out of a cancelled generation and they must not say
 * different things. Aborting the fetch throws out of reader.read(), so the catch below is the
 * path a real Stop almost always takes -- and it was the one saying a bare "Stopped." while the
 * sentence that mentioned the two views already saved sat on the branch that hardly ever runs.
 * The shop pressed Stop knowing they had photographs coming; what they need told is how many
 * they kept.
 */
function stoppedMessage(viewsSaved: number, shotsSaved = 0): string {
  const kept = viewsSaved + shotsSaved;
  if (kept === 0) return 'Stopped before anything was made.';
  const what = shotsSaved === 0 ? (viewsSaved === 1 ? 'view' : 'views') : viewsSaved === 0 ? (shotsSaved === 1 ? 'product photo' : 'product photos') : 'photos';
  return kept === 1 ? `Stopped. The one ${what} already made is kept.` : `Stopped. The ${kept} ${what} already made are kept.`;
}

/**
 * The studio's refusal BEFORE anything is made (its gateway answers with JSON instead of a stream), in the shop's
 * words (26 Nov 2026, owner: "their billing errors should show too, if the limit is done"). Nothing was made or
 * charged in any of these, and the message says what to do. The gateway's own words are kept for the console only.
 */
export function studioRefusal(status: number, body: string): string {
  let j: any = null;
  try { j = JSON.parse(body); } catch { /* a proxy's page, or nothing */ }
  const code = String(j?.error?.code ?? j?.code ?? '');
  const text = String(j?.error?.message ?? j?.message ?? j?.error ?? '');
  const wait = Number(j?.retryAfterSec ?? j?.error?.retryAfterSec);
  const inMinutes = Number.isFinite(wait) && wait > 0 ? (wait < 90 ? 'in a minute' : `in about ${Math.ceil(wait / 60)} minutes`) : 'in a few minutes';
  if (status === 402 || code === 'MONTHLY_LIMIT_REACHED' || /month'?s limit|monthly limit/i.test(text)) {
    return "This month's photo limit is used up, so nothing was made or charged. Ask ScaleEzy to raise the limit, then try again.";
  }
  if (status === 429 && /daily/i.test(text)) return "Today's limit for making photos is reached. Nothing was made or charged. Please try again tomorrow.";
  if (status === 429 && /per hour|hourly|generation limit/i.test(text)) {
    return `The hourly limit for making photos is used up. Nothing was made or charged. Please try again ${inMinutes}.`;
  }
  if (status === 429) return `The photo studio is busy just now. Nothing was made or charged. Please try again ${inMinutes}.`;
  if (status === 403 && /suspended|disabled|inactive|not active/i.test(text)) return 'Making photos is paused for this shop. Ask ScaleEzy to switch it back on. Nothing was made or charged.';
  if (status === 401 && /expired|revoked|inactive/i.test(text)) return "This shop's photo key has expired or was turned off. Ask ScaleEzy for a new one. Nothing was made or charged.";
  if (status === 401 || status === 403) return 'Making photos is not set up for this shop yet. Ask ScaleEzy to switch it on. Nothing was made or charged.';
  if (status === 503) return `The photo studio is busy just now. Nothing was made or charged. Please try again ${inMinutes}.`;
  if (status === 504) return 'The photo studio took too long to answer. Nothing was charged. Please try again.';
  if (status === 413) return 'That photo is too large for the photo studio. Choose a smaller photo of this saree and try again.';
  if (code === 'ALREADY_DELIVERED' || status === 409) return 'These photos were already made. Open the Images tab to see them.';
  if (status === 400 || status === 413 || status === 424) return 'The photo studio could not use these photos. Choose another photo of this saree and try again. Nothing was made or charged.';
  return 'The photo studio could not be reached just now. Your photos are safe -- please try again in a minute.';
}

/**
 * What a refusal before the stream means for the job: WAIT and try again (busy, a daily or short-burst limit), REFUSED
 * for every job of this shop until someone changes something (the monthly limit, a key or shop switched off), or
 * OTHER (this one job: a bad photo, a gateway page).
 */
export function refusalKind(status: number, body: string): { kind: 'WAIT'; waitMs: number; why: string } | { kind: 'REFUSED' } | { kind: 'OTHER' } {
  let j: any = null;
  try { j = JSON.parse(body); } catch { /* not JSON */ }
  const code = String(j?.error?.code ?? j?.code ?? '');
  const text = String(j?.error?.message ?? j?.message ?? j?.error ?? '');
  const after = Number(j?.retryAfterSec ?? j?.error?.retryAfterSec);
  const sec = (fallback: number) => (Number.isFinite(after) && after > 0 ? Math.min(after, 6 * 3600) : fallback) * 1000;
  if (status === 402 || code === 'MONTHLY_LIMIT_REACHED') return { kind: 'REFUSED' };
  if (status === 401 || status === 403 || code === 'UNAUTHORIZED_API_KEY' || code === 'ACCESS_DENIED') return { kind: 'REFUSED' };
  if (/spending (limit|cap)|spend cap|exceeded its monthly spending/i.test(text) || code === 'PROVIDER_LIMIT_REACHED') {
    return { kind: 'WAIT', waitMs: sec(30 * 60), why: "Making photos is paused: the photo service's spending limit is reached. ScaleEzy is raising it, and your photos are made by themselves once it is." };
  }
  if (status === 429 && /daily/i.test(text)) return { kind: 'WAIT', waitMs: sec(60 * 60), why: "Today's limit for making photos is reached." };
  if (status === 429 && /per hour|hourly/i.test(text)) return { kind: 'WAIT', waitMs: sec(20 * 60), why: 'The hourly limit for making photos is reached.' };
  if (status === 429) return { kind: 'WAIT', waitMs: sec(5 * 60), why: 'The photo studio asked us to slow down.' };
  if (status === 503 || code === 'SERVICE_BUSY' || code === 'SERVICE_UNAVAILABLE') return { kind: 'WAIT', waitMs: sec(2 * 60), why: 'The photo studio is busy just now.' };
  // A gateway that is down or too slow to answer (30 Nov 2026): nothing was made, so wait and try again too.
  if (status === 502 || status === 504) return { kind: 'WAIT', waitMs: sec(3 * 60), why: 'The photo studio could not be reached just now.' };
  return { kind: 'OTHER' };
}

/**
 * An ERROR the studio sends DURING a job (30 Nov 2026, owner: "when it is busy, nothing should be manual -- when the
 * queue is free or the API works it needs to make the photos automatically"). Busy, a rate or burst limit, a time-out,
 * "try again": the job waits and tries again by itself. Only what a person must change (the month's limit, a photo the
 * studio cannot use) ends it.
 */
export function streamErrorKind(data: { code?: unknown; error?: unknown; retryAfterSec?: unknown }): { kind: 'WAIT'; waitMs: number; why: string } | { kind: 'OTHER' } {
  const code = String(data.code ?? '');
  const text = typeof data.error === 'string' ? data.error : JSON.stringify(data.error ?? '');
  const after = Number(data.retryAfterSec);
  const sec = (fallback: number) => (Number.isFinite(after) && after > 0 ? Math.min(after, 6 * 3600) : fallback) * 1000;
  if (code === 'MONTHLY_LIMIT_REACHED' || /month'?s limit|monthly limit/i.test(text)) return { kind: 'WAIT', waitMs: sec(60 * 60), why: "This month's photo limit is reached. It is made by itself once ScaleEzy raises it." };
  // The AI provider's own SPENDING CAP (30 Nov 2026: Swathy's jobs said "busy" all morning; the real words were "the AI
  // provider has reached its spending limit... until the limit is raised"). Only ScaleEzy can raise it; the job waits
  // and asks every 30 minutes, so it is made by itself the moment the cap is raised.
  if (code === 'PROVIDER_LIMIT_REACHED' || /spending (limit|cap)|spend cap|exceeded its monthly spending/i.test(text)) {
    return { kind: 'WAIT', waitMs: sec(30 * 60), why: "Making photos is paused: the photo service's spending limit is reached. ScaleEzy is raising it, and your photos are made by themselves once it is." };
  }
  if (/daily/i.test(text) && /limit/i.test(text)) return { kind: 'WAIT', waitMs: sec(60 * 60), why: "Today's limit for making photos is reached." };
  if (['AI_LIMIT_REACHED', 'SERVICE_BUSY', 'SERVICE_UNAVAILABLE', 'RATE_LIMITED', 'TOO_MANY_REQUESTS', 'TIMEOUT', 'UPSTREAM_TIMEOUT', 'OVERLOADED'].includes(code)
    || /busy|capacity|overload|rate.?limit|too many|try again|temporar|unavailable|timed? ?out|limit reached|quota|resource.?exhausted/i.test(text)) {
    return { kind: 'WAIT', waitMs: sec(3 * 60), why: 'The photo studio is busy just now.' };
  }
  return { kind: 'OTHER' };
}

/** How long a waiting job keeps trying by itself before a person is asked (from when it was asked for): 7 days -- a studio
 *  that is down for a long weekend still gets the photos made when it is back (owner: "nothing should stop"). */
export const KEEP_TRYING_FOR_MS = 7 * 24 * 60 * 60_000;
/** Waits grow with the job's age, so a long outage is not asked every few minutes all day. */
export function nextWaitMs(createdAt: Date, suggested: number, now = Date.now()) {
  const age = now - new Date(createdAt).getTime();
  const floor = age < 30 * 60_000 ? 0 : age < 2 * 3600_000 ? 10 * 60_000 : 30 * 60_000;
  return Math.max(suggested, floor);
}

/**
 * The photo studio's error, in the shop's words (26 Nov 2026, owner: "a backend error should not show here").
 * The studio writes for developers -- field names in brackets, "HTTP 404", codes in capitals -- so its text is shown
 * only when it reads as a plain sentence, and the cases a shop can act on get our own sentence naming the photo.
 */
export function studioWords(data: { code?: unknown; error?: unknown; details?: any[] }): string {
  const code = String(data.code ?? '');
  const text = typeof data.error === 'string' ? data.error : '';
  const extraNo = Number(data.details?.[0]?.extra) || Number((/Extra photo (\d)/.exec(text) ?? [])[1]) || null;
  const which = extraNo ? `Extra photo ${extraNo}` : null;
  if (code === 'SAREE_EXTRA_MISMATCH') {
    return `${which ?? 'One of the extra photos'} shows a different saree from the main photo. Untick it, or tick only photos of this saree, and try again. Nothing was made or charged.`;
  }
  if (/(?:could not|cannot|can't|couldn't) be (?:downloaded|read|opened|fetched)/i.test(text)) {
    if (which) return `${which} could not be opened by the photo studio. Untick it, or add that photo again, and try again.`;
    if (/blouse/i.test(text)) return 'The blouse photo could not be opened by the photo studio. Add it again and try again.';
    if (/front ?view/i.test(text)) return 'The front view could not be opened by the photo studio. Please try again.';
    return 'The main photo could not be opened by the photo studio. Choose another photo of this saree, or add it again, and try again.';
  }
  if (code === 'MONTHLY_LIMIT_REACHED' || /month'?s limit|monthly limit/i.test(text)) return "This month's photo limit is used up. Ask ScaleEzy to raise the limit, then try again.";
  if (code === 'PROVIDER_LIMIT_REACHED' || /spending (limit|cap)|spend cap|exceeded its monthly spending/i.test(text)) return "Making photos is paused: the photo service's spending limit is reached. Ask ScaleEzy to raise it.";
  if (code === 'AI_LIMIT_REACHED' || /limit|quota|too many|rate/i.test(text)) return 'The photo studio is busy just now. Please try again in a few minutes.';
  if (code === 'CANCELLED') return 'Stopped.';
  const technical = /\([a-z][A-Za-z]*\)|HTTP \d|\b[A-Z]{2,}_[A-Z_]+\b|\b(?:api|endpoint|stream|pipeline|json|token|payload|undefined|null)\b/i;
  if (!text || technical.test(text)) return 'The photo studio could not finish this one. Please try again.';
  return safeMessage(text, 'The photo studio could not finish this one. Please try again.');
}

/** Writes down how it ended. Tolerates the row having been deleted with its product. */
/*
 * "Extra photo 2 shows a different saree" (owner 9 Dec: "even if they are from the same saree we uploaded, we shouldn't
 * stop"). The studio's same-saree check takes a pallu or border close-up for another saree. The shop says it is this
 * saree, so the job never stops on it: the photo it named (or all the extras, if it named none) is left out and the job
 * goes straight back in line -- the studio charges nothing for a refusal. Each try has fewer extras, so it ends. The
 * shop is told which photo was left out, in the finished job's message (kept across the retry by claimNext).
 */
const LEFT_OUT = 'Made without ';
export function mismatchedExtra(raw: unknown): { which: number | null } | null {
  let data: any = raw;
  if (typeof raw === 'string') { try { data = JSON.parse(raw); } catch { data = { error: raw }; } }
  const code = String(data?.code ?? data?.error?.code ?? '');
  const text = typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : '';
  if (code !== 'SAREE_EXTRA_MISMATCH' && !/SAREE_EXTRA_MISMATCH/.test(typeof raw === 'string' ? raw : '')) return null;
  const n = Number(data?.details?.[0]?.extra) || Number((/Extra photo (\d)/.exec(text) ?? [])[1]) || null;
  return { which: n };
}

async function finish(id: string, status: string, message: string | null) {
  try {
    await prisma.photoJob.update({
      where: { id },
      data: { status, message, finishedAt: new Date(), cancelRequested: false }
    });
  } catch (err: any) {
    // P2025: the product was deleted while this ran, and the job went with it. Nothing to record.
    if (err?.code !== 'P2025') throw err;
  }
}

export class PhotoJobRunner {

  /**
   * Takes the oldest queued job that belongs to a shop with nothing already running.
   *
   * The claim is a conditional update -- RUNNING only where it is still QUEUED -- and the count
   * it returns is what tells us whether we got it. Two instances reading the same row a
   * millisecond apart both see QUEUED; only one of them changes it, and the other is told it
   * changed nothing and moves on. Reading and then writing without that condition is the bug
   * that looks fine on one server and doubles every bill on two.
   *
   * One at a time per shop is deliberate and is not about load. Four colours at once is four
   * generations charged inside a minute, before anybody has seen whether the first is any good.
   */
  static async claimNext(): Promise<Job | null> {
    // A fragment rather than two copies of the query: the shape of the claim is the part that
    // must not drift, and it is the part that is easy to get subtly different between branches.
    const scope = ONLY_CLIENTS.length
      ? Prisma.sql`AND j."client_id" IN (${Prisma.join(ONLY_CLIENTS)})`
      : Prisma.empty;

    const rows = await prisma.$queryRaw<{ id: string; message: string | null }[]>`
      SELECT j."id", j."message" FROM "photo_jobs" j
      WHERE j."status" = 'QUEUED'
        AND (j."not_before" IS NULL OR j."not_before" <= now())
        -- Only the kinds this code knows. Found live 26 Nov 2026: during Render's switch-over the OLD instance's worker
        -- claimed a new SHOTS job, did not know the kind, and made a paid three-view set instead. A kind added later
        -- waits for the code that knows it.
        AND j."kind" IN (${Prisma.join(KNOWN_KINDS)})
        ${scope}
        AND NOT EXISTS (
          SELECT 1 FROM "photo_jobs" r
          WHERE r."client_id" = j."client_id" AND r."status" = 'RUNNING'
        )
      ORDER BY j."created_at" ASC
      LIMIT 1
    `;
    if (!rows.length) return null;

    const claimed = await prisma.photoJob.updateMany({
      where: { id: rows[0].id, status: 'QUEUED' },
      data: {
        status: 'RUNNING',
        notBefore: null,
        // A "Made without extra photo N" note stays until the job finishes and says it.
        message: rows[0].message?.startsWith(LEFT_OUT) ? rows[0].message : null,
        startedAt: new Date(),
        heartbeatAt: new Date(),
        attempts: { increment: 1 }
      }
    });
    if (claimed.count !== 1) return null;   // somebody else got there first

    return prisma.photoJob.findUnique({ where: { id: rows[0].id } });
  }

  /**
   * Runs one job to the end.
   *
   * Always finishes the row, whatever happens -- a job that throws its way out of here without
   * writing a status is a shop watching "being made" forever.
   */
  static async runJob(job: Job): Promise<void> {
    // A job queued before the back view was dropped (29 Oct) still carries the old total of 4. Put
    // right before it runs, so the screen counts to 3 and a whole set is not called "3 of 4".
    if (job.kind !== 'SHOTS' && job.viewsTotal !== VIEW_ORDER.length) {
      job = await prisma.photoJob.update({ where: { id: job.id }, data: { viewsTotal: VIEW_ORDER.length } });
    }

    /*
     * Not now, nothing made: back in the queue to try again by itself (30 Nov 2026). The wait is not an attempt, so a
     * job that waits often is never given up as if it had broken. False when it has been trying for a day: then a
     * person is told.
     */
    const waitAgain = async (why: string, suggestedMs: number, raw: unknown, code = 'STUDIO_WAIT') => {
      if (Date.now() - new Date(job.createdAt).getTime() >= KEEP_TRYING_FOR_MS) return false;
      const at = new Date(Date.now() + nextWaitMs(job.createdAt, suggestedMs));
      // The console still sees it (an outage shows as many of these); the shop is only told it is waiting.
      recordTryOnFailure({
        clientId: job.clientId, service: 'CATALOG_TRYON', place: 'PHOTO_JOB', code, error: raw,
        shownMessage: `${why} Tries again by itself.`, productId: job.productId, jobId: job.id, attempt: job.attempts
      });
      await prisma.photoJob.update({
        where: { id: job.id },
        data: { status: 'QUEUED', notBefore: at, startedAt: null, heartbeatAt: null, finishedAt: null, cancelRequested: false, attempts: Math.max(0, job.attempts - 1),
          message: `${why} Nothing was made or charged. It tries again by itself at ${at.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.` }
      }).catch(() => undefined);
      console.warn(`[photo-jobs] ${job.id}: wait and try again at ${at.toISOString()}:`, String(typeof raw === 'string' ? raw : JSON.stringify(raw ?? '')).slice(0, 300));
      return true;
    };

    // The studio took an extra photo for another saree: left out, and straight back in line (see mismatchedExtra).
    const retryWithout = async (m: { which: number | null }) => {
      const ids = [...(job.extraSourceImageIds ?? [])], urls = [...(job.extraSourceUrls ?? [])];
      if (!urls.length) return false;
      const idx = m.which && m.which <= urls.length ? m.which - 1 : null;
      const said = idx === null ? 'the extra photos' : `extra photo ${idx + 1}`;
      const before = job.message?.startsWith(LEFT_OUT) ? job.message.split(':')[0] + ` and ${said}` : `${LEFT_OUT}${said}`;
      await prisma.photoJob.update({
        where: { id: job.id },
        data: {
          status: 'QUEUED', notBefore: null, startedAt: null, heartbeatAt: null, finishedAt: null, cancelRequested: false,
          attempts: Math.max(0, job.attempts - 1),
          extraSourceImageIds: idx === null ? [] : ids.filter((_, i) => i !== idx),
          extraSourceUrls: idx === null ? [] : urls.filter((_, i) => i !== idx),
          message: `${before}: the photo studio took it for a different saree. Nothing was charged for that try.`
        }
      }).catch(() => undefined);
      console.warn(`[photo-jobs] ${job.id}: studio said ${said} is another saree; trying again without it`);
      return true;
    };

    // Every FAILED ending: what the shop is told, and the far end's own words for the console.
    const fail = async (shown: string, error: unknown, more: { httpStatus?: number; code?: string } = {}) => {
      recordTryOnFailure({
        clientId: job.clientId, service: 'CATALOG_TRYON', place: 'PHOTO_JOB', error, shownMessage: shown,
        productId: job.productId, jobId: job.id, attempt: job.attempts, ...more
      });
      await finish(job.id, 'FAILED', shown);
    };

    // Product photos only are not charged by the studio (catalog c1650d0, 26 Nov 2026): they take nothing from the
    // shop's allowance and are not counted as generations. Everything else is, as before.
    const shotsOnly = job.kind === 'SHOTS';
    // Counted apart, to be seen: never against the shop's limit (10 Dec 2026).
    const usage = shotsOnly
      ? { record: (c: string, o: { completed?: boolean; failed?: boolean }) => tryOnUsageService.recordShots(c, o) } as unknown as typeof tryOnUsageService
      : tryOnUsageService;

    // Checked before anything is started, so a shop out of allowance is told rather than charged.
    try {
      await (shotsOnly ? tryOnUsageService.assertSwitchedOn(job.clientId) : tryOnUsageService.assertWithinLimit(job.clientId));
    } catch (err: any) {
      // 30 Nov 2026: the allowance used up is waited out (looked at every hour), never an ending the shop must retry.
      const waits = err?.switchedOff
        ? 'Making photos is switched off for your shop. It is made by itself once ScaleEzy switches it on.'
        : "This month's photo allowance for your shop is used up. It is made by itself once ScaleEzy raises it.";
      if (await waitAgain(waits, 60 * 60_000, err?.message ?? err, 'LIMIT')) return;
      await fail(safeMessage(err?.message, 'This shop has used its picture generations for the month.'), err?.message ?? err,
        { code: 'LIMIT', httpStatus: err?.statusCode });
      return;
    }

    // A COLOUR job is a colour variant; a VIEWS job is a four-view catalog. Every outcome below is
    // recorded with it, so the console can show the two apart (usage.service, record()).
    const isColour = job.kind === 'COLOUR';

    const abort = new AbortController();
    let stopped = false;            // the shop pressed stop
    let stalled = false;            // the stream went quiet and we gave up on it
    let viewsSaved = 0;
    // Product shots (sarees): saved, failed, and those our own check flagged as differing from the saree.
    let shotsSaved = 0;
    const shotsFailed: string[] = [];
    const shotsToCheck: string[] = [];
    let shotsUnsaved = 0;   // made by the studio, but every size of the colour had gone
    let lastFrameAt = Date.now();
    // Pictures this run has replaced. Held until the very end -- see saveView.
    const superseded = new Set<string>();

    // One timer does both jobs: says we are still alive, and reads the stop flag. The flag is how
    // a cancel arriving on ANOTHER instance reaches this loop -- there is no other channel.
    const heartbeat = setInterval(async () => {
      if (Date.now() - lastFrameAt > STALL_AFTER_MS) {
        stalled = true;
        abort.abort();
        return;
      }
      try {
        const row = await prisma.photoJob.findUnique({
          where: { id: job.id },
          select: { cancelRequested: true }
        });
        // The row is gone (its product was deleted) or the shop pressed stop. Either way, stop.
        if (!row || row.cancelRequested) { stopped = true; abort.abort(); return; }
        await prisma.photoJob.update({ where: { id: job.id }, data: { heartbeatAt: new Date() } });
      } catch { /* a missed heartbeat is not worth ending a generation over */ }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    try {
      // More photos of the same saree: the pallu and border are copied from them, not guessed.
      // A photo the shop marked as the pallu / border / work goes as { image, part } so the studio copies it, not guesses
      // (9 Dec). The catalog service takes that shape since a91e445 went live (9 Dec); on by default, in the code (owner:
      // "do in backend only, no Render"). CATALOG_SAREE_PARTS=0 would send plain links again, as before.
      let sareeExtras: (string | { image: string; part: string })[] = job.extraSourceUrls ?? [];
      if (process.env.CATALOG_SAREE_PARTS !== '0' && job.extraSourceImageIds?.length) {
        const rows = await prisma.productImage.findMany({ where: { id: { in: job.extraSourceImageIds } }, select: { id: true, slot: true } });
        sareeExtras = (job.extraSourceUrls ?? []).map((url, i) => {
          const part = rows.find(r => r.id === job.extraSourceImageIds[i])?.slot;
          return part && ['pallu', 'border', 'work'].includes(part) ? { image: url, part } : url;
        });
      }
      const extras = sareeExtras.length ? { sareeExtras } : {};
      const upstream = await catalogTryOnService.streamGenerateCatalog(shotsOnly
        ? {
          // A saree's 3 product photos only: no model, so no modelId; its own front view where it has one.
          category: 'SAREE',
          saree: job.sourceImageUrl,
          ...extras,
          ...(job.referenceUrls && typeof job.referenceUrls === 'object' ? job.referenceUrls : {}),
          ...(job.frontViewUrl ? { frontView: job.frontViewUrl } : {}),
          productShotsOnly: true,
          clientId: jobKeyFor(job.clientId, job.jobKey)
        }
        : {
          modelId: job.modelId,
          category: job.category,
          // A URL, not bytes: the far end fetches it itself.
          saree: job.sourceImageUrl,
          /*
           * The other pieces the shop photographed: the blouse, or the top and bottom.
           *
           * The photos step has always asked for these separately and only the one image was
           * ever sent, so the model was dressed in whatever happened to be draped in the main
           * photograph. The far end takes each of these as its own reference and ignores what
           * shows in that one.
           *
           * Spread, so a piece that was never photographed is ABSENT rather than null: each
           * field is read as "a reference has been provided", and an empty one is not one.
           */
          ...(job.referenceUrls && typeof job.referenceUrls === 'object' ? job.referenceUrls : {}),
          // Only a colour job recolours. Border and blouse are deliberately left alone -- they
          // are usually a contrast the shop chose, and recolouring them sells a garment that
          // does not exist.
          ...(job.kind === 'COLOUR'
            ? { color: { name: job.colourName, hex: (job.colourHex || '').toLowerCase() || undefined } }
            : {}),
          // A saree's three views also make the 3 product photos (no model): the studio's own flag.
          ...(job.productShots ? { productShots: true } : {}),
          ...extras,
          // The job's name at the far end, which is also what cancelling it has to say. The
          // tenant is put in front here and never by whoever asked for the job.
          clientId: jobKeyFor(job.clientId, job.jobKey)
        },
        abort.signal,
        job.clientId
      );

      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => '');
        const mismatch = mismatchedExtra(text);
        if (mismatch && await retryWithout(mismatch)) return;
        const verdict = refusalKind(upstream.status, text);
        // Busy, or a daily / short-burst limit: not a failure. The job waits and tries again by itself.
        if (verdict.kind === 'WAIT' && await waitAgain(verdict.why, verdict.waitMs, `HTTP ${upstream.status}: ${text}`)) return;
        // 30 Nov 2026: the month's limit, or the shop's photo key switched off, is waited out too: looked at every hour
        // and made by itself once ScaleEzy fixes it -- never an ending somebody has to retry by hand.
        if (verdict.kind === 'REFUSED') {
          if (upstream.status === 402) forgetCatalogLimit();
          const said = studioRefusal(upstream.status, text).replace(/ ?(Ask ScaleEzy[^.]*\.|Nothing was made or charged\.)/g, '').trim();
          if (await waitAgain(`${said} It is made by itself once ScaleEzy fixes it.`, 60 * 60_000, `HTTP ${upstream.status}: ${text}`, upstream.status === 402 ? 'STUDIO_LIMIT' : 'STUDIO_REFUSED')) return;
        }
        // Nothing was made: a refusal is never counted against the shop's allowance.
        if (verdict.kind !== 'REFUSED') void usage.record(job.clientId, { started: true, failed: true, colour: isColour });
        // Kept where we can read it; the shop is told the one thing they can act on. The far
        // end's own words go in the log, never on a shop owner's screen.
        console.error(`[photo-jobs] ${job.id}: upstream refused (${upstream.status}):`, text.slice(0, 500));
        const shown = studioRefusal(upstream.status, text);
        await fail(shown, text || `HTTP ${upstream.status} with no body`, { httpStatus: upstream.status, code: upstream.status === 402 ? 'STUDIO_LIMIT' : 'STUDIO_REFUSED' });
        // A limit, or a shop the gateway will not serve: every other job of this shop waiting in line would be refused
        // the same way. Stopped now, in one go, with the same sentence -- one notice, not one per saree.
        if (verdict.kind === 'REFUSED') {
          if (upstream.status === 402) forgetCatalogLimit();
          const stoppedRest = await prisma.photoJob.updateMany({
            where: { clientId: job.clientId, status: 'QUEUED', id: { not: job.id } },
            data: { status: 'FAILED', message: `Not started. ${shown}`, finishedAt: new Date() }
          });
          if (stoppedRest.count) console.warn(`[photo-jobs] ${job.id}: ${stoppedRest.count} waiting job(s) of ${job.clientId} stopped: ${upstream.status}`);
        }
        return;
      }

      void usage.record(job.clientId, { started: true, colour: isColour });

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let upstreamError: string | null = null;
      let upstreamRaw: string | null = null;   // the far end's own words, for the console
      let upstreamWait: ReturnType<typeof streamErrorKind> | null = null;
      let upstreamMismatch: { which: number | null } | null = null;
      // Catalog 5e7e422: an untagged extra that looks like another saree is left out there and the job goes on; it says
      // which in COMPLETE.extrasIgnored (1-based place in sareeExtras). Told to the shop like our own retry note.
      let extrasIgnored: number[] = [];   // "extra photo N is another saree": try without it   // "not now" (busy, a limit) or a real failure

      // The same three traps the browser reader had to get right: keepalive comment lines that
      // are not events, a frame split across two network chunks, and views arriving one at a
      // time rather than all at the end.
      reading: while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        lastFrameAt = Date.now();

        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data: ')) continue;

            let data: any;
            try { data = JSON.parse(line.slice(6)); } catch { continue; }

            if (data.type === 'VIEW_READY') {
              const name = String(data.view ?? '').toLowerCase();
              const view = API_VIEW_TO_LOCAL[name] || name;
              // A back view from a studio not yet redeployed: not kept, not counted (29 Oct).
              if (!isWanted(view)) continue;
              const saved = await saveView(job, view, data.image, superseded);
              if (saved === 0) {
                // Every size of this colour has gone. There is nowhere left to put the
                // photographs, so carrying on would spend the rest of the generation on nothing.
                upstreamError = 'That colour was removed while its photographs were being made.';
                upstreamRaw = 'Every size of this colour was deleted while it was being made; nothing left to save views against.';
                abort.abort();
                break reading;
              }
              viewsSaved++;
              // Read back on the next loop, and it is what the shop's screen counts.
              job = await prisma.photoJob.update({
                where: { id: job.id },
                data: { viewsDone: viewsSaved, heartbeatAt: new Date() }
              });
            } else if (data.type === 'PRODUCT_SHOT') {
              // Any order, mixed with the views; matched by "shot". A failed shot never touches the views.
              const shot = String(data.shot ?? '').toLowerCase();
              if (!job.productShots || !PRODUCT_SHOTS.includes(shot)) continue;
              if (typeof data.image !== 'string' || !data.image) {
                shotsFailed.push(shot);
                console.warn(`[photo-jobs] ${job.id}: product shot ${shot} not made:`, JSON.stringify(data.error ?? {}).slice(0, 300));
                continue;
              }
              const saved = await saveView(job, shot, data.image, superseded, true);
              if (saved === 0) shotsUnsaved++;
              if (saved > 0) {
                shotsSaved++;
                // The studio sends its best try even when a difference remained after two redos: kept, and said.
                if (data.checkPassed === false) shotsToCheck.push(PRODUCT_SHOT_LABEL[shot] ?? shot);
                job = await prisma.photoJob.update({ where: { id: job.id }, data: { shotsDone: shotsSaved, heartbeatAt: new Date() } });
              }
            } else if (data.type === 'ERROR') {
              // The far end's wording is written for whoever built it. Through the same gate as
              // every other message before it can reach a shop owner's screen.
              upstreamError = studioWords(data);
              upstreamRaw = typeof data.error === 'string' ? data.error : JSON.stringify(data);
              upstreamWait = streamErrorKind(data);
              upstreamMismatch = mismatchedExtra(data);
              break reading;
            } else if (data.type === 'COMPLETE') {
              if (Array.isArray(data.extrasIgnored)) extrasIgnored = data.extrasIgnored.map((x: any) => Number(x?.extra)).filter((n: number) => n > 0);
              break reading;
            }
          }
        }
      }

      if (stopped) {
        void usage.record(job.clientId, { cancelled: true, colour: isColour });
        await finish(job.id, 'CANCELLED', stoppedMessage(viewsSaved, shotsSaved));
        return;
      }

      // Nothing made yet and only "not now": no failure for anyone to retry by hand (30 Nov 2026).
      const nothingMade = viewsSaved === 0 && shotsSaved === 0;
      if (stalled && nothingMade && await waitAgain('The photo studio stopped answering.', 3 * 60_000, 'stalled before the first photo')) return;
      if (upstreamError && nothingMade && upstreamWait?.kind === 'WAIT' && await waitAgain(upstreamWait.why, upstreamWait.waitMs, upstreamRaw)) return;
      if (upstreamMismatch && nothingMade && await retryWithout(upstreamMismatch)) {
        void usage.record(job.clientId, { failed: true, colour: isColour });
        return;
      }

      if (stalled) {
        void usage.record(job.clientId, { failed: true, colour: isColour });
        await fail('The photo studio stopped responding. Please try this one again.',
          `No frame for ${STALL_AFTER_MS / 60000} minutes; the stream was given up (${viewsSaved} view(s) saved).`, { code: 'STALLED' });
        return;
      }

      if (upstreamError) {
        void usage.record(job.clientId, { failed: true, viewsGenerated: viewsSaved, colour: isColour });
        // Partial work is kept and SAID. Three of four is a real outcome, and a shop that is
        // told "it failed" when three photographs are sitting there will not go and look.
        await fail(viewsSaved > 0
          ? `${upstreamError} The ${viewsSaved} view${viewsSaved === 1 ? '' : 's'} already made ${viewsSaved === 1 ? 'is' : 'are'} kept.`
          : upstreamError, upstreamRaw ?? upstreamError, { code: 'STUDIO_ERROR' });
        return;
      }

      if (shotsOnly && shotsSaved === 0) {
        await fail(shotsUnsaved
          ? 'The product photos were made, but there was nowhere to save them: that colour seems to have been removed.'
          : shotsFailed.length
            ? 'The photo studio could not make the product photos this time. Please try again.'
            : 'The photo studio finished without sending any product photos. Please try again.',
          `Product shots only: none saved (failed: ${shotsFailed.join(', ') || 'none sent'}).`, { code: 'NO_IMAGE' });
        return;
      }
      if (!shotsOnly && viewsSaved === 0) {
        void usage.record(job.clientId, { failed: true, colour: isColour });
        await fail('The photo studio finished without sending any photographs. Please try again.',
          'The stream ended without a single VIEW_READY.', { code: 'NO_IMAGE' });
        return;
      }

      void usage.record(job.clientId, { completed: true, viewsGenerated: viewsSaved, colour: isColour });
      // The views first; then the product shots, only where something about them is worth saying.
      const notes: string[] = [];
      if (job.message?.startsWith(LEFT_OUT)) notes.push(job.message.split('. ')[0] + '.');
      if (extrasIgnored.length) notes.push(`${LEFT_OUT}extra photo${extrasIgnored.length === 1 ? '' : 's'} ${extrasIgnored.join(' and ')}: ${extrasIgnored.length === 1 ? 'it looks' : 'they look'} like a different saree to the photo studio.`);
      if (viewsSaved < job.viewsTotal) notes.push(`${viewsSaved} of ${job.viewsTotal} views were made. Run it again if you want the rest.`);
      if (job.productShots && shotsSaved < PRODUCT_SHOTS.length) {
        notes.push(`${shotsSaved} of ${PRODUCT_SHOTS.length} product photos were made. Run it again for new ones.`);
      }
      if (shotsToCheck.length) {
        notes.push(`Check the ${shotsToCheck.join(' and ').toLowerCase()} photo${shotsToCheck.length === 1 ? '' : 's'}: ${shotsToCheck.length === 1 ? 'it' : 'they'} may differ a little from the saree.`);
      }
      await finish(job.id, 'DONE', notes.length ? notes.join(' ') : null);

    } catch (err: any) {
      if (stopped) {
        void usage.record(job.clientId, { cancelled: true, colour: isColour });
        await finish(job.id, 'CANCELLED', stoppedMessage(viewsSaved, shotsSaved));
        return;
      }
      // The connection dropped or the studio could not be reached, before anything was made: try again by itself.
      if (viewsSaved === 0 && shotsSaved === 0 && /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network|terminated|aborted|timed? ?out/i.test(String(err?.message ?? err))
        && await waitAgain('The photo studio could not be reached just now.', 2 * 60_000, err?.message ?? err)) return;
      console.error(`[photo-jobs] ${job.id} failed:`, err?.message);
      void usage.record(job.clientId, { failed: true, viewsGenerated: viewsSaved, colour: isColour });
      await fail(safeMessage(
        err?.message,
        'Something went wrong while making these photographs. Please try again.'
      ), err?.message ?? err, { code: 'EXCEPTION' });
    } finally {
      clearInterval(heartbeat);
      await removeSuperseded(job, superseded);
    }
  }

  /**
   * Puts stranded jobs back on the queue.
   *
   * A RUNNING row whose heartbeat stopped belongs to an instance that is gone -- almost always a
   * redeploy, which happens on every push. Without this the job sits on RUNNING forever: the
   * shop watches "being made" that will never finish, and because one shop runs one job at a
   * time, everything else they queued waits behind it.
   *
   * Run at boot and on a timer. On a timer as well as at boot because the instance that died
   * may not be the instance that restarts.
   */
  static async recoverStranded(): Promise<number> {
    const deadline = new Date(Date.now() - STALL_AFTER_MS);

    /*
     * Cut off with NOTHING made (30 Nov 2026, owner: "even if the service stopped, when it is back it should restart by
     * itself, nothing should break"): our own server restarting, or the studio dropping, before the first photo is
     * not the job's fault and cost nothing. Back in the queue, as many times as it takes within KEEP_TRYING_FOR_MS,
     * with its attempts reset -- instead of being given up after two.
     */
    const cutOff = await prisma.photoJob.updateMany({
      where: {
        status: 'RUNNING', viewsDone: 0, shotsDone: 0, createdAt: { gte: new Date(Date.now() - KEEP_TRYING_FOR_MS) },
        OR: [{ heartbeatAt: { lt: deadline } }, { heartbeatAt: null, startedAt: { lt: deadline } }]
      },
      data: { status: 'QUEUED', heartbeatAt: null, startedAt: null, attempts: 0, notBefore: null }
    });
    if (cutOff.count) console.log(`[photo-jobs] ${cutOff.count} job(s) cut off before their first photo are back in the queue`);

    // Beyond a second go. Failed rather than retried: whatever is wrong is not being fixed by
    // trying again, and a shop's allowance should not pay to find that out repeatedly.
    // Written down before they are failed, so the console can show which jobs a redeploy cost.
    const giving = await prisma.photoJob.findMany({
      where: {
        status: 'RUNNING',
        attempts: { gte: MAX_ATTEMPTS },
        OR: [{ heartbeatAt: { lt: deadline } }, { heartbeatAt: null, startedAt: { lt: deadline } }]
      },
      select: { id: true, clientId: true, productId: true, attempts: true }
    });
    for (const j of giving) {
      recordTryOnFailure({
        clientId: j.clientId, service: 'CATALOG_TRYON', place: 'PHOTO_JOB', code: 'INTERRUPTED',
        error: `Interrupted ${j.attempts} times (no heartbeat for ${STALL_AFTER_MS / 60000} minutes) -- most often a redeploy mid-generation.`,
        shownMessage: 'This was interrupted and did not finish. Anything already made is kept -- please run it again.',
        productId: j.productId, jobId: j.id, attempt: j.attempts
      });
    }
    const exhausted = await prisma.photoJob.updateMany({
      where: {
        status: 'RUNNING',
        attempts: { gte: MAX_ATTEMPTS },
        OR: [{ heartbeatAt: { lt: deadline } }, { heartbeatAt: null, startedAt: { lt: deadline } }]
      },
      data: {
        status: 'FAILED',
        finishedAt: new Date(),
        message: 'This was interrupted and did not finish. Anything already made is kept -- please run it again.'
      }
    });

    const requeued = await prisma.photoJob.updateMany({
      where: {
        status: 'RUNNING',
        attempts: { lt: MAX_ATTEMPTS },
        OR: [{ heartbeatAt: { lt: deadline } }, { heartbeatAt: null, startedAt: { lt: deadline } }]
      },
      data: { status: 'QUEUED', heartbeatAt: null }
    });

    if (exhausted.count || requeued.count) {
      console.log(`[photo-jobs] recovered ${requeued.count} stranded job(s), gave up on ${exhausted.count}`);
    }
    const retried = await PhotoJobRunner.retryBusyEndings();
    return requeued.count + exhausted.count + retried;
  }

  /**
   * Jobs that ENDED only because the studio was busy or could not be reached, with nothing made -- before 30 Nov 2026
   * that was a failure the shop had to retry by hand ("The Light Pink photographs did not finish: the photo studio is
   * busy"), or was cut off by a restart. Put back in the queue by themselves, unless the shop has asked for that
   * product's photos again since (no second set). Within KEEP_TRYING_FOR_MS of being asked for; never one that had made
   * some photos (those are kept, said).
   */
  static async retryBusyEndings(now = new Date()): Promise<number> {
    const keep = new Date(now.getTime() - KEEP_TRYING_FOR_MS);
    const BUSY = ['The photo studio is busy', 'could not be reached just now', 'stopped responding', 'took too long to answer', 'limit for making photos is', 'was interrupted and did not finish'];
    /*
     * Ended because SCALEEZY had to act -- the month's limit used up, the shop's photo key off or not set up (30 Nov 2026,
     * owner: "nothing should be manual"). Once ScaleEzy raises the limit or switches the key on, the shop should not have
     * to press anything: looked at again every 6 hours for KEEP_TRYING_FOR_MS. A shop still over its own monthly limit
     * is skipped without a call; a key still off is simply refused again by the studio and waits another 6 hours.
     */
    const SCALEEZY = ["month's photo limit", 'used its', 'Making photos is paused', 'photo key has expired', 'Making photos is not set up'];
    const pick = { id: true, clientId: true, kind: true, productId: true, colourKey: true, createdAt: true } as const;
    const [busy, blocked] = await Promise.all([
      prisma.photoJob.findMany({
        where: {
          status: 'FAILED', createdAt: { gte: keep }, viewsDone: 0, shotsDone: 0,   // nothing made: read from the counts, never the wording
          OR: BUSY.map(t => ({ message: { contains: t } })),
          NOT: SCALEEZY.map(t => ({ message: { contains: t } }))
        },
        select: pick, take: 100
      }),
      prisma.photoJob.findMany({
        where: {
          status: 'FAILED', createdAt: { gte: keep }, viewsDone: 0, shotsDone: 0, finishedAt: { lte: new Date(now.getTime() - 6 * 3600_000) },
          OR: SCALEEZY.map(t => ({ message: { contains: t } }))
        },
        select: pick, take: 200
      })
    ]);
    // The shop's own monthly allowance, asked once per shop: product photos only (SHOTS) are never counted against it.
    const allowed = new Map<string, boolean>();
    for (const c of new Set(blocked.filter(j => j.kind !== 'SHOTS').map(j => j.clientId))) {
      allowed.set(c, await tryOnUsageService.assertWithinLimit(c).then(() => true, () => false));
    }
    const todo = [
      ...busy.map(j => ({ j, why: 'The photo studio was busy.' })),
      ...blocked.filter(j => j.kind === 'SHOTS' || allowed.get(j.clientId)).map(j => ({ j, why: 'Making photos was stopped for this shop.' }))
    ];
    let n = 0;
    for (const { j, why } of todo) {
      // The same colour of the same product asked for again since: that one is the shop's answer (another colour is not).
      const newer = await prisma.photoJob.count({ where: { productId: j.productId, kind: j.kind, colourKey: j.colourKey, createdAt: { gt: j.createdAt }, status: { not: 'CANCELLED' } } });
      if (newer) continue;
      const at = new Date(now.getTime() + 60_000);
      try {
        // Guarded: if the shop starts the same colour at this very moment, theirs wins and this one stays as it was.
        const r = await prisma.photoJob.updateMany({
          where: { id: j.id, status: 'FAILED' },
          data: { status: 'QUEUED', notBefore: at, attempts: 0, startedAt: null, heartbeatAt: null, finishedAt: null, cancelRequested: false,
            message: `${why} Nothing was made or charged. It tries again by itself at ${at.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.` }
        });
        n += r.count;
      } catch (err: any) { if (err?.code !== 'P2002') throw err; }
    }
    if (n) console.log(`[photo-jobs] ${n} job(s) that had ended (busy studio, or a limit since lifted) are trying again by themselves`);
    return n;
  }

  /** One pass: fill the free slots with whatever is waiting. */
  static async tick(): Promise<void> {
    while (running < MAX_CONCURRENT) {
      const job = await PhotoJobRunner.claimNext();
      if (!job) return;

      running++;
      // Deliberately not awaited: the slot is occupied by the bookkeeping above, and awaiting
      // here would make MAX_CONCURRENT mean one.
      void PhotoJobRunner.runJob(job)
        .catch(err => console.error(`[photo-jobs] ${job.id} escaped:`, err?.message))
        .finally(() => { running--; });
    }
  }
}

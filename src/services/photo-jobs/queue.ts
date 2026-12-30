import { prisma } from '../../lib/prisma';
import { tryOnUsageService, catalogMonthlyLimit } from '../tryon';
import { safeMessage } from '../../lib/safeMessage';
import { resolveTryOnCategory, pickRandomModelId, VIEW_ORDER, isWanted, makesProductShots } from './catalog';

/**
 * Making, listing, stopping and clearing photo jobs.
 *
 * Everything in here is about the ROW. Nothing here talks to the photo studio -- that is the
 * runner's job -- which is what lets a shop queue four colours in a tenth of a second and walk
 * away, and lets any instance answer "how is it going" without holding the work.
 */

/**
 * How many a shop may have waiting.
 *
 * Not a technical limit -- the table would not notice a thousand. It is a limit on how much a
 * shop can spend in one press. Each job is a generation off their monthly allowance, and a
 * product with twenty colours would otherwise queue twenty of them from one button before
 * anybody had seen whether the first came out right.
 */
const MAX_QUEUED_PER_CLIENT = 10;

/** Photographs of one piece that goes with the garment: sent as references, never made into views. */
const PIECE_SLOTS = ['blouse', 'top', 'top-front', 'top-back', 'bottom'];
/** A photo the shop marked as one part of the saree (9 Dec): sent as an extra (pallu first), never as the whole saree. */
const PART_ORDER = ['pallu', 'border', 'work'];
const partRank = (slot?: string | null) => { const i = PART_ORDER.indexOf(slot ?? ''); return i < 0 ? PART_ORDER.length : i; };

/** A colour a job could not be made for, and why -- in words the shop is shown as written. */
/** The allowance is used up, or ScaleEzy switched photo making off: what the shop reads beside a job that waits. */
const whyPaused = (e: { switchedOff?: boolean }) => (e?.switchedOff
  ? 'Making photos is switched off for your shop. Please contact ScaleEzy.'
  : "This month's photo allowance for your shop is used up.");

export interface Refusal { colour: string; why: string; }

export interface EnqueueRequest {
  clientId: string;
  productId: string;
  requestedBy?: string | null;
  /**
   * 'VIEWS' -- the three views from a photograph (a saree also gets its 3 product photos).
   * 'COLOUR' -- this colour from another's front view.
   * 'SHOTS' -- a saree's 3 product photos only, keeping the views it has (old sarees; not charged by the studio).
   */
  kind: 'VIEWS' | 'COLOUR' | 'SHOTS';
  /** Colour names, as the shop wrote them. */
  colours: string[];
  /**
   * A specific photograph to work from. Sent when the shop has just uploaded a flat-lay for this
   * job; left out otherwise, and the source is worked out here from what the product already has.
   */
  sourceImageId?: string | null;
  /**
   * More photos of the same saree (pallu, border, a close-up) the shop ticked, up to 3. Left out: the colour's other
   * own photos are sent by themselves. An empty list: none.
   */
  extraSourceImageIds?: string[] | null;
}

/** The studio takes up to 3 extra photos of one saree (sareeExtras). */
const MAX_EXTRAS = 3;
/** Product photos only are not charged by the studio, so a shop may queue a whole catalogue of them (Swathy: 59). */
const MAX_QUEUED_SHOTS_PER_CLIENT = 100;

/**
 * The extra photos of one saree to send with its main photo: the ones the shop ticked (checked to be its own photos of
 * this colour, of the garment, not the main one), or by default the colour's other own photos. Up to 3.
 */
function extrasFor(colour: ColourGroup, sourceId: string, ticked: string[] | null | undefined): { ok: true; images: { id: string; url: string }[] } | { ok: false; why: string } {
  const own = colour.images.filter(i => !i.generated && !(i.slot && PIECE_SLOTS.includes(i.slot)) && i.id !== sourceId)
    // The marked pallu first, then border and work, then the rest as before (a stable sort keeps their order).
    .sort((a, b) => partRank(a.slot) - partRank(b.slot));
  if (ticked == null) return { ok: true, images: own.slice(0, MAX_EXTRAS).map(i => ({ id: i.id, url: i.url })) };
  const ids = [...new Set(ticked)].filter(id => id !== sourceId);
  if (ids.length > MAX_EXTRAS) return { ok: false, why: `Tick at most ${MAX_EXTRAS} extra photos besides the main one.` };
  const picked = ids.map(id => own.find(i => i.id === id));
  if (picked.some(i => !i)) return { ok: false, why: 'One of the extra photos is not a photo of this colour. Tick only photos of this saree.' };
  return { ok: true, images: picked.map(i => ({ id: i!.id, url: i!.url })) };
}

type ColourGroup = {
  name: string;
  hex: string | null;
  variantIds: string[];
  images: { id: string; url: string; imageType: string; isPrimary: boolean; generated: boolean; view: string | null; slot: string | null }[];
};

/** The colours of a product, each with its variants and its photographs. */
async function coloursOf(productId: string, clientId: string): Promise<ColourGroup[]> {
  const [variants, images] = await Promise.all([
    prisma.productVariant.findMany({
      where: { productId, clientId },
      select: { id: true, colorName: true, hexCode: true }
    }),
    prisma.productImage.findMany({
      where: { productId, product: { clientId } },
      select: { id: true, url: true, imageType: true, isPrimary: true, generated: true, view: true, variantId: true, slot: true }
    })
  ]);

  const byColour = new Map<string, ColourGroup>();
  for (const v of variants) {
    if (!v.colorName) continue;
    const key = v.colorName.toLowerCase();
    if (!byColour.has(key)) byColour.set(key, { name: v.colorName, hex: v.hexCode, variantIds: [], images: [] });
    byColour.get(key)!.variantIds.push(v.id);
  }
  for (const img of images) {
    if (!img.variantId) continue;
    for (const c of byColour.values()) {
      if (c.variantIds.includes(img.variantId)) c.images.push(img);
    }
  }
  return [...byColour.values()];
}

/** Which of the views have actually been made for a colour. */
function viewsMadeFor(colour: ColourGroup) {
  // Only the views a set has: an old back view is not counted as one of the three.
  return new Set(colour.images.filter(i => i.generated && isWanted(i.view ?? '')).map(i => i.view as string));
}

/** A finished set: all three (no back view since 29 Oct). */
function hasWholeSet(colour: ColourGroup) {
  const made = viewsMadeFor(colour);
  return VIEW_ORDER.every(v => made.has(v));
}

/**
 * What to generate FROM, in the order that respects what the shop meant.
 *
 * The same order the Images tab uses, and that is not a nicety: the screen names the picture it
 * is about to work from, and the job has to use that same one or the shop is told one thing and
 * shown another. The rule lives in frontend/src/lib/photoSets.js as well; both must change
 * together, and frontend/scripts/verify-photo-sets.mjs is what checks that side of it.
 *
 * Their own picture always wins over one we made. Generating from a generated picture copies its
 * mistakes, and a shop that uploaded a photograph expects that photograph to be the one used.
 * The front view is the fallback for a colour that has nothing of its own -- a set that stopped
 * part-way, or one whose flat-lay was deleted after it was used.
 */
function sourceForViews(colour: ColourGroup) {
  const own = colour.images.filter(i => !i.generated);
  /*
   * The garment itself, never the blouse piece.
   *
   * The slot is asked outright now. Before it existed this fell through to "the primary, or else
   * the first", and a shop that uploaded the blouse before the drape had the blouse sent as the
   * saree -- the model was then photographed wearing a blouse piece as a drape, with nothing
   * failing and nothing said. Old rows have no slot, so the previous order still applies to them,
   * minus anything now known to be a blouse.
   */
  // A photo marked as the pallu, border or work is a part, not the whole saree (9 Dec); used only if nothing else.
  const notBlouse = [...own.filter(i => i.slot !== 'blouse' && !PART_ORDER.includes(i.slot ?? '')), ...own.filter(i => PART_ORDER.includes(i.slot ?? ''))];
  return own.find(i => i.slot === 'saree' || i.slot === 'full-dress')
    ?? notBlouse.find(i => i.imageType === 'RAW_UPLOAD')
    ?? notBlouse.find(i => i.isPrimary)
    ?? notBlouse[0]
    ?? colour.images.find(i => i.generated && i.view === 'front')
    ?? colour.images.find(i => i.slot !== 'blouse')
    ?? null;
}

/**
 * The pieces that go WITH the garment, named as the far end names them.
 *
 * The photos step has always asked for these separately -- a saree's blouse piece, a suit's top
 * and bottom -- and the job sent one image, so they were collected from the shop and never used.
 * The far end reads each as its own reference and ignores whatever shows in the main photograph.
 *
 * Only the shop's own photographs: a generated view is already a dressed model.
 */
function referencesFor(colour: ColourGroup): Record<string, string> {
  const of = (slot: string) => colour.images.find(i => !i.generated && i.slot === slot)?.url;
  const refs: Record<string, string> = {};
  // Left-hand side is the far end's field name; right-hand side is our slot.
  const pairs: Array<[string, string[]]> = [
    ['blouse', ['blouse']],
    ['top', ['top', 'top-front']],
    ['topBack', ['top-back']],
    ['bottom', ['bottom']]
  ];
  for (const [field, slots] of pairs) {
    for (const slot of slots) {
      const url = of(slot);
      if (url) { refs[field] = url; break; }
    }
  }
  return refs;
}

/**
 * A generated front view, anywhere on the product: what a colour with nothing of its own is
 * copied from. A FINISHED set for preference.
 *
 * Preferring a whole set is not fussiness. A colour whose own set stopped after one view is
 * usable as a source, but it is also a colour still waiting to be finished, and taking it as
 * the reference would quietly make the half-made one the standard the others are matched to.
 */
function sourceForColour(colours: ColourGroup[]) {
  const frontOf = (c: ColourGroup) => c.images.find(i => i.generated && i.view === 'front');
  const whole = colours.find(c => hasWholeSet(c) && frontOf(c));
  if (whole) return frontOf(whole)!;
  for (const c of colours) {
    const front = frontOf(c);
    if (front) return front;
  }
  return null;
}

export class PhotoJobQueue {

  /**
   * Puts one job on the queue per colour asked for, and says which it could not.
   *
   * Nothing is generated here and nothing is charged: this returns as fast as any other button
   * in the app, which is the entire point of the change. The shop is free the moment it answers.
   *
   * Partial success is a real answer. Three colours queued and one refused because somebody
   * deleted its sizes a minute ago is better than refusing all four and making them work out
   * which one was the problem.
   */
  /*
   * Is this month's photo limit reached? (owner 9 Dec: "when the monthly limit is reached it's not warning, just
   * showing a line"). The screens warn BEFORE the press. Views count against the shop's allowance and ScaleEzy's limit
   * for its key; product photos only against ScaleEzy's limit. null = not reached.
   */
  async limitState(clientId: string): Promise<{ views: string | null; shots: string | null }> {
    const off = await tryOnUsageService.assertSwitchedOn(clientId).then(() => null, (e) => whyPaused(e));
    if (off) return { views: off, shots: off };
    const own = await tryOnUsageService.assertWithinLimit(clientId).then(() => null, (e) => whyPaused(e));
    const key = await catalogMonthlyLimit(clientId).catch(() => null);
    const studio = key?.reached ? "This month's photo limit is reached." : null;
    return { views: own ?? studio, shots: studio };
  }

  async enqueue(req: EnqueueRequest): Promise<{ made: any[]; refused: Refusal[]; waiting: string | null }> {
    const product = await prisma.product.findFirst({
      where: { id: req.productId, clientId: req.clientId },
      select: { id: true, dressType: true, trashedAt: true }
    });
    if (!product) throw { statusCode: 404, message: 'That product could not be found.' };
    if (product.trashedAt) {
      throw { statusCode: 400, message: 'That product is in the bin. Restore it before making photographs for it.' };
    }

    const category = resolveTryOnCategory(product.dressType);
    if (!category) {
      throw {
        statusCode: 400,
        message: 'We can only photograph sarees, kurtis, anarkalis, lehengas and shararas on a model. '
          + 'Set the dress type to one of those, or upload your own photographs.'
      };
    }

    const wanted = [...new Set((req.colours || []).map(c => String(c || '').trim()).filter(Boolean))];
    if (wanted.length === 0) throw { statusCode: 400, message: 'Choose at least one colour to photograph.' };

    /*
     * The limits, at the press (26 Nov 2026): the shop is told now, and nothing is queued, rather than each job failing
     * later. Two: this shop's allowance in Inventory's own console (not for product photos only, which are not
     * counted), and the monthly limit ScaleEzy set for this shop's key in the Platform Console (the gateway refuses
     * every generation past it, product photos only included, as they go to the same address).
     */
    /*
     * 30 Nov 2026 (owner: "nothing should stop; after adding products it did not start -- this is a gap"): a limit that
     * is reached no longer REFUSES the press -- that left no job behind, so nothing could start by itself once the
     * limit was raised (Swathy's PRD-000077..085). The jobs are made and WAIT, and the shop is told they are waiting.
     */
    let paused: string | null = null;
    const ask = req.kind === 'SHOTS' ? tryOnUsageService.assertSwitchedOn(req.clientId) : tryOnUsageService.assertWithinLimit(req.clientId);
    await ask.catch((e) => { paused = whyPaused(e); });
    if (!paused) {
      const limit = await catalogMonthlyLimit(req.clientId);
      if (limit?.reached) paused = "This month's photo limit is reached.";
    }

    if (req.kind === 'SHOTS' && !makesProductShots(category)) {
      throw { statusCode: 400, message: 'Product photos are made for sarees only, for now.' };
    }

    // Product photos only are counted on their own: the studio does not charge for them, so a shop may queue many.
    const waiting = await prisma.photoJob.count({
      where: { clientId: req.clientId, status: { in: ['QUEUED', 'RUNNING'] }, ...(req.kind === 'SHOTS' ? { kind: 'SHOTS' } : { kind: { not: 'SHOTS' } }) }
    });
    if (waiting + wanted.length > (req.kind === 'SHOTS' ? MAX_QUEUED_SHOTS_PER_CLIENT : MAX_QUEUED_PER_CLIENT)) {
      throw {
        statusCode: 400,
        message: `You already have ${waiting} set${waiting === 1 ? '' : 's'} of photographs being made. `
          + 'Wait for those to finish before starting more.'
      };
    }

    const colours = await coloursOf(req.productId, req.clientId);

    // A flat-lay just uploaded for this run, or the photograph the shop chose on the Images tab. Checked
    // against this product rather than trusted: an id from a browser must never reach another shop's picture.
    let given: { id: string; url: string; variantId: string | null; slot: string | null; generated: boolean } | null = null;
    if (req.sourceImageId) {
      given = await prisma.productImage.findFirst({
        where: { id: req.sourceImageId, productId: req.productId, product: { clientId: req.clientId } },
        select: { id: true, url: true, variantId: true, slot: true, generated: true }
      });
      if (!given) throw { statusCode: 400, message: 'That photograph does not belong to this product.' };
    }

    // Worked out once, not per colour: every colour in a COLOUR run is copied from the same
    // front view, and looking it up each time would let it change halfway down the list.
    const copyFrom = req.kind === 'COLOUR' ? (given ?? sourceForColour(colours)) : null;

    const made: any[] = [];
    const refused: Refusal[] = [];

    for (const name of wanted) {
      const colour = colours.find(c => c.name.toLowerCase() === name.toLowerCase());
      if (!colour) { refused.push({ colour: name, why: 'That colour is no longer on this product.' }); continue; }
      if (colour.variantIds.length === 0) { refused.push({ colour: name, why: 'That colour has no sizes to save photographs against.' }); continue; }

      // Views of this colour are made from a photograph of this colour, and of the garment itself. The
      // model would otherwise wear the wrong saree, or a blouse piece as a drape, with nothing failing.
      if ((req.kind === 'VIEWS' || req.kind === 'SHOTS') && given) {
        if (given.variantId && !colour.variantIds.includes(given.variantId)) {
          refused.push({ colour: name, why: 'That photograph is of another colour. Choose one of this colour.' });
          continue;
        }
        if (given.slot && PIECE_SLOTS.includes(given.slot)) {
          refused.push({ colour: name, why: 'That photograph is of one piece, not the whole garment. Choose another.' });
          continue;
        }
      }

      const source = req.kind === 'COLOUR' ? copyFrom : (given ?? sourceForViews(colour));
      // Product photos are copied from the cloth itself: the shop's own photo, never a picture of a model wearing it.
      if (req.kind === 'SHOTS' && source && (source as any).generated) {
        refused.push({ colour: name, why: 'Product photos need your own photo of the saree. Add one on the Images tab.' });
        continue;
      }
      // More photos of the same saree, for sarees only (the studio copies the pallu and border from them).
      let extras: { id: string; url: string }[] = [];
      if (category === 'SAREE' && req.kind !== 'COLOUR' && source?.id) {
        const e = extrasFor(colour, source.id, req.extraSourceImageIds);
        if (!e.ok) { refused.push({ colour: name, why: e.why }); continue; }
        extras = e.images;
      }
      if (!source?.url) {
        refused.push({
          colour: name,
          why: req.kind === 'COLOUR'
            ? 'There is no finished front view on this product to copy from yet.'
            : 'That colour has no photograph to work from. Give us a flat-lay of it first.'
        });
        continue;
      }

      try {
        const job = await prisma.photoJob.create({
          data: {
            clientId: req.clientId,
            productId: req.productId,
            kind: req.kind,
            colourName: colour.name,
            colourKey: colour.name.toLowerCase(),
            colourHex: colour.hex,
            variantIds: colour.variantIds,
            sourceImageId: source.id,
            sourceImageUrl: source.url,
            /*
             * Only a VIEWS job dresses a model. A COLOUR job copies an already-finished front
             * view and recolours the cloth in it -- the blouse and the bottom in that picture
             * are the ones the shop already approved, and handing the far end the flat pieces
             * again would invite it to redraw what is already right.
             */
            referenceUrls: req.kind === 'COLOUR' ? undefined : (() => {
              const refs = referencesFor(colour);
              // Product photos only: just the blouse (laid beside the saree); the rest dress a model.
              if (req.kind === 'SHOTS') for (const k of Object.keys(refs)) if (k !== 'blouse') delete refs[k];
              return Object.keys(refs).length ? refs : undefined;
            })(),
            extraSourceImageIds: extras.map(e => e.id),
            extraSourceUrls: extras.map(e => e.url),
            // The colour's own front view, made earlier: the shots copy the worn pallu and border from it.
            frontViewUrl: req.kind === 'SHOTS' ? (colour.images.find(i => i.generated && i.view === 'front')?.url ?? null) : null,
            // The suffix only. The tenant is put in front by jobKeyFor when the far end is told.
            jobKey: `${req.kind === 'COLOUR' ? 'colour' : req.kind === 'SHOTS' ? 'shots' : 'views'}-${colour.name}`,
            category,
            modelId: pickRandomModelId(category),
            // Said, not left to the column's default of 4 from when a set had a back view.
            viewsTotal: req.kind === 'SHOTS' ? 0 : VIEW_ORDER.length,
            // A saree's three views also make the 3 product photos with no model, every time (owner, 26 Nov
            // 2026: "while the three views are made, this should also be done"). A colour copy never does.
            productShots: (req.kind === 'VIEWS' || req.kind === 'SHOTS') && makesProductShots(category),
            requestedBy: req.requestedBy ?? null,
            // A limit reached: waiting from the start, looked at again in an hour (and every hour after, by the runner).
            ...(paused ? { notBefore: new Date(Date.now() + 60 * 60_000), message: `${paused} Nothing was made or charged. Your photos are made by themselves once ScaleEzy raises it.` } : {})
          }
        });
        made.push(job);
      } catch (err: any) {
        // The partial unique index did its job: somebody else is already making this colour.
        // Reached when two people press the button at the same moment -- the check above cannot
        // catch that, because between reading and writing is exactly where they both land.
        if (err?.code === 'P2002') {
          refused.push({ colour: colour.name, why: 'That colour is already being made.' });
          continue;
        }
        throw err;
      }
    }

    return { made, refused, waiting: paused ? `${paused} Your photos are made by themselves once ScaleEzy raises it.` : null };
  }

  /** Everything still to happen or happening now, for one shop. */
  async active(clientId: string, productId?: string) {
    return prisma.photoJob.findMany({
      where: { clientId, status: { in: ['QUEUED', 'RUNNING'] }, ...(productId ? { productId } : {}) },
      orderBy: { createdAt: 'asc' }
    });
  }

  /**
   * Finished, and nobody has been told yet.
   *
   * This is the whole of "notify me when it is done". The row stays unseen until somebody looks,
   * so finishing while the shop is on another screen, signed out, or gone home for the night all
   * end the same way: it is waiting for them.
   *
   * Cancelled jobs are not included. Somebody pressed stop; they know.
   */
  async unseen(clientId: string) {
    return prisma.photoJob.findMany({
      where: { clientId, status: { in: ['DONE', 'FAILED'] }, seenAt: null },
      orderBy: { finishedAt: 'desc' },
      take: 25
    });
  }

  /** Recent history for one product, for the Images tab to show what happened. */
  async forProduct(clientId: string, productId: string) {
    return prisma.photoJob.findMany({
      where: { clientId, productId },
      orderBy: { createdAt: 'desc' },
      take: 20
    });
  }

  /**
   * Stop one.
   *
   * A queued job is simply cancelled -- nothing has been spent. A running one is flagged, and
   * the caller tells the photo studio separately: the runner may be on another instance and the
   * flag is the only thing that reaches it, while the far end is what actually ends the stream.
   *
   * Views already saved are kept, always. Three photographs the shop can see are worth more
   * than the tidiness of an all-or-nothing rule.
   */
  async cancel(clientId: string, id: string) {
    const job = await prisma.photoJob.findFirst({ where: { id, clientId } });
    if (!job) throw { statusCode: 404, message: 'That job could not be found.' };

    if (job.status === 'QUEUED') {
      return prisma.photoJob.update({
        where: { id },
        data: {
          status: 'CANCELLED', cancelRequested: true, finishedAt: new Date(),
          message: 'Stopped before it started. Nothing was used.'
        }
      });
    }

    if (job.status === 'RUNNING') {
      return prisma.photoJob.update({ where: { id }, data: { cancelRequested: true } });
    }

    // Already finished one way or another. Saying so is better than pretending it worked.
    throw { statusCode: 400, message: 'That set of photographs has already finished.' };
  }

  /** Marks notices as told. Everything finished, or just the ones named. */
  async markSeen(clientId: string, ids?: string[]) {
    const result = await prisma.photoJob.updateMany({
      where: {
        clientId,
        seenAt: null,
        status: { in: ['DONE', 'FAILED'] },
        ...(ids && ids.length ? { id: { in: ids } } : {})
      },
      data: { seenAt: new Date() }
    });
    return { seen: result.count };
  }
}

export const photoJobQueue = new PhotoJobQueue();

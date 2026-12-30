import { prisma } from '../../lib/prisma';
import { getShopSettings } from '../../lib/clientSettings';
import { todayKey } from '../../utils/businessDay';

/**
 * Counting try-on usage, and holding clients to an allowance.
 *
 * The unit is a GENERATION, counted by outcome, and that choice is the whole design:
 *
 *   started    reached the gateway
 *   completed  ran to the end
 *   failed     started, then broke
 *   cancelled  the merchant navigated away or pressed stop
 *
 * Counting requests instead would charge for a job that failed halfway, charge for one the
 * merchant cancelled, and charge twice for a timeout retry -- three ways of billing someone
 * for something they did not get. Keeping the outcomes apart means the commercial decision
 * ("do we charge for failures?") stays a decision rather than being baked in by whatever was
 * easiest to count.
 *
 * `viewsGenerated` is recorded only when the stream actually says so, and is deliberately NOT
 * four times `completed`. Three views out of four is a real outcome; rounding it up to a whole
 * generation would be inventing data, which this codebase has been burned by before.
 */

/**
 * Which try-on is being metered.
 *
 * Every method takes it last and defaults to CATALOG_TRYON, so the merchant-facing catalog
 * flow reads exactly as it did before shopper try-on existed. That default is not laziness:
 * it means the second service could be added without touching a single existing call site,
 * and therefore without a chance of silently re-pointing the meter that is already running.
 */
export type TryOnService = 'CATALOG_TRYON' | 'SHOPPER_TRYON';

export interface UsageSummary {
  clientId: string;
  service: TryOnService;
  month: string;
  generations: number;
  completed: number;
  failed: number;
  cancelled: number;
  viewsGenerated: number;
  /**
   * The split the owner asked for (28 Oct). `completed` above stays the total of both.
   *
   *   catalogs        completed four-view runs  = completed - colourCompleted
   *   colourVariants  completed colour runs     = colourCompleted
   *   notCharged      failed + cancelled, colour or not
   *
   * "Not charged" is what the Gateway does with them (it bills per fully delivered run), and since 10 Dec 2026 the
   * catalog allowance does the same: a run that failed is not counted (the owner's decision).
   */
  catalogs: number;
  colourVariants: number;
  colourFailed: number;
  colourCancelled: number;
  notCharged: number;
  /** Runs that made only a saree's product photos: shown, never counted against the limit. */
  productPhotos: number;
  monthlyLimit: number | null;
  remaining: number | null;
  /** True once usage is close enough that the merchant should be told before it bites. */
  approachingLimit: boolean;
  /** Nothing more can be made: the allowance is used up, or ScaleEzy switched it off. */
  overLimit: boolean;
  /** Switched off by ScaleEzy for this shop. The limit is kept. */
  switchedOff: boolean;
}

/**
 * When to start warning, rather than at the moment of refusal -- which is too late to act on.
 *
 * Two triggers, because one is not enough. A percentage alone is useless on a small allowance:
 * at a limit of 4, eighty per cent is 3.2, so the warning first appears at 4 -- the point of
 * refusal. A fixed remainder alone is useless on a large one: five left out of a thousand is a
 * warning that arrives far too late to order more. Whichever fires first is the useful one.
 */
const WARN_AT_FRACTION = 0.8;
const WARN_WHEN_REMAINING = 5;

/**
 * What the refusal message calls the thing they have run out of.
 *
 * A shopper standing in a shop scanning a QR code is not "a workspace" and has not "used its
 * generations" -- the two services are refused in front of completely different people, and
 * the wording follows the person rather than the code path.
 */
const SERVICE_NOUN: Record<TryOnService, string> = {
  CATALOG_TRYON: 'catalogue try-on generations',
  SHOPPER_TRYON: 'shopper try-ons'
};

/** The runs held to a shop's limit. One place, so the console, the shop and the refusal can never disagree. */
export const countedOf = (service: TryOnService, completed: number, failed: number) => (service === 'CATALOG_TRYON' ? completed : completed + failed);

/** What a new shop starts with, kept as a row of its own in the limits table: no shop can ever have this id. */
const NEW_SHOPS = '*new-shops*';
/** Until ScaleEzy changes it (the owner, 10 Dec 2026). */
export const NEW_SHOP_DEFAULT = 50;

export /** 429 like a used-up allowance, so everything that already waits or refuses then does the same now; `switchedOff` tells them apart. */
const switchedOffError = (service: TryOnService) => Object.assign(
  new Error(service === 'CATALOG_TRYON'
    ? 'Making photos is switched off for this shop. Please contact ScaleEzy.'
    : 'Try-On is switched off for this shop. Please contact ScaleEzy.'),
  { statusCode: 429, switchedOff: true }
);

class TryOnUsageService {
  /** The shop's own day, so a day's usage matches the day the merchant experienced. */
  private async dayKeyFor(clientId: string): Promise<string> {
    const { timezone } = await getShopSettings(clientId);
    return todayKey(timezone);
  }

  /**
   * Records one outcome.
   *
   * Never throws, and is never awaited by the request that caused it. A meter that can fail a
   * generation is worse than a meter that occasionally loses a count -- the merchant's work is
   * the real thing here, and the number is bookkeeping.
   */
  async record(clientId: string, outcome: {
    started?: boolean;
    completed?: boolean;
    failed?: boolean;
    cancelled?: boolean;
    viewsGenerated?: number;
    /**
     * This run was a COLOUR VARIANT (a photo job of kind COLOUR, or a direct request carrying a
     * `color`). The same outcome is then counted twice: once in the total, as always, and once
     * in the colour counter -- so the totals keep meaning what they meant, and four-view
     * catalogs are the total minus the colour part.
     *
     * "Completed" for a colour run means exactly what it means for any run: the stream reached
     * its end without an error and (for a photo job) at least one view was saved. It is NOT
     * "all four views arrived" -- a run that gave three of four is completed here, the same as
     * it always was, with viewsGenerated recording the three. Keeping one rule is what lets the
     * subtraction above stay honest; the Gateway's own count (fully delivered runs) is the
     * billing figure and can be lower by the number of partial runs.
     */
    colour?: boolean;
  }, service: TryOnService = 'CATALOG_TRYON') {
    try {
      const day = await this.dayKeyFor(clientId);
      const c = outcome.colour ? 1 : 0;
      const inc = {
        started: outcome.started ? 1 : 0,
        completed: outcome.completed ? 1 : 0,
        failed: outcome.failed ? 1 : 0,
        cancelled: outcome.cancelled ? 1 : 0,
        viewsGenerated: outcome.viewsGenerated ?? 0,
        colourStarted: outcome.started ? c : 0,
        colourCompleted: outcome.completed ? c : 0,
        colourFailed: outcome.failed ? c : 0,
        colourCancelled: outcome.cancelled ? c : 0
      };

      await prisma.tryOnUsage.upsert({
        where: { uq_tryon_usage_day: { clientId, service, day } },
        create: { clientId, service, day, ...inc },
        update: {
          started: { increment: inc.started },
          completed: { increment: inc.completed },
          failed: { increment: inc.failed },
          cancelled: { increment: inc.cancelled },
          viewsGenerated: { increment: inc.viewsGenerated },
          colourStarted: { increment: inc.colourStarted },
          colourCompleted: { increment: inc.colourCompleted },
          colourFailed: { increment: inc.colourFailed },
          colourCancelled: { increment: inc.colourCancelled }
        }
      });
    } catch (error) {
      console.error(`[TryOnUsage] could not record usage for ${clientId}; the generation is unaffected`, error);
    }
  }

  /**
   * This month's usage, and where it stands against the allowance.
   *
   * What is held to the allowance: for the catalog, the runs that finished -- the same ones the Gateway bills (10 Dec
   * 2026, the owner: failed tries stop counting). A shop retrying a broken run all day is caught instead by the count of
   * today's failures on the console's Photo limits page. A shopper's try-on keeps counting failures, as before.
   * Cancellations are not counted -- the merchant stopped it deliberately, usually within
   * seconds, and charging for that teaches them not to press stop.
   */
  async summary(clientId: string, month?: string, service: TryOnService = 'CATALOG_TRYON'): Promise<UsageSummary> {
    const { timezone } = await getShopSettings(clientId);
    const currentMonth = month ?? todayKey(timezone).slice(0, 7);

    const [rows, limitRow] = await Promise.all([
      prisma.tryOnUsage.findMany({
        where: { clientId, service, day: { startsWith: currentMonth } },
        select: {
          completed: true, failed: true, cancelled: true, viewsGenerated: true,
          colourCompleted: true, colourFailed: true, colourCancelled: true, shotsCompleted: true
        }
      }),
      prisma.clientServiceLimit.findUnique({
        where: { uq_client_service_limit: { clientId, service } },
        select: { monthlyLimit: true, switchedOff: true }
      })
    ]);

    const completed = rows.reduce((a, r) => a + r.completed, 0);
    const failed = rows.reduce((a, r) => a + r.failed, 0);
    const cancelled = rows.reduce((a, r) => a + r.cancelled, 0);
    const viewsGenerated = rows.reduce((a, r) => a + r.viewsGenerated, 0);
    const colourVariants = rows.reduce((a, r) => a + r.colourCompleted, 0);
    const colourFailed = rows.reduce((a, r) => a + r.colourFailed, 0);
    const colourCancelled = rows.reduce((a, r) => a + r.colourCancelled, 0);

    const generations = countedOf(service, completed, failed);
    const monthlyLimit = limitRow?.monthlyLimit ?? null;
    const switchedOff = limitRow?.switchedOff ?? false;
    const remaining = monthlyLimit === null ? null : Math.max(monthlyLimit - generations, 0);

    return {
      clientId,
      service,
      month: currentMonth,
      generations,
      completed,
      failed,
      cancelled,
      viewsGenerated,
      // Never below zero, though it cannot be: colourCompleted only ever moves with completed.
      catalogs: Math.max(completed - colourVariants, 0),
      colourVariants,
      colourFailed,
      colourCancelled,
      notCharged: failed + cancelled,
      productPhotos: rows.reduce((a, r) => a + r.shotsCompleted, 0),
      monthlyLimit,
      remaining,
      approachingLimit:
        monthlyLimit !== null &&
        generations < monthlyLimit &&
        (generations >= monthlyLimit * WARN_AT_FRACTION || (remaining ?? 0) <= WARN_WHEN_REMAINING),
      overLimit: switchedOff || (monthlyLimit !== null && generations >= monthlyLimit),
      switchedOff
    };
  }

  /**
   * Refuses a generation when the client is out of allowance.
   *
   * Blocks rather than allowing an overage, because there is no billing system behind this yet
   * -- allowing it would mean unmetered GPU spend with nothing to invoice against, which is the
   * worse failure of the two. The message names the limit and the number, because being
   * stopped by a figure you were never shown is the worst version of this feature; the merchant
   * also sees it on their own Settings screen well before this point.
   *
   * No limit set means no limit. That is deliberate for a platform that already has customers:
   * this must not switch off try-on for 37 shops on the day it deploys.
   */
  async assertWithinLimit(clientId: string, service: TryOnService = 'CATALOG_TRYON') {
    const usage = await this.summary(clientId, undefined, service);
    if (usage.switchedOff) throw switchedOffError(service);
    if (usage.overLimit) {
      throw Object.assign(
        new Error(
          `This workspace has used its ${usage.monthlyLimit} ${SERVICE_NOUN[service]} for ${usage.month}. ` +
          `Ask Scaleezy to raise the limit to carry on.`
        ),
        { statusCode: 429 }
      );
    }
    return usage;
  }

  /** Refuses when ScaleEzy switched this off. For work that uses none of the allowance, such as product photos alone. */
  async assertSwitchedOn(clientId: string, service: TryOnService = 'CATALOG_TRYON') {
    const row = await prisma.clientServiceLimit.findUnique({ where: { uq_client_service_limit: { clientId, service } }, select: { switchedOff: true } });
    if (row?.switchedOff) throw switchedOffError(service);
  }

  /** On or off for one shop. Its limit is not touched, so on again means exactly as before. */
  async setSwitch(clientId: string, on: boolean, updatedByAdmin: string, service: TryOnService = 'CATALOG_TRYON') {
    await prisma.clientServiceLimit.upsert({
      where: { uq_client_service_limit: { clientId, service } },
      create: { clientId, service, monthlyLimit: null, switchedOff: !on, updatedByAdmin },
      update: { switchedOff: !on, updatedByAdmin }
    });
    return this.summary(clientId, undefined, service);
  }

  /** Daily usage for a client, for the console's chart, with the same catalog/colour split. */
  async daily(clientId: string, days = 30, service: TryOnService = 'CATALOG_TRYON') {
    const rows = await prisma.tryOnUsage.findMany({
      where: { clientId, service },
      orderBy: { day: 'desc' },
      take: days,
      select: {
        day: true, started: true, completed: true, failed: true, cancelled: true, viewsGenerated: true,
        colourCompleted: true, colourFailed: true, colourCancelled: true
      }
    });
    return rows.map(r => ({
      ...r,
      catalogs: Math.max(r.completed - r.colourCompleted, 0),
      colourVariants: r.colourCompleted
    }));
  }

  /** One run of product photos only. Never throws, like record(). */
  async recordShots(clientId: string, outcome: { completed?: boolean; failed?: boolean }) {
    if (!outcome.completed && !outcome.failed) return;
    try {
      const day = await this.dayKeyFor(clientId);
      const done = outcome.completed ? 1 : 0, failed = outcome.failed ? 1 : 0;
      await prisma.tryOnUsage.upsert({
        where: { uq_tryon_usage_day: { clientId, service: 'CATALOG_TRYON', day } },
        create: { clientId, service: 'CATALOG_TRYON', day, shotsCompleted: done, shotsFailed: failed },
        update: { shotsCompleted: { increment: done }, shotsFailed: { increment: failed } }
      });
    } catch (error) {
      console.error(`[TryOnUsage] could not count product photos for ${clientId}; the photos are unaffected`, error);
    }
  }

  /** What a new shop starts with: a number, or null for no limit. */
  async newShopDefault(): Promise<number | null> {
    const row = await prisma.clientServiceLimit.findUnique({ where: { uq_client_service_limit: { clientId: NEW_SHOPS, service: 'CATALOG_TRYON' } }, select: { monthlyLimit: true } });
    return row ? row.monthlyLimit : NEW_SHOP_DEFAULT;
  }

  /** Changes what NEW shops start with. No shop that exists is touched. */
  async setNewShopDefault(monthlyLimit: number | null, updatedByAdmin: string) {
    await this.setMonthlyLimit(NEW_SHOPS, monthlyLimit, updatedByAdmin);
    return this.newShopDefault();
  }

  /** A shop just made gets the starting limit, written on the shop itself, so changing the default later never moves it. */
  async startNewShop(clientId: string) {
    const monthlyLimit = await this.newShopDefault();
    if (monthlyLimit === null) return;
    await prisma.clientServiceLimit.createMany({ data: [{ clientId, service: 'CATALOG_TRYON', monthlyLimit, updatedByAdmin: 'new shop' }], skipDuplicates: true });
  }

  /** Every shop's month on one page: used, limit, left, product photos, failures (and today's, to notice a stuck shop). */
  async everyShop() {
    const today = todayKey('Asia/Kolkata'), month = today.slice(0, 7);
    const [tenants, settings, clients, rows, limits, newShops] = await Promise.all([
      prisma.user.findMany({ distinct: ['clientId'], select: { clientId: true } }),
      prisma.clientSettings.findMany({ select: { clientId: true, businessName: true } }),
      prisma.platformClient.findMany({ select: { clientId: true, name: true } }),
      prisma.tryOnUsage.findMany({ where: { service: { in: ['CATALOG_TRYON', 'SHOPPER_TRYON'] }, day: { startsWith: month } }, select: { clientId: true, service: true, day: true, completed: true, failed: true, shotsCompleted: true } }),
      prisma.clientServiceLimit.findMany({ where: { service: { in: ['CATALOG_TRYON', 'SHOPPER_TRYON'] } }, select: { clientId: true, service: true, monthlyLimit: true, switchedOff: true } }),
      this.newShopDefault()
    ]);
    const setOf = new Map(limits.map(l => [`${l.service} ${l.clientId}`, l]));
    const nameOf = (id: string) => settings.find(s => s.clientId === id)?.businessName || clients.find(c => c.clientId === id)?.name || id;
    const list = tenants.map(({ clientId }) => {
      const name = nameOf(clientId);
      const theirs = rows.filter(r => r.clientId === clientId);
      const mine = theirs.filter(r => r.service === 'CATALOG_TRYON'), sum = (f: (r: typeof rows[number]) => number) => mine.reduce((t, r) => t + f(r), 0);
      const used = countedOf('CATALOG_TRYON', sum(r => r.completed), sum(r => r.failed)), set = setOf.get(`CATALOG_TRYON ${clientId}`), limit = set?.monthlyLimit ?? null;
      const tried = theirs.filter(r => r.service === 'SHOPPER_TRYON'), tryOn = setOf.get(`SHOPPER_TRYON ${clientId}`);
      return {
        clientId, name, used, limit, left: limit === null ? null : Math.max(limit - used, 0),
        productPhotos: sum(r => r.shotsCompleted), failed: sum(r => r.failed), failedToday: sum(r => (r.day === today ? r.failed : 0)),
        on: !set?.switchedOff,
        // A shopper's try-on counts its failures too, as the limit does.
        tryOn: { used: tried.reduce((t, r) => t + countedOf('SHOPPER_TRYON', r.completed, r.failed), 0), limit: tryOn?.monthlyLimit ?? null, on: !tryOn?.switchedOff }
      };
    });
    // The busiest first; a shop that has made nothing, by name.
    list.sort((a, b) => b.used - a.used || a.name.localeCompare(b.name));
    return { month, newShops, shops: list };
  }

  /** Sets or clears a client's monthly allowance. Null clears it. */
  async setMonthlyLimit(
    clientId: string, monthlyLimit: number | null, updatedByAdmin: string,
    service: TryOnService = 'CATALOG_TRYON'
  ) {
    if (monthlyLimit !== null && (!Number.isInteger(monthlyLimit) || monthlyLimit < 0)) {
      throw Object.assign(new Error('A limit must be a whole number, or blank for unlimited'), { statusCode: 400 });
    }

    await prisma.clientServiceLimit.upsert({
      where: { uq_client_service_limit: { clientId, service } },
      create: { clientId, service, monthlyLimit, updatedByAdmin },
      update: { monthlyLimit, updatedByAdmin }
    });

    return this.summary(clientId, undefined, service);
  }
}

export const tryOnUsageService = new TryOnUsageService();

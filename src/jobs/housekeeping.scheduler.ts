import * as posHolds from '../services/pos/pos-holds.service';
import { prisma } from '../lib/prisma';
import { shopifyInstallationService } from '../services/shopify-installation.service';
import { shopifyPrivacyService } from '../services/shopify-privacy';
import { fillService } from '../services/shelves/fill.service';
import { links } from '../services/links';
import { purgeUnusedCampaignMedia } from '../services/campaigns';
import { shopCheckout, shopOtp } from '../services/online-shop';
import { forgetOldViews } from '../services/shop-views';
import { forgetOldRooms } from '../services/fitting-room';
import { forgetOldDevices } from '../services/app-devices';
import { forgetOldRequests } from '../services/once-only';
import { forgetOldNotices } from '../services/phone-notices';
import { forgetOldSessions } from '../services/online-shop/sessions';
import { forgetOldBags } from '../services/online-shop/saved-bag';
import { fillMissingBarcodes } from '../services/variant-barcodes';

/**
 * Throwing away what has stopped meaning anything.
 *
 * Two tables grow without bound and nothing ever trimmed them:
 *
 *   pricing_quotes        a row every time a till or a website prices a basket. A storefront
 *                         re-pricing as a shopper changes quantities writes several a minute,
 *                         and most are never bought.
 *   shopify_oauth_states  a row every time somebody starts connecting Shopify. The service had a
 *                         prune method; nothing called it.
 *   whatsapp_events_seen  one id per event from the WhatsApp Service, kept only to recognise a
 *                         repeat. The service gives up retrying an event within about a minute,
 *                         so a week is far more than enough.
 *
 * What is NOT deleted matters more than what is:
 *
 *   - A quote that became an order is kept for ever. It is the record of the price a customer was
 *     shown, and "why was I charged this?" can arrive a year later.
 *   - An unused quote is kept for a week after it expired, not a minute. A shopper who says "the
 *     site told me 9,600 on Tuesday" deserves an answer, and a week covers that conversation.
 *
 * Same shape as SnapshotScheduler: in-process, catches up on boot, and harmless to run twice.
 */
export class HousekeepingScheduler {
  private static timer: NodeJS.Timeout | null = null;

  private static readonly INTERVAL_MS = 6 * 60 * 60 * 1000;

  /** How long an unbought quote is kept after it stopped being valid. */
  static readonly UNUSED_QUOTE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

  /** How long a handled WhatsApp event's id is remembered. */
  static readonly WHATSAPP_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

  /** How long a spent or expired checkout code is kept (a day), unless its browser session is still live. */
  static readonly PHONE_CODE_RETENTION_MS = 24 * 60 * 60 * 1000;

  /**
   * How long a shelf's "this save already happened" key is kept. It exists so a phone that lost the
   * network can retry; a month later nobody is retrying, and the rows would grow for ever.
   */
  static readonly SHELF_FILL_SAVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

  /** Exposed so it can be run, and verified, without waiting for the clock. */
  static async runOnce(now = new Date()) {
    const cutoff = new Date(now.getTime() - this.UNUSED_QUOTE_RETENTION_MS);

    const quotes = await prisma.pricingQuote.deleteMany({
      where: { consumedAt: null, expiresAt: { lt: cutoff } }
    });
    const oauthStates = await shopifyInstallationService.pruneExpiredStates();
    const whatsappEvents = await prisma.whatsAppEventSeen.deleteMany({
      where: { receivedAt: { lt: new Date(now.getTime() - this.WHATSAPP_EVENT_RETENTION_MS) } }
    });

    // Not throwing away, but the same "nobody else will ever come back for this" chore: a Shopify
    // privacy request that failed after its webhook was acknowledged. Shopify will not resend it.
    const privacyRequestsRetried = await shopifyPrivacyService.retryUnfinished();
    const shelfSaveKeys = await prisma.shelfFillSave.deleteMany({
      where: { createdAt: { lt: new Date(now.getTime() - this.SHELF_FILL_SAVE_RETENTION_MS) } }
    });

    // A shop that started putting its stock onto shelves and never finished. It changes how the till
    // picks shelves, so after a week they are reminded once.
    const shelfFills = await fillService.remindForgotten(now)
      .catch(error => { console.error('[Housekeeping] shelf reminder failed:', (error as Error)?.message); return { reminded: 0, emails: 0 }; });

    // Short links: each open's row after 180 days (the counts on the link stay), and test sends' links.
    const shortLinks = await links.purge(now)
      .catch(error => { console.error('[Housekeeping] short-link clean-up failed:', (error as Error)?.message); return { taps: 0, testLinks: 0 }; });

    // Campaign pictures nothing uses any more (a draft that changed its picture, a deleted draft).
    const campaignPictures = await purgeUnusedCampaignMedia(now)
      .catch(error => { console.error('[Housekeeping] campaign picture clean-up failed:', (error as Error)?.message); return 0; });

    /*
     * Online orders whose number was never proved, still holding the shop's stock a day later.
     *
     * This is the one chore here that gives something BACK rather than throwing something away. A
     * shop open to the internet can otherwise be emptied by somebody typing a made-up number into
     * a checkout twenty times: every order holds real stock, and until this, nothing returned it.
     * An order whose number was proved has no expiry and is never touched.
     */
    // Points or credit a till reserved and never confirmed (contract §10.4). Confirmed holds are never touched.
    const tillHolds = await posHolds.sweep(now)
      .catch(error => { console.error('[Housekeeping] till holds not swept:', (error as Error)?.message); return 0; });
    const staleHolds = await shopCheckout.releaseExpiredHolds(now)
      .catch(error => { console.error('[Housekeeping] stale online holds not released:', (error as Error)?.message); return 0; });

    // Codes nobody will ever type again. They are hashed, but a row per checkout still grows.
    const phoneCodes = await shopOtp.forgetOldCodes(new Date(now.getTime() - this.PHONE_CODE_RETENTION_MS), now)
      .catch(error => { console.error('[Housekeeping] phone code clean-up failed:', (error as Error)?.message); return 0; });

    // What known shoppers looked at online: kept 30 days after their last look, then gone (hearts stay).
    const shopViews = await forgetOldViews(now)
      .catch(error => { console.error('[Housekeeping] shop views clean-up failed:', (error as Error)?.message); return 0; });

    // Fitting rooms of visits long over (28 Dec 2026).
    const fittingRooms = await forgetOldRooms(now)
      .catch(error => { console.error('[Housekeeping] fitting room clean-up failed:', (error as Error)?.message); return 0; });

    // App devices signed out long ago, and the answers kept for a change sent twice (29 Dec 2026).
    const appDevices = await forgetOldDevices(now)
      .catch(error => { console.error('[Housekeeping] app device clean-up failed:', (error as Error)?.message); return 0; });
    await forgetOldNotices(now)
      .catch(error => { console.error('[Housekeeping] phone notices clean-up failed:', (error as Error)?.message); });
    const onceRequests = await forgetOldRequests(now)
      .catch(error => { console.error('[Housekeeping] once-only clean-up failed:', (error as Error)?.message); return 0; });

    // Online shop sign-ins that ran out, or were signed out over a month ago.
    const shopSignIns = await forgetOldSessions(now)
      .catch(error => { console.error('[Housekeeping] shop sign-in clean-up failed:', (error as Error)?.message); return 0; });

    // Saved online-shop bags nobody touched for 90 days (CRM hears each, reason EXPIRED).
    const shopBags = await forgetOldBags(now)
      .catch(error => { console.error('[Housekeeping] saved bag clean-up failed:', (error as Error)?.message); return 0; });

    // Pieces a sheet brought in before 28 Dec 2026 had no barcode, so no label could be printed for them.
    const barcodesGiven = await fillMissingBarcodes()
      .catch(error => { console.error('[Housekeeping] missing barcodes not given:', (error as Error)?.message); return 0; });

    return {
      barcodesGiven,
      unusedCampaignPictures: campaignPictures, shopSignIns, shopBags,
      unusedQuotes: quotes.count, oauthStates, privacyRequestsRetried,
      whatsappEvents: whatsappEvents.count, firstFillsReminded: shelfFills.reminded,
      shelfSaveKeys: shelfSaveKeys.count, shortLinkTaps: shortLinks.taps, testShortLinks: shortLinks.testLinks,
      staleHolds, phoneCodes, tillHolds, shopViews, fittingRooms, appDevices, onceRequests
    };
  }

  static start() {
    if (this.timer) return;

    const tick = async () => {
      try {
        const removed = await this.runOnce();
        if (removed.privacyRequestsRetried) {
          console.log(`[Housekeeping] finished ${removed.privacyRequestsRetried} Shopify privacy request(s) that had failed`);
        }
        if (removed.barcodesGiven) console.log(`[Housekeeping] gave a barcode to ${removed.barcodesGiven} piece(s) that had none`);
        if (removed.staleHolds) {
          console.log(`[Housekeeping] let go of ${removed.staleHolds} online order(s) whose number was never proved`);
        }
        if (removed.unusedQuotes || removed.oauthStates) {
          console.log(
            `[Housekeeping] removed ${removed.unusedQuotes} unbought quote(s) and ` +
            `${removed.oauthStates} abandoned Shopify connection attempt(s)`
          );
        }
      } catch (error) {
        console.error('[Housekeeping] failed; will retry later.', error);
      }
    };

    void tick();
    this.timer = setInterval(tick, this.INTERVAL_MS);
    this.timer.unref?.();
  }

  static stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

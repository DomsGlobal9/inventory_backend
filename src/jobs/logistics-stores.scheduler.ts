import { prisma } from '../lib/prisma';
import { configured } from '../services/logistics/api';
import { sendStores } from '../services/logistics/stores';

/**
 * Every hour, the stores of each shop on Logistics are sent again (services/logistics/stores). The same store twice changes
 * nothing there, so this needs no memory of what was sent: it catches a store saved while Logistics was away, and one
 * changed somewhere that does not say so (a Boutique moving its store). Harmless to run twice.
 */
export class LogisticsStoresScheduler {
  private static timer: NodeJS.Timeout | null = null;
  private static running = false;
  private static readonly INTERVAL_MS = 60 * 60 * 1000;

  static async runOnce() {
    if (this.running || !configured()) return { shops: 0, sent: 0, failed: 0 };
    this.running = true;
    const total = { shops: 0, sent: 0, failed: 0 };
    try {
      for (const { clientId } of await prisma.moduleSubscription.findMany({ where: { module: 'logistics' }, select: { clientId: true } })) {
        const r = await sendStores(clientId);
        total.shops++; total.sent += r.sent; total.failed += r.failed;
      }
    } finally { this.running = false; }
    return total;
  }

  static start() {
    if (this.timer || !configured()) return;
    const run = () => void this.runOnce().catch(e => console.error('[Logistics] stores could not be sent:', e?.message));
    setTimeout(run, 60_000).unref();
    this.timer = setInterval(run, this.INTERVAL_MS);
    this.timer.unref();
  }

  static stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

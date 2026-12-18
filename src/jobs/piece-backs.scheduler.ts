import { scanAll } from '../services/piece-backs';

/**
 * Back in stock (services/piece-backs): every five minutes, each watched piece's free stock is compared with the last
 * look -- a return opens CRM's lines, a sell-out or a purchase closes them. Harmless to run twice.
 */
export class PieceBacksScheduler {
  private static timer: NodeJS.Timeout | null = null;
  private static readonly INTERVAL_MS = 5 * 60 * 1000;

  static start() {
    if (this.timer) return;
    const tick = async () => {
      try {
        const done = await scanAll();
        const made = done.reduce((t, r) => t + r.made, 0), closed = done.reduce((t, r) => t + r.soldOut + r.bought, 0);
        if (made || closed) console.log(`[PieceBacksScheduler] back in stock: ${made} new, ${closed} closed.`);
      } catch (error) {
        console.error('[PieceBacksScheduler] failed; will try again in five minutes.', error);
      }
    };
    void tick();
    this.timer = setInterval(tick, this.INTERVAL_MS);
    this.timer.unref?.();
  }
}

import { sweepDue } from '../services/supplier-credit';

/**
 * Suppliers on credit (PLAN-supplier-credit.md): a delivery whose due date has passed becomes DUE and its pieces left
 * are kept off sale, every ten minutes. Each shop's screens and the boutique app also run it before they read, so a
 * sleeping host never shows a stale "With us". Harmless to run twice.
 */
export class SupplierCreditScheduler {
  private static timer: NodeJS.Timeout | null = null;
  private static readonly INTERVAL_MS = 10 * 60 * 1000;

  static start() {
    if (this.timer) return;
    const tick = async () => {
      try {
        const n = await sweepDue();
        if (n) console.log(`[SupplierCreditScheduler] ${n} credit deliver${n === 1 ? 'y is' : 'ies are'} now due.`);
      } catch (error) {
        console.error('[SupplierCreditScheduler] failed; will try again in ten minutes.', error);
      }
    };
    void tick();
    this.timer = setInterval(tick, this.INTERVAL_MS);
    this.timer.unref?.();
  }
}

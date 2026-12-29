import { env } from '../config/env';
import { isOn, turn } from '../services/phone-notices';

/**
 * Notices on phones, every five seconds: a customer at the door or a new order is worth telling at once. Safe on two servers
 * (every notice is claimed) and off until the push service's address and key are set, which a laptop has no reason to be.
 */
export class PhoneNoticesScheduler {
  private static timer: NodeJS.Timeout | null = null;
  private static running = false;
  private static lastProblem = '';
  private static readonly TICK_MS = 5 * 1000;

  static start() {
    if (this.timer) return;
    if (!isOn()) { console.log('   phone notices off (PUSH_GATEWAY_URL and PUSH_GATEWAY_SECRET_KEY are not set)'); return; }
    if (env.DISABLE_BACKGROUND_JOBS && process.env.PHONE_NOTICES_IN_DEV !== 'true') { console.log('   phone notices off (DISABLE_BACKGROUND_JOBS)'); return; }
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        await turn();
        this.lastProblem = '';
      } catch (err) {
        const what = String((err as Error)?.message ?? err).split(/\r?\n/).map(l => l.trim()).find(Boolean)?.slice(0, 200) ?? 'unknown problem';
        if (what !== this.lastProblem) console.error(`[phone-notices] ${what}`);
        this.lastProblem = what;
      } finally { this.running = false; }
    };
    this.timer = setInterval(tick, this.TICK_MS);
    this.timer.unref?.();
    console.log('   phone notices on');
  }
}

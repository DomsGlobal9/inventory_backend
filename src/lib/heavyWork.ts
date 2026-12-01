/*
 * Picture work, kept inside the server's memory (1 Dec 2026: turning a 24-megapixel photo took ~290MB and the live
 * server ran out of memory and stopped, three times in two minutes).
 *
 * An out-of-memory stop cannot be caught, so it has to be prevented:
 *   - heavySlot(): ONE picture job at a time in this process (uploads, turns, icons, review photos, photo jobs).
 *     Ten owners uploading at once now take turns for a few seconds instead of needing ten pictures' memory at
 *     once. A long line is turned away politely ("busy, try again in a minute") rather than piling up.
 *   - tuneSharp(): the picture library keeps no cache of decoded pictures between jobs, and uses fewer threads
 *     (each thread holds its own piece of a picture).
 *   - Every sharp() a user can reach is given limitInputPixels, so a file that claims to be 30000x30000 is refused
 *     before it is unpacked (lib/imagePrep.ts MAX_PIXELS).
 *   - HEAVY_RSS_LIMIT_MB (optional, off unless set): if the process is already that big, picture work is refused
 *     with "busy" instead of being started.
 */
export const BUSY_MESSAGE = 'The server is busy with other photos just now. Please try again in a minute.';
const MAX_AT_ONCE = 1;
const MAX_WAITING = 25;

let running = 0;
const waiting: Array<() => void> = [];

function busy(): never {
  throw { statusCode: 503, message: BUSY_MESSAGE };
}

/** Wait for a turn at heavy picture work; call the returned function (once) when done. */
export async function heavySlot(): Promise<() => void> {
  const limitMb = Number(process.env.HEAVY_RSS_LIMIT_MB || 0);
  if (limitMb > 0 && process.memoryUsage().rss > limitMb * 1024 * 1024) {
    console.warn(`[heavy] refused picture work: process at ${Math.round(process.memoryUsage().rss / 1048576)}MB (limit ${limitMb}MB)`);
    busy();
  }
  if (running >= MAX_AT_ONCE) {
    if (waiting.length >= MAX_WAITING) busy();
    await new Promise<void>(resolve => waiting.push(resolve));
  } else {
    running++;
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const next = waiting.shift();
    if (next) next();            // hand the slot straight on: `running` stays the same
    else running--;
  };
}

/** Run fn holding a slot. */
export async function withHeavySlot<T>(fn: () => Promise<T>): Promise<T> {
  const release = await heavySlot();
  try {
    return await fn();
  } finally {
    release();
  }
}

/** For tests and the log: how many are working and waiting right now. */
export const heavyNow = () => ({ running, waiting: waiting.length });

let tuned = false;
export async function tuneSharp(): Promise<void> {
  if (tuned) return;
  tuned = true;
  try {
    const sharp = (await import('sharp')).default;
    sharp.cache(false);
    sharp.concurrency(2);
  } catch (e) {
    console.warn('[heavy] could not tune the picture library:', (e as Error)?.message);
  }
}

/**
 * Phone photos stored sideways with a "turn me" note (EXIF orientation), on the server side (2 Dec 2026, owner:
 * "check rotating images captured with the camera"). The studio's photo job measures and cuts photos with sharp, which
 * does not obey the note: a tall saree read as wide was taken for a strip of poses and CUT. Real JPEGs, made here the
 * way a phone makes them: a 300x400 portrait with a red mark top-left, stored turned, with the note that turns it back.
 *
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-photo-upright.ts
 */
import sharp from 'sharp';
import { upright, keepFirstPoseOnly } from '../services/photo-jobs/runner';

let good = 0, bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  ok ? good++ : bad++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 300)}`}`);
};

/** The portrait the shop SEES: 300x400, white, a red square top-left. */
const portrait = async () => sharp({ create: { width: 300, height: 400, channels: 3, background: '#ffffff' } })
  .composite([{ input: await sharp({ create: { width: 60, height: 60, channels: 3, background: '#ff0000' } }).png().toBuffer(), left: 0, top: 0 }])
  .png().toBuffer();
/** Stored as a phone stores it: pixels turned, plus the note that turns them back (orientation 3, 6 or 8). */
async function asPhone(orientation: number) {
  const undo: Record<number, number> = { 1: 0, 3: 180, 6: -90, 8: 90 };   // what the camera did to the pixels
  return sharp(await portrait()).rotate(undo[orientation]).jpeg({ quality: 92 }).withMetadata({ orientation }).toBuffer();
}
/** Size, note, and where the red mark is, as stored (no note obeyed). */
async function look(buf: Buffer) {
  const m = await sharp(buf).metadata();
  const { data, info } = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const red = (x: number, y: number) => { const i = (y * info.width + x) * 3; return data[i] > 200 && data[i + 1] < 80 && data[i + 2] < 80; };
  const w = info.width, h = info.height;
  const corner = red(10, 10) ? 'top-left' : red(w - 11, 10) ? 'top-right' : red(w - 11, h - 11) ? 'bottom-right' : red(10, h - 11) ? 'bottom-left' : 'none';
  return { w, h, orientation: m.orientation ?? 1, corner };
}

async function main() {
  console.log('THE STUDIO\'S PHOTO STEP');
  for (const o of [6, 3, 8]) {
    const phone = await asPhone(o);
    const stored = await look(phone);
    const up = await look(await upright(phone));
    check(`orientation ${o}: stored ${stored.w}x${stored.h} (mark ${stored.corner}) -> made upright: ${up.w}x${up.h}, mark ${up.corner}, no note left (${up.orientation})`,
      up.w === 300 && up.h === 400 && up.corner === 'top-left' && up.orientation === 1, { stored, up });
  }
  const sideways = await asPhone(6);
  const before = await look(await keepFirstPoseOnly(sideways));
  check(`WHY it matters: the old step on the sideways photo CUT it (${before.w}x${before.h} of 400x300)`, before.w < 400, before);
  const after = await look(await keepFirstPoseOnly(await upright(sideways)));
  check(`now: upright first, then measured -- a portrait, not cut (${after.w}x${after.h})`, after.w === 300 && after.h === 400 && after.corner === 'top-left', after);

  const plain = await sharp(await portrait()).jpeg().toBuffer();
  const same = await upright(plain);
  check('a photo with no note comes back byte for byte (nothing re-encoded)', Buffer.compare(same, plain) === 0);
  const one = await asPhone(1);
  check('a photo with note 1 (already upright) comes back byte for byte', Buffer.compare(await upright(one), one) === 0);
  const png = await portrait();
  check('a PNG comes back byte for byte', Buffer.compare(await upright(png), png) === 0);
  const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08]), Buffer.from('garbage-not-a-photo')]);
  check('a broken file is handed back as it was, nothing thrown', Buffer.compare(await upright(broken), broken) === 0);
  const wide = await sharp({ create: { width: 1200, height: 400, channels: 3, background: '#cccccc' } }).jpeg().toBuffer();
  const cut = await look(await keepFirstPoseOnly(await upright(wide)));
  check(`a REAL strip of 4 poses (1200x400, no note) is still cut to the first (${cut.w}x${cut.h})`, cut.w === 300 && cut.h === 400, cut);
}

main().then(() => { console.log(`\n${good} passed, ${bad} failed`); process.exit(bad ? 1 : 0); })
  .catch(e => { console.error(e); process.exit(1); });

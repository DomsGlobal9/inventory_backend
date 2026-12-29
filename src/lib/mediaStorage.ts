import sharp from 'sharp';
import { env } from '../config/env';
import { garageUrl, hasGarage, putObject, readObject, removeObject, sizeOfObject } from './garage';
import { withHeavySlot } from './heavyWork';
import { MAX_PIXELS } from './imagePrep';
import { supabase } from './supabase';
import { createUploadToken } from './uploadToken';

/**
 * Where photos are kept (30 Dec 2026: moving from Supabase to our own storage on the Dell, lib/garage.ts).
 *
 * MEDIA_STORAGE_PROVIDER says where NEW photos go. Old ones stay where they are until they are copied
 * (tools/moveMedia.ts), under the same name, so a name alone does not say in which place a photo is. Therefore:
 *   - saving and new addresses follow the setting;
 *   - reading looks in our storage first, then at Supabase;
 *   - deleting deletes in both, or a deleted photo would still open at its old address.
 *
 * The functions are Supabase's own, so a service calls mediaStorage.from(BUCKET) where it called supabase.storage.
 */
type Failure = { message: string } | null;
interface MediaFolder {
  upload(path: string, body: Buffer, options: { contentType: string; upsert?: boolean; cacheControl?: string }): Promise<{ error: Failure }>;
  download(path: string): Promise<{ data: Blob | null; error: Failure }>;
  remove(paths: string[]): Promise<{ error: Failure }>;
  getPublicUrl(path: string): { data: { publicUrl: string } };
  createSignedUploadUrl(path: string): Promise<{ data: { signedUrl: string; token: string } | null; error: Failure }>;
}
export const MEDIA_BUCKET = 'inventory-images';
const inGarage = () => env.MEDIA_STORAGE_PROVIDER === 'garage';
const failure = (e: unknown) => ({ message: e instanceof Error ? e.message : 'storage did not answer' });
const uploadBase = () => (env.MEDIA_UPLOAD_BASE_URL ?? env.PUBLIC_API_URL ?? '').replace(/\/+$/, '');

// ─── Small copies ──────────────────────────────────────────────────────────────────────────
/**
 * Supabase made a smaller photo when the shop asked for one; our storage only keeps files. So each photo gets three
 * small copies, and shop/src/photo.js asks for them by name. A copy that is missing costs nothing but speed: the shop
 * falls back to the whole photo. Keep these widths the same as in shop/src/photo.js.
 */
export const SMALL_WIDTHS = [1080, 540, 240];
export const smallKey = (path: string, width: number) => `small/${width}/${path}.webp`;
const CACHE = 'public, max-age=3600';

export async function putSmallCopies(path: string, photo: Buffer): Promise<void> {
  // The widest is made from the photo and the others from it: one big photo is unpacked once, not three times.
  let from = photo;
  for (const width of SMALL_WIDTHS) {
    const image = sharp(from, { limitInputPixels: MAX_PIXELS, pages: 1 }).autoOrient().resize({ width, withoutEnlargement: true });
    if (width === SMALL_WIDTHS[0]) from = await image.clone().png({ compressionLevel: 1 }).toBuffer();
    await putObject(smallKey(path, width), await image.webp({ quality: 82 }).toBuffer(), 'image/webp', CACHE);
  }
}

/**
 * Made after the upload was answered, one photo after the other, so nobody waits for them and they never fill the
 * line for picture work (lib/heavyWork.ts). The photo is read again when its turn comes: twenty waiting uploads then
 * hold twenty names in memory, not twenty photos.
 */
let line: Promise<void> = Promise.resolve();
function smallCopiesLater(path: string) {
  line = line.then(async () => {
    const photo = await readObject(path);
    if (!photo) return;
    await withHeavySlot(() => putSmallCopies(path, photo));
    // Deleted while its copies were being made: they go too.
    if (await sizeOfObject(path) === null) await removeSmall(path);
  }).catch(e => console.error('[media] no small copies for', path, failure(e).message));
}
/** For tests and scripts: when every small copy asked for so far is made. */
export const smallCopiesDone = () => line;
const removeSmall = (path: string) => Promise.all(SMALL_WIDTHS.map(w => removeObject(smallKey(path, w))));

// ─── The five functions ────────────────────────────────────────────────────────────────────
const folder = (bucket: string): MediaFolder => {
  const old = supabase.storage.from(bucket);
  return {
    async upload(path, body, options) {
      if (!inGarage()) return old.upload(path, body, options);
      try {
        if (!options.upsert && await sizeOfObject(path) !== null) return { error: { message: 'The resource already exists' } };
        // A photo that must not be kept anywhere (a shopper's own, gone in a minute) gets no copies either.
        const passing = /no-store/.test(options.cacheControl ?? '');
        await putObject(path, body, options.contentType, passing ? 'no-store' : CACHE);
        if (!passing) smallCopiesLater(path);
        return { error: null };
      } catch (e) { return { error: failure(e) }; }
    },
    async download(path) {
      try {
        const found = hasGarage() ? await readObject(path) : null;
        if (found) return { data: new Blob([new Uint8Array(found)]), error: null };
      } catch (e) {
        if (inGarage()) return { data: null, error: failure(e) };
      }
      return old.download(path);
    },
    async remove(paths) {
      const ours = async (): Promise<Failure> => {
        if (!hasGarage()) return null;
        // Forty at a time: erasing a whole shop names thousands.
        const names = paths.flatMap(path => [path, ...SMALL_WIDTHS.map(w => smallKey(path, w))]);
        let bad: PromiseRejectedResult | undefined;
        for (let i = 0; i < names.length; i += 40) {
          const said = await Promise.allSettled(names.slice(i, i + 40).map(name => removeObject(name)));
          bad ??= said.find(r => r.status === 'rejected');
        }
        return bad ? failure(bad.reason) : null;
      };
      const [error, there] = await Promise.all([ours(), old.remove(paths).catch(e => ({ error: failure(e) }))]);
      return { error: error ?? there.error };
    },
    getPublicUrl: path => (inGarage() ? { data: { publicUrl: garageUrl(path) } } : old.getPublicUrl(path)),
    async createSignedUploadUrl(path) {
      if (!inGarage()) return old.createSignedUploadUrl(path);
      const token = createUploadToken(path);
      return { data: { token, signedUrl: `${uploadBase()}/api/v1/media/upload?token=${token}` }, error: null };
    }
  };
};
export const mediaStorage = { from: folder };

// ─── Which photos are ours ─────────────────────────────────────────────────────────────────
/** The two addresses our photos have, each ending in a slash. */
const bases = () => [
  ...(env.MEDIA_PUBLIC_URL ? [`${env.MEDIA_PUBLIC_URL}/`] : []),
  `${supabase.storage.from(MEDIA_BUCKET).getPublicUrl('').data.publicUrl.replace(/\/+$/, '')}/`
];
/** The file name behind the address of one of our photos (either place), as it is written there; null for any other address. */
export function pathOfUrl(url: string): string | null {
  const base = bases().find(b => url.startsWith(b));
  return base ? url.slice(base.length) : null;
}
/**
 * One spelling for one photo, wherever it is kept: for code that compares addresses to see whether a photo changed.
 * It is the old one, so that nothing looks changed on the day the photos move.
 */
export function sameWherever(url: string): string {
  const path = pathOfUrl(url);
  return path === null ? url : `${bases().at(-1)}${path}`;
}
/** The size in bytes of a photo of ours, asked where it is kept (never a cached answer); null when it is not there. */
export async function sizeOfPhoto(url: string, path: string): Promise<number | null> {
  if (env.MEDIA_PUBLIC_URL && url.startsWith(`${env.MEDIA_PUBLIC_URL}/`)) return sizeOfObject(path);
  const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
  if (head.status === 404 || head.status === 400) return null;
  return Number(head.headers.get('content-length') ?? 0);
}

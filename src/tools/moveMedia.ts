import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { hasGarage, garageUrl, putObject, removeObject, sizeOfObject } from '../lib/garage';
import { MEDIA_BUCKET, putSmallCopies, smallKey } from '../lib/mediaStorage';
import { prisma } from '../lib/prisma';
import { supabase } from '../lib/supabase';

/**
 * Moves the photos of the named shops from Supabase to our own storage (30 Dec 2026). Run on the server, inside the
 * Inventory container:
 *
 *   node dist/tools/moveMedia.js shop1,shop2            tries the storage with a small test photo, counts what would move
 *   node dist/tools/moveMedia.js shop1,shop2 --copy     copies the photos and makes their small copies; no address changes
 *   node dist/tools/moveMedia.js shop1,shop2 --apply    copies what is missing, then changes the saved addresses
 *
 * What moves is what these shops use: product photos (not of products in the bin), photo-studio jobs, logo, icon,
 * banners, message pictures and review photos. A photo keeps its name, so only the first part of its address changes.
 * Nothing is deleted at Supabase and every photo left there keeps opening. It can be run again at any time.
 */
const OLD = `${supabase.storage.from(MEDIA_BUCKET).getPublicUrl('').data.publicUrl.replace(/\/+$/, '')}/`;
const AT_ONCE = 4;

/** Every address these shops use, whichever place it names. One row per address. */
const USED = `
  WITH p AS (SELECT id FROM inventory_products WHERE client_id = ANY($1) AND trashed_at IS NULL AND status::text <> 'TRASHED')
  SELECT 'product photos' AS kind, url AS said FROM inventory_product_images WHERE product_id IN (SELECT id FROM p)
     OR variant_id IN (SELECT id FROM inventory_product_variants WHERE product_id IN (SELECT id FROM p))
  UNION ALL SELECT 'photo studio', concat_ws(' ', source_image_url, front_view_url, reference_urls::text, extra_source_urls::text)
    FROM photo_jobs WHERE product_id IN (SELECT id FROM p)
  UNION ALL SELECT 'logo and icon', logo_url FROM client_settings WHERE client_id = ANY($1)
  UNION ALL SELECT 'logo and icon', concat_ws(' ', logo_url, icon_url, banner_url) FROM online_shops WHERE client_id = ANY($1)
  UNION ALL SELECT 'banners', image_url FROM online_shop_banners WHERE client_id = ANY($1)
  UNION ALL SELECT 'message pictures', url FROM campaign_media WHERE client_id = ANY($1)
  UNION ALL SELECT 'review photos', photos::text FROM shop_reviews WHERE client_id = ANY($1)`;
/** Columns holding one address, and columns holding several inside a list. */
const SINGLE = [['inventory_product_images', 'url'], ['photo_jobs', 'source_image_url'], ['photo_jobs', 'front_view_url'], ['client_settings', 'logo_url'],
  ['online_shops', 'logo_url'], ['online_shops', 'icon_url'], ['online_shops', 'banner_url'], ['online_shop_banners', 'image_url'], ['campaign_media', 'url']] as const;
const LISTS = [['photo_jobs', 'reference_urls', 'jsonb'], ['photo_jobs', 'extra_source_urls', 'text[]'], ['shop_reviews', 'photos', 'jsonb']] as const;

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ADDRESS = new RegExp(`${escaped(OLD)}([^"'\\s,{}\\\\?#]+)`, 'g');
const get = (url: string) => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });

/** Saved with our key, opened at the public address, deleted, and really gone. */
async function tryStorage() {
  const name = `check/${randomBytes(12).toString('hex')}.jpg`;
  const photo = await sharp({ create: { width: 30, height: 40, channels: 3, background: '#7a5' } }).jpeg().toBuffer();
  await putObject(name, photo, 'image/jpeg', 'no-store');
  try {
    const seen = await get(garageUrl(name));
    if (!seen.ok || !Buffer.from(await seen.arrayBuffer()).equals(photo)) throw new Error(`the test photo does not open at its public address (${seen.status})`);
  } finally { await removeObject(name); }
  if ((await get(garageUrl(name))).ok) throw new Error('the deleted test photo still opens');
  console.log('Storage: a test photo was saved, opened at its public address, deleted, and is really gone.');
}

async function copy(path: string): Promise<'copied' | 'there' | 'missing'> {
  const smallest = smallKey(path, 240);
  if (await sizeOfObject(path) !== null && await sizeOfObject(smallest) !== null) return 'there';
  const res = await get(OLD + path.split('/').map(encodeURIComponent).join('/'));
  if (res.status === 404 || res.status === 400) return 'missing';
  if (!res.ok) throw new Error(`Supabase answered ${res.status}`);
  const photo = Buffer.from(await res.arrayBuffer());
  await putObject(path, photo, res.headers.get('content-type') ?? 'application/octet-stream', 'public, max-age=3600');
  if (await sizeOfObject(path) !== photo.length) throw new Error('our storage holds another size');
  // A photo the picture library cannot read is still shown whole; it only has no small copies.
  await putSmallCopies(path, photo).catch(e => console.log(`  no small copies: ${path} (${(e as Error).message})`));
  return 'copied';
}

async function changeAddresses(paths: Set<string>): Promise<number> {
  const list = [...paths], base = garageUrl('').replace(/\/+$/, '') + '/';
  return prisma.$transaction(async tx => {
    let n = 0;
    for (const [table, column] of SINGLE) {
      n += await tx.$executeRawUnsafe(`UPDATE ${table} SET ${column} = $2 || substr(${column}, length($1) + 1)
        WHERE left(${column}, length($1)) = $1 AND substr(${column}, length($1) + 1) = ANY($3::text[])`, OLD, base, list);
    }
    for (const [table, column, type] of LISTS) {
      const rows = await tx.$queryRawUnsafe<{ id: string; said: string }[]>(`SELECT id::text AS id, ${column}::text AS said FROM ${table} WHERE strpos(${column}::text, $1) > 0 FOR UPDATE`, OLD);
      for (const row of rows) {
        const next = row.said.replace(ADDRESS, (all, path) => (paths.has(path) ? base + path : all));
        if (next !== row.said) n += await tx.$executeRawUnsafe(`UPDATE ${table} SET ${column} = $1::${type} WHERE id::text = $2`, next, row.id);
      }
    }
    return n;
  }, { timeout: 120_000, maxWait: 20_000 });
}

async function main() {
  if (!hasGarage()) throw new Error('the storage settings (MEDIA_PUBLIC_URL, S3_...) are missing');
  const shops = (process.argv[2] ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const [apply, copying] = [process.argv.includes('--apply'), process.argv.includes('--apply') || process.argv.includes('--copy')];
  if (!shops.length || shops[0].startsWith('--')) throw new Error('name the shops first, with commas between them');
  const known = await prisma.$queryRawUnsafe<{ client_id: string }[]>('SELECT client_id FROM client_settings WHERE client_id = ANY($1)', shops);
  const unknown = shops.filter(s => !known.some(k => k.client_id === s));
  if (unknown.length) throw new Error(`no such shop: ${unknown.join(', ')}`);
  sharp.cache(false); sharp.concurrency(2);
  await tryStorage();

  const kinds = new Map<string, string>();   // file name -> what uses it first
  for (const row of await prisma.$queryRawUnsafe<{ kind: string; said: string | null }[]>(USED, shops)) {
    for (const [, path] of (row.said ?? '').matchAll(ADDRESS)) if (!kinds.has(path)) kinds.set(path, row.kind);
  }
  const count: Record<string, number> = {};
  for (const kind of kinds.values()) count[kind] = (count[kind] ?? 0) + 1;
  for (const [kind, n] of Object.entries(count)) console.log(`${String(n).padStart(6)}  ${kind}`);
  if (!copying) { console.log(`Would copy: ${kinds.size} photos still at Supabase. Nothing was changed.`); return 0; }

  const done = new Set<string>(), queue = [...kinds.keys()];
  let copied = 0, there = 0, missing = 0, failed = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const said = await copy(path).catch(() => copy(path!)).catch(e => { console.log(`  FAILED ${path}: ${(e as Error).message}`); return 'failed' as const; });
      if (said === 'copied') copied++; else if (said === 'there') there++; else if (said === 'missing') { missing++; console.log(`  not at Supabase any more: ${path}`); } else failed++;
      if (said === 'copied' || said === 'there') done.add(path);
      if ((copied + there + missing + failed) % 200 === 0) console.log(`  ... ${copied + there + missing + failed} of ${kinds.size}`);
    }
  }));
  console.log(`Copied: ${copied} photos. There before: ${there}. Missing at Supabase: ${missing}. Failed: ${failed}.`);
  if (!apply) { console.log('No address was changed yet.'); return failed ? 1 : 0; }
  console.log(`Changed: ${await changeAddresses(done)} saved addresses.`);
  return failed ? 1 : 0;
}

main().then(code => process.exit(code), e => { console.error(`FAILED: ${(e as Error).message}`); process.exit(1); });

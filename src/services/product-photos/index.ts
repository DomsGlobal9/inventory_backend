import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { prisma } from '../../lib/prisma';
import { mediaStorage } from '../../lib/mediaStorage';
import { badRequest, notFound } from '../../utils/httpError';
import { imageService } from '../image.service';

/**
 * Photos for many products at once (29 Oct): the step after a sheet import, and any time after.
 *
 *   match()    -- which product, and which colour, each file name is for. A folder of photos named by
 *                 SKU ("KS-104.jpg"), variant code or product code, with the colour and a number if
 *                 there are more ("KS-104-green-2.jpg"). Nothing is uploaded here; the browser puts each
 *                 file in storage itself (the product page's own upload-url + register), so a big folder
 *                 never passes through this server.
 *   fromLink() -- a photo the shop already has online (the sheet's Photos column): fetched here, checked
 *                 to be a real picture, put in storage, and registered like an upload. Only public https
 *                 addresses: never this machine, a private network, or a cloud's metadata address.
 *
 * A colour's photo is registered against every size of that colour (one file, one row per variant),
 * as the product page does, so the shop shows it whichever size is chosen.
 */

export const MAX_FILES = 1000;
export const MAX_BYTES = 15 * 1024 * 1024;
const MAX_POSITION = 20;
const PICTURE = /\.(jpe?g|png|webp)$/i;
const APPLE = /\.(heic|heif)$/i;

/** One spelling: lower case, spaces and underscores as hyphens, no doubled hyphens. */
const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');

type Variant = { id: string; sku: string; variantCode: string; colorName: string | null };
type Product = { id: string; title: string; productCode: string; status: string; variants: Variant[]; hasPhotos: boolean; dressType?: string | null };

export type Match = {
  name: string;
  status: 'MATCHED' | 'UNMATCHED' | 'NOT_A_PHOTO';
  reason?: string;
  productId?: string; productTitle?: string; productCode?: string; productStatus?: string;
  /** The garment, so the screen knows whether the catalog views can be made for it (2 Dec 2026). */
  dressType?: string | null;
  /** The colour the photo shows (null: the piece as a whole), and every variant of it. */
  colour?: string | null; variantIds?: string[];
  /** Its place among that colour's photos, when the name says (KS-104-green-2.jpg -> 2). */
  position?: number | null;
  hasPhotos?: boolean;
  /** This product already has a photo by this exact file name: most likely the same folder added twice. */
  already?: boolean;
};

async function catalogue(clientId: string): Promise<Product[]> {
  const rows = await prisma.product.findMany({
    where: { clientId, trashedAt: null, status: { not: 'TRASHED' as any } },
    select: {
      id: true, title: true, productCode: true, status: true, dressType: true,
      variants: { select: { id: true, sku: true, variantCode: true, colorName: true } },
      images: { where: { imageType: { in: ['COVER', 'GALLERY'] as any } }, select: { id: true }, take: 1 }
    }
  });
  return rows.map(r => ({ id: r.id, title: r.title, productCode: r.productCode, status: String(r.status), variants: r.variants, hasPhotos: r.images.length > 0, dressType: r.dressType }));
}

/** Which product (and colour) each file name is for. Names only; the files stay in the browser. */
export async function match(clientId: string, rawNames: unknown): Promise<{ files: Match[]; withoutPhotos: { id: string; title: string; productCode: string }[] }> {
  if (!Array.isArray(rawNames) || rawNames.length === 0) throw badRequest('Choose some photos first.');
  if (rawNames.length > MAX_FILES) throw badRequest(`That is ${rawNames.length} photos. Add up to ${MAX_FILES} at a time.`);
  const names = rawNames.map(n => String(n ?? '').split(/[\\/]/).pop()!.slice(0, 200));

  const products = await catalogue(clientId);
  const byVariant = new Map<string, { p: Product; v: Variant }>();
  const byProduct = new Map<string, Product>();
  for (const p of products) {
    byProduct.set(norm(p.productCode), p);
    for (const v of p.variants) { byVariant.set(norm(v.sku), { p, v }); byVariant.set(norm(v.variantCode), { p, v }); }
  }
  const colourOf = (p: Product, colour: string | null) => {
    const vs = colour == null ? [] : p.variants.filter(v => (v.colorName ?? '') === colour);
    return { colour, variantIds: vs.map(v => v.id) };
  };
  const findColour = (p: Product, word: string) => {
    const want = norm(word);
    const hit = p.variants.find(v => v.colorName && norm(v.colorName) === want);
    return hit?.colorName ?? null;
  };

  /** A stem that is a code exactly, or a code then a colour of that product. */
  const resolve = (stem: string): Omit<Match, 'name' | 'status' | 'position'> | null => {
    const asVariant = byVariant.get(stem);
    if (asVariant) return { productId: asVariant.p.id, ...colourOf(asVariant.p, asVariant.v.colorName ?? null), product: asVariant.p } as any;
    const asProduct = byProduct.get(stem);
    if (asProduct) return { productId: asProduct.id, colour: null, variantIds: noColourTargets((asProduct as any).variants ?? []), product: asProduct } as any;
    // "<code>-<colour>": every place the name could split, longest code first.
    const parts = stem.split('-');
    for (let i = parts.length - 1; i >= 1; i--) {
      const code = parts.slice(0, i).join('-'), word = parts.slice(i).join('-');
      const hit = byVariant.get(code)?.p ?? byProduct.get(code);
      if (!hit) continue;
      const colour = findColour(hit, word);
      if (colour) return { productId: hit.id, ...colourOf(hit, colour), product: hit } as any;
    }
    return null;
  };

  const files: Match[] = names.map(name => {
    if (APPLE.test(name)) return { name, status: 'NOT_A_PHOTO', reason: 'An iPhone HEIC photo. Save it as JPG (or set the camera to "Most compatible") and add it again.' };
    if (!PICTURE.test(name)) return { name, status: 'NOT_A_PHOTO', reason: 'Not a JPG, PNG or WebP photo.' };
    const stem = norm(name.replace(PICTURE, ''));
    // Whole name first: "KS-104" is a code, not KS with photo number 104.
    let found = resolve(stem), position: number | null = null;
    if (!found) {
      const m = /^(.*?)-?\(?(\d{1,2})\)?$/.exec(stem);
      if (m && m[1] && Number(m[2]) >= 1 && Number(m[2]) <= MAX_POSITION) {
        found = resolve(norm(m[1]));
        if (found) position = Number(m[2]);
      }
    }
    if (!found) return { name, status: 'UNMATCHED', reason: 'No product, SKU or colour with that name.' };
    const p: Product = (found as any).product;
    return {
      name, status: 'MATCHED', productId: p.id, productTitle: p.title, productCode: p.productCode, productStatus: p.status,
      colour: found.colour ?? null, variantIds: found.variantIds ?? [], position, hasPhotos: p.hasPhotos, dressType: p.dressType ?? null
    };
  });

  // A file name this product already has a photo by: the folder added a second time. Shown, and left
  // out of the upload unless the person ticks it back in.
  const matched = files.filter(f => f.status === 'MATCHED');
  if (matched.length) {
    const have = await prisma.productImage.findMany({
      where: { productId: { in: [...new Set(matched.map(f => f.productId!))] }, fileName: { in: [...new Set(matched.map(f => f.name))] } },
      select: { productId: true, fileName: true }
    });
    const seen = new Set(have.map(h => `${h.productId}|${h.fileName}`));
    for (const f of matched) f.already = seen.has(`${f.productId}|${f.name}`);
  }

  // Drafts with no photo, and nothing in this folder for them either: what still needs a picture.
  const covered = new Set(files.filter(f => f.status === 'MATCHED').map(f => f.productId));
  const withoutPhotos = products.filter(p => p.status === 'DRAFT' && !p.hasPhotos && !covered.has(p.id))
    .slice(0, 200).map(p => ({ id: p.id, title: p.title, productCode: p.productCode }));
  return { files, withoutPhotos };
}

/** For a photo whose name matched nothing: products by name, code or SKU, with their colours, to pick from. */
export async function find(clientId: string, raw: unknown) {
  const q = String(raw ?? '').trim().slice(0, 60);
  if (q.length < 2) return [];
  const rows = await prisma.product.findMany({
    where: {
      clientId, trashedAt: null, status: { not: 'TRASHED' as any },
      OR: [
        { title: { contains: q, mode: 'insensitive' } },
        { productCode: { contains: q, mode: 'insensitive' } },
        { variants: { some: { sku: { contains: q, mode: 'insensitive' } } } }
      ]
    },
    orderBy: { updatedAt: 'desc' }, take: 8,
    select: {
      id: true, title: true, productCode: true, status: true,
      variants: { select: { id: true, colorName: true } },
      images: { where: { imageType: { in: ['COVER', 'GALLERY'] as any } }, select: { id: true }, take: 1 }
    }
  });
  return rows.map(r => {
    const colours = new Map<string, string[]>();
    for (const v of r.variants) if (v.colorName) colours.set(v.colorName, [...(colours.get(v.colorName) ?? []), v.id]);
    return {
      id: r.id, title: r.title, productCode: r.productCode, status: String(r.status), hasPhotos: r.images.length > 0,
      colours: [...colours.entries()].map(([colour, variantIds]) => ({ colour, variantIds })),
      // Picked for a photo with no colour: every size when the product has no colours (noColourTargets).
      wholeVariantIds: noColourTargets(r.variants)
    };
  });
}

// ---- A photo the shop already has online ---------------------------------------------------------

/** Share links that open a page rather than the picture, turned into the picture itself. */
export function directLink(raw: string): string {
  const u = new URL(raw);
  if (/(^|\.)drive\.google\.com$/.test(u.hostname) && u.pathname !== '/thumbnail') {
    const id = /\/file\/d\/([^/]+)/.exec(u.pathname)?.[1] ?? u.searchParams.get('id');
    if (id) return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`;
  }
  if (/(^|\.)dropbox\.com$/.test(u.hostname)) { u.searchParams.set('dl', '1'); return u.toString(); }
  return u.toString();
}

/** The id in a Google Drive folder link, or null when it is not one. */
export function driveFolderId(raw: string): string | null {
  let u: URL; try { u = new URL(raw.trim()); } catch { return null; }
  if (!/(^|\.)drive\.google\.com$/.test(u.hostname)) return null;
  const id = /\/folders\/([^/]+)/.exec(u.pathname)?.[1] ?? (/folderview|\/open/.test(u.pathname) ? u.searchParams.get('id') : null);
  return id && /^[\w-]{10,80}$/.test(id) ? id : null;
}
/** The id in a Google Drive link to one file, or null. */
const driveFileId = (raw: string) => {
  try {
    const u = new URL(raw);
    if (!/(^|\.)drive\.google\.com$/.test(u.hostname)) return null;
    return /\/file\/d\/([^/]+)/.exec(u.pathname)?.[1] ?? u.searchParams.get('id');
  } catch { return null; }
};

/** A local test serves its own pretend Drive (the same origin as PHOTO_LINKS_TEST_ORIGIN); never in production. */
const DRIVE = () => (process.env.NODE_ENV !== 'production' && process.env.DRIVE_TEST_ORIGIN) || 'https://drive.google.com';
const MAX_FOLDERS = 200;
const PRIVATE_FOLDER = 'This Google Drive folder is private, or the link is not complete. In Google Drive, right-click the folder, choose Share, set "General access" to "Anyone with the link", copy the link, and paste it again.';
const words = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/** What Google's own page for a shared folder lists: files and folders, by name. Exported for the test. */
export function readDrivePage(html: string): { name: string; id: string; folder: boolean }[] {
  return html.split('class="flip-entry"').slice(1).flatMap(part => {
    const link = /href="https:\/\/(?:drive|docs)\.google\.com\/([^"]+)"/.exec(part)?.[1];
    const name = /class="flip-entry-title">([^<]*)</.exec(part)?.[1];
    if (!link || name === undefined) return [];
    const folder = /^drive\/(?:u\/\d+\/)?folders\/([\w-]+)/.exec(link), file = /(?:^|\/)d\/([\w-]+)/.exec(link);
    const id = folder?.[1] ?? file?.[1];
    return id ? [{ name: words(name).trim(), id, folder: !!folder }] : [];
  });
}

/**
 * The photos in a shared Google Drive folder and the folders inside it (28 Dec 2026): each one's name and its link, for
 * the import to put on the right rows. Reads the page Google shows anybody who has the link, so the shop connects
 * nothing and hands over no login; a folder that is not shared is refused with how to share it.
 */
export async function driveFolder(raw: unknown) {
  const link = typeof raw === 'string' ? raw.trim() : '';
  if (!link) throw badRequest('Paste the Google Drive folder link first.');
  const root = driveFolderId(link);
  if (!root) throw badRequest(driveFileId(link) ? 'That is a link to one photo. Open the folder in Google Drive and copy the folder\'s link.' : 'That is not a Google Drive folder link. It looks like https://drive.google.com/drive/folders/...');
  const files: { name: string; url: string; folder: string }[] = [];
  let notPhotos = 0, tooMany = false;
  const seen = new Set([root]);
  let level = [{ id: root, path: '' }];
  // Folder by folder, four at a time, three deep: Photos / Saree / Red.
  for (let depth = 0; depth < 4 && level.length; depth++) {
    const next: typeof level = [];
    for (let i = 0; i < level.length; i += 4) {
      const pages = await Promise.all(level.slice(i, i + 4).map(async f => ({ f, html: await drivePage(f.id) })));
      for (const { f, html } of pages) {
        if (html === null) { if (f.id === root) throw badRequest(PRIVATE_FOLDER); continue; }
        for (const e of readDrivePage(html)) {
          if (e.folder) {
            if (seen.has(e.id)) continue;
            if (seen.size >= MAX_FOLDERS) { tooMany = true; continue; }
            seen.add(e.id); next.push({ id: e.id, path: f.path ? `${f.path}/${e.name}` : e.name });
          } else if (PICTURE.test(e.name) || APPLE.test(e.name)) {
            if (files.length >= MAX_FILES) { tooMany = true; continue; }
            files.push({ name: e.name, url: `${DRIVE()}/file/d/${e.id}/view`, folder: f.path });
          } else notPhotos++;
        }
      }
    }
    level = next;
  }
  return { files, notPhotos, tooMany };
}

/** Several folders at once: a sheet whose rows each name their own Drive folder. Each link gets its own answer. */
export async function driveFolders(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length) throw badRequest('Paste the Google Drive folder link first.');
  if (raw.length > 25) throw badRequest('Up to 25 folder links at a time.');
  const out: { url: string; files?: { name: string; url: string; folder: string }[]; error?: string }[] = [];
  for (let i = 0; i < raw.length; i += 5) {
    out.push(...await Promise.all(raw.slice(i, i + 5).map(async u => {
      const url = String(u ?? '');
      try { return { url, files: (await driveFolder(url)).files }; } catch (e: any) { if (!e?.statusCode) throw e; return { url, error: e.message as string }; }
    })));
  }
  return { folders: out };
}

/** Google's page for one shared folder; null when it is not shared (Google answers 404, or asks to sign in). */
async function drivePage(id: string): Promise<string | null> {
  const url = new URL(`${DRIVE()}/embeddedfolderview?id=${id}`);
  await assertPublic(url);
  const res = await ask(url).catch(() => null);
  if (!res) throw badRequest('Google Drive did not answer just now. Try again in a minute.');
  if (res.status === 429 || res.status >= 500) { res.body.resume(); throw badRequest('Google Drive is busy just now. Try again in a few minutes.'); }
  if (res.status !== 200) { res.body.resume(); return null; }
  let html = '';
  res.body.setEncoding('utf8');
  for await (const chunk of res.body) { html += chunk; if (html.length > 8_000_000) { res.body.destroy(); break; } }
  // Signed-out Google can also answer 200 with its sign-in page.
  return /flip-list|flip-entr/.test(html) ? html : null;
}

/** Addresses a shop's sheet must never make this server fetch: this machine, private networks, cloud metadata. */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  // An IPv4 address written as IPv6 (::ffff:127.0.0.1, or ::ffff:7f00:1): judged as the IPv4 it is,
  // and refused when it is in the hex spelling rather than guessed at.
  if (v.startsWith('::ffff:')) return net.isIPv4(v.slice(7)) ? isPrivateAddress(v.slice(7)) : true;
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

/**
 * One exact origin a local test suite serves its own pictures from (PHOTO_LINKS_TEST_ORIGIN, e.g.
 * http://127.0.0.1:18201). Never in production, and only that origin: every other private address is
 * still refused in the same run, so the suite can prove the refusals too.
 */
export const isTestOrigin = (u: URL) => process.env.NODE_ENV !== 'production'
  && !!process.env.PHOTO_LINKS_TEST_ORIGIN && u.origin === process.env.PHOTO_LINKS_TEST_ORIGIN;

async function assertPublic(u: URL) {
  if (u.username || u.password) throw badRequest('That photo link has a password in it. Use a plain public link.');
  if (isTestOrigin(u)) return;
  if (u.protocol !== 'https:') throw badRequest('Only https links can be used for photos.');
  if (u.port && u.port !== '443') throw badRequest('That photo link is not a normal public address.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map(a => a.address);
  if (ips.length === 0) throw badRequest('That photo link\'s website could not be found.');
  if (ips.some(isPrivateAddress)) throw badRequest('That photo link is not a public address.');
}

/** What the bytes really are (not what the website claims). */
function pictureType(b: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * The address is checked again at the moment of connecting, not only before: a name can answer a public
 * address to the first look-up and a private one to the second (DNS rebinding). Node asks this for every
 * connection it opens, so what it connects to is exactly what was checked.
 */
function checkedLookup(hostname: string, options: any, cb: (...a: any[]) => void) {
  dns.lookup(hostname, { all: true }).then(addrs => {
    if (!addrs.length) return cb(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));
    if (addrs.some(a => isPrivateAddress(a.address))) return cb(Object.assign(new Error('private address'), { code: 'EPRIVATE' }));
    if (options?.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  }, err => cb(err));
}

type Answer = { status: number; location: string | null; length: number; body: http.IncomingMessage };

function ask(url: URL): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, {
      headers: { 'user-agent': 'ScaleEzy-photo-import', accept: 'image/*' },
      timeout: 20_000,
      ...(isTestOrigin(url) ? {} : { lookup: checkedLookup as any })
    }, res => resolve({
      status: res.statusCode ?? 0,
      location: typeof res.headers.location === 'string' ? res.headers.location : null,
      length: Number(res.headers['content-length'] ?? 0),
      body: res
    }));
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
  });
}

async function download(raw: string): Promise<{ bytes: Buffer; type: string }> {
  const drive = driveFileId(raw);
  if (!drive) return fetchPicture(raw);
  try { return await fetchPicture(raw); } catch (e) {
    // An iPhone HEIC, or a camera photo over 15 MB: Google makes a large JPEG of it, which is all a shop page needs.
    try { return await fetchPicture(`https://drive.google.com/thumbnail?id=${encodeURIComponent(drive)}&sz=w2400`); } catch { throw e; }
  }
}

async function fetchPicture(raw: string): Promise<{ bytes: Buffer; type: string }> {
  let url = new URL(directLink(raw));
  for (let hop = 0; hop < 4; hop++) {
    await assertPublic(url);
    const res = await ask(url).catch((e: any) => {
      if (e?.code === 'EPRIVATE') throw badRequest('That photo link is not a public address.');
      if (e?.code === 'ETIMEDOUT') throw badRequest('That photo link took too long to answer. Try it again, or use another link.');
      throw badRequest('That photo could not be downloaded. Check the link opens in a browser without signing in.');
    });
    if (res.status >= 300 && res.status < 400 && res.location) {
      res.body.resume();
      // Every hop is checked again: a public address may not hand us on to a private one.
      url = new URL(res.location, url);
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      res.body.resume();
      throw badRequest(res.status === 429 || res.status >= 500 ? 'The website with this photo is busy just now. Try again in a minute.'
        : 'This photo is not there, or it is private. Check that its link opens in a browser without signing in.');
    }
    if (res.length > MAX_BYTES) { res.body.destroy(); throw badRequest('That photo is bigger than 15 MB.'); }
    const chunks: Buffer[] = []; let total = 0;
    try {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > MAX_BYTES) { res.body.destroy(); throw badRequest('That photo is bigger than 15 MB.'); }
        chunks.push(chunk);
      }
    } catch (e: any) {
      if (e?.statusCode) throw e;
      throw badRequest('That photo stopped downloading halfway. Try it again.');
    }
    const bytes = Buffer.concat(chunks);
    const type = pictureType(bytes);
    if (!type) throw badRequest('That link is not a JPG, PNG or WebP photo (it may be a web page asking to sign in).');
    return { bytes, type };
  }
  throw badRequest('That photo link sends you round too many times.');
}

/*
 * A photo that names no colour (2 Dec 2026): on a product WITHOUT colours it is a photo of every size -- the Images tab
 * shows photos by colour, and a size-only product's photos are its sizes' photos; on a product WITH colours it is a
 * photo of the whole piece, as before. One rule for a sheet's links, a sheet's files and a folder photo named by code.
 */
export const noColourTargets = (variants: { id: string; colorName: string | null }[]) =>
  variants.some(v => (v.colorName ?? '').trim()) ? [] : variants.map(v => v.id);

/**
 * One photo from a link onto a product (and every size of a colour). `position` 1 with no cover yet
 * becomes the product's main photo. Returns how many rows it registered.
 */
export async function fromLink(clientId: string, input: { productId?: unknown; colour?: unknown; url?: unknown; position?: unknown }) {
  const productId = typeof input.productId === 'string' ? input.productId : '';
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!productId) throw badRequest('Which product is missing.');
  if (!url) throw badRequest('Which photo link is missing.');
  try { new URL(url); } catch { throw badRequest('That is not a web link.'); }
  if (driveFolderId(url)) throw badRequest('That link is a whole Google Drive folder, not one photo.');
  const product = await prisma.product.findFirst({
    where: { id: productId, clientId, trashedAt: null },
    select: { id: true, title: true, status: true, variants: { select: { id: true, colorName: true } }, images: { where: { isPrimary: true }, select: { variantId: true } } }
  });
  if (!product) throw notFound('That product could not be found.');
  const colour = typeof input.colour === 'string' && input.colour.trim() ? input.colour.trim() : null;
  const variantIds = colour ? product.variants.filter(v => (v.colorName ?? '').toLowerCase() === colour.toLowerCase()).map(v => v.id) : noColourTargets(product.variants);
  if (colour && variantIds.length === 0) throw badRequest(`This product has no colour called ${colour}.`);
  const position = Number.isInteger(Number(input.position)) ? Math.max(1, Math.min(MAX_POSITION, Number(input.position))) : 1;

  // The same sheet imported twice must not add the same photo twice: the link's fingerprint is kept in
  // the file name, and a link this product already has is left alone.
  const mark = `link-${crypto.createHash('sha256').update(url).digest('hex').slice(0, 12)}`;
  const already = await prisma.productImage.findFirst({ where: { productId, fileName: { startsWith: mark } }, select: { id: true } });
  const said = { productId, productTitle: product.title, productStatus: String(product.status) };
  if (already) return { ...said, registered: 0, already: true };

  const { bytes, type } = await download(url);
  const ext = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
  const storagePath = `${clientId}/${productId}/${Date.now()}_${mark}.${ext}`;
  const { error } = await mediaStorage.from('inventory-images').upload(storagePath, bytes, { contentType: type, upsert: false });
  if (error) {
    console.error('[product-photos] storage refused a photo:', error.message);
    throw { statusCode: 502, message: 'The photo could not be saved just now. Try again in a minute.' };
  }
  const publicUrl = mediaStorage.from('inventory-images').getPublicUrl(storagePath).data.publicUrl;
  // A primary is per set (the piece, or one size of a colour), as addImage keeps it: the first photo
  // of a set that has none becomes its main one, and a set that already has one keeps it.
  const hasPrimary = new Set(product.images.map(i => i.variantId ?? ''));
  const targets = variantIds.length ? variantIds : [undefined];
  for (const variantId of targets) {
    await imageService.addImage(productId, clientId, {
      url: publicUrl, storagePath, imageType: 'GALLERY', orderIndex: position - 1, generated: false,
      isPrimary: position === 1 && !hasPrimary.has(variantId ?? ''), fileName: `${mark}.${ext}`, fileSize: bytes.length,
      ...(variantId ? { variantId } : {})
    });
  }
  return { ...said, registered: targets.length, already: false, storagePath, publicUrl };
}

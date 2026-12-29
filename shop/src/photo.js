/**
 * Photographs at the size they are shown, not the size they were uploaded (29 Oct).
 *
 * Every tile downloaded the shop's full photograph -- 896x1200, about 550 KB -- to show it 176 px
 * wide, so on a 4G phone the first four sarees took over six seconds to appear. The storage the
 * photographs lived in first (Supabase) makes a smaller copy on request: the same photograph 420 px wide
 * is about 48 KB. Only addresses in that storage are changed; anything else is used as it is.
 *
 * Each place says how wide it is shown (`sizes`) and is offered a few widths (`srcset`), so a phone
 * with a sharp screen gets enough pixels and a laptop gets more, and nobody downloads the original
 * just to shrink it. A copy that fails to come back falls back to the original (see Shot).
 */
const OBJECT = '/storage/v1/object/public/';
const RENDER = '/storage/v1/render/image/public/';

/**
 * Photos on our own storage (30 Dec). It only keeps files, so the server saves three smaller copies with each photo
 * (backend src/lib/mediaStorage.ts, the same widths) and here the nearest one that is large enough is asked for. A
 * banner is at most 2000 wide and light already, so on a large screen the banner itself is the widest choice.
 */
const OWN = /^https?:\/\/[^/]+\/inventory-images\//;
const SMALL_WIDTHS = [240, 540, 1080];
const isOwn = (url) => typeof url === 'string' && OWN.test(url);
const smallCopy = (url, width) => {
  const base = url.match(OWN)[0];
  return `${base}small/${SMALL_WIDTHS.find(w => w >= width) ?? 1080}/${url.slice(base.length).split(/[?#]/)[0]}.webp`;
};

export const canResize = (url) => isOwn(url) || (typeof url === 'string' && url.includes(OBJECT));

/**
 * The photograph `width` pixels wide (its height follows), or the address unchanged.
 *
 * resize=contain is not optional. Given only a width, the storage keeps the ORIGINAL height and crops
 * the sides to make up the difference: a 2000x667 banner asked for at 1080 came back 1080x667 with
 * its words cut off, and a 896x1200 saree at 540 came back 540x1200, a narrow strip of the saree.
 * contain fits the whole photograph inside that box instead: 1080x360, 540x723.
 */
export function sized(url, width, quality = 82) {
  if (isOwn(url)) return smallCopy(url, width);
  if (!canResize(url)) return url;
  return `${url.replace(OBJECT, RENDER)}${url.includes('?') ? '&' : '?'}width=${width}&quality=${quality}&resize=contain`;
}

/** A srcset of those widths, or undefined when the address cannot be resized. */
export function widths(url, list, quality) {
  if (isOwn(url)) {
    const most = Math.max(...list);
    const sizes = SMALL_WIDTHS.filter((w, i) => i === 0 || SMALL_WIDTHS[i - 1] < most);
    return [...sizes.map(w => `${smallCopy(url, w)} ${w}w`), ...(url.includes('/shop-banners/') ? [`${url} 2000w`] : [])].join(', ');
  }
  if (!canResize(url)) return undefined;
  return list.map(w => `${sized(url, w, quality)} ${w}w`).join(', ');
}

/** The usual sets. */
// Quality 82 rather than 72: at 72 the zari on a tile looked smudged (owner, 29 Oct). The big product
// photograph is never resized at all (ProductPage), only these smaller places.
export const TILE = [240, 360, 540, 720];
export const THUMB = 240;
export const BANNER = [640, 1080, 1600, 2000];

/** onError for a plain <img> given a small copy: once, back to the original photograph. */
export const orWhole = (original) => (e) => {
  const img = e.currentTarget;
  if (img.dataset.whole || !original) return;
  img.dataset.whole = '1';
  img.removeAttribute('srcset');
  img.src = original;
};

/**
 * A banner of the shape the upload asks for (3:1, or wider) is marked when its picture is in, so it
 * fills its whole width at its own shape -- no grey strips either side (3 Nov). An older upload of
 * another shape stays unmarked and keeps the height cap, so a square photograph cannot take the page.
 */
export const BANNER_MIN_RATIO = 2.7;   // the upload's 3:1 less its 10% give (services/online-shop/banners.ts SHAPE)
export const markFits = (e) => {
  const i = e.currentTarget;
  if (i.naturalWidth && i.naturalHeight && i.naturalWidth / i.naturalHeight >= BANNER_MIN_RATIO) i.dataset.fits = '';
  else delete i.dataset.fits;
};

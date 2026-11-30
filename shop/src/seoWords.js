/**
 * The words in a product's address, and what its photos show (PLAN-seo.md, 30 Nov 2026).
 *
 * MUST say exactly what the server says (backend/src/services/online-shop/seo.ts urlWords): the server tells Google
 * that /p/<code>/<words> is the product's one address, and the links here should be that same address.
 */
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const has = (hay, word) => {
  const h = hay.toLowerCase(), w = word.toLowerCase();
  if (!w) return true;
  if (h.includes(w)) return true;
  return h.split(/[^a-z0-9]+/).some(t => t.length >= 5 && (w.includes(t) || t.includes(w)));
};

export function urlWords(title, colours = []) {
  const t = clean(title);
  const colour = colours.length === 1 && !has(t, colours[0]) ? `${colours[0]} ` : '';
  const words = `${colour}${t}`
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const short = words.length <= 70 ? words : words.slice(0, 70).replace(/-[^-]*$/, '');
  return short || 'product';
}

const coloursOf = (p) => [...new Set((p?.variants ?? []).map(v => clean(v.colour)).filter(Boolean))];

/** /<shop>/p/<code>/<words>, plus anything after it (?v=, ?colour=). */
export function productPath(slug, p, rest = '') {
  return `/${slug}/p/${encodeURIComponent(p.productCode)}/${urlWords(p.title, coloursOf(p))}${rest}`;
}

/** "Maroon Kanchi silk saree, photo 2": what a photo shows, for Google Images and for people who cannot see it. */
export function photoAlt(p, img, i) {
  const name = clean(p?.title) || 'Product';
  const colour = clean((p?.variants ?? []).find(v => v.variantCode && v.variantCode === img?.variantCode)?.colour)
    || (coloursOf(p).length === 1 ? coloursOf(p)[0] : '');
  const base = colour && !has(name, colour) ? `${colour.charAt(0).toUpperCase()}${colour.slice(1)} ${name.charAt(0).toLowerCase()}${name.slice(1)}` : name;
  return i > 0 ? `${base}, photo ${i + 1}` : base;
}

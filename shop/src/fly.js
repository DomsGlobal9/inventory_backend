/**
 * The heart that flies to the Wishlist (13 Nov, owner: "see how Myntra works in the mobile app").
 *
 * Saving a piece used to change a number in the top bar that a shopper on a phone easily misses. Now a small
 * filled heart pops out of the button they tapped and flies, on a curve, into the Wishlist icon; the icon
 * jolts and its count goes up the moment it lands -- so the eye is carried to where the piece went.
 *
 * Built with the Web Animations API on two nested elements: the outer one moves sideways at an even pace, the
 * inner one rises with an easing that starts fast and slows, and together they draw an arc. Only transform and
 * opacity move, so it stays on the compositor on a mid-range Android. Nothing flies for anyone who asked their
 * device for less motion, or when the Wishlist icon is not on screen: the count simply changes.
 */
const HEART = 'M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2Z';
export const FLIGHT_MS = 640;
const POP_MS = 160;

let inAir = 0;
const LANDED = 'shop:heart-landed';

/** How many hearts are on their way right now (the top bar holds its count until they land). */
export const heartsInAir = () => inAir;

/** Call `fn` each time a heart lands. Returns the way to stop. */
export function onHeartLanded(fn) {
  window.addEventListener(LANDED, fn);
  return () => window.removeEventListener(LANDED, fn);
}

const calm = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** The Wishlist icon in the top bar, if it is on screen. */
function target() {
  const el = document.querySelector('[data-wish-target]');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const visible = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  return visible ? r : null;
}

/**
 * Fly a heart from `fromEl` to the Wishlist icon. Resolves when it has landed (at once when nothing flies).
 */
export function flyHeart(fromEl) {
  const to = target();
  const from = fromEl?.getBoundingClientRect?.();
  if (!to || !from || calm() || typeof document.body.animate !== 'function') return Promise.resolve(false);

  const size = 22;
  const sx = from.left + from.width / 2 - size / 2;
  const sy = from.top + from.height / 2 - size / 2;
  const dx = to.left + to.width / 2 - size / 2 - sx;
  const dy = to.top + to.height / 2 - size / 2 - sy;

  const outer = document.createElement('div');
  outer.className = 'flyheart';
  outer.setAttribute('aria-hidden', 'true');
  outer.style.cssText = `left:${sx}px;top:${sy}px;width:${size}px;height:${size}px`;
  const inner = document.createElement('div');
  inner.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24"><path d="${HEART}" fill="currentColor"/></svg>`;
  outer.appendChild(inner);
  document.body.appendChild(outer);
  inAir++;

  // Pop out of the button first, then travel: sideways evenly, upward fast-then-slow (the arc), shrinking in.
  const pop = POP_MS / (POP_MS + FLIGHT_MS);
  const across = outer.animate(
    [{ transform: 'translateX(0)' }, { transform: 'translateX(0)', offset: pop }, { transform: `translateX(${dx}px)` }],
    { duration: POP_MS + FLIGHT_MS, easing: 'linear', fill: 'forwards' }
  );
  inner.animate(
    [
      { transform: 'translateY(0) scale(0.2)', opacity: 0 },
      { transform: 'translateY(-10px) scale(1.5)', opacity: 1, offset: pop * 0.7 },
      { transform: 'translateY(-6px) scale(1.3)', opacity: 1, offset: pop, easing: 'cubic-bezier(.2,.75,.35,1)' },
      { transform: `translateY(${dy}px) scale(0.45)`, opacity: 0.9 }
    ],
    { duration: POP_MS + FLIGHT_MS, fill: 'forwards' }
  );

  return new Promise(resolve => {
    const land = () => {
      outer.remove();
      inAir = Math.max(0, inAir - 1);
      window.dispatchEvent(new Event(LANDED));
      resolve(true);
    };
    across.onfinish = land;
    across.oncancel = land;
  });
}

/*
 * The piece that flies into the bag (16 Dec 2026, owner: the "add to bag" reel; option B).
 *
 * Add to bag lifts a small copy of the product photo off the page and flies it, on the same kind of arc as the
 * heart, into the bag in the top bar; the bag squashes, sparkles and counts up when it lands (Nav), and the button
 * fills green with its tick. Only transform and opacity move. Nothing flies for anyone who asked for less motion,
 * when the bag is off screen, or when there is no photo: the count simply changes and the bag jolts, as before.
 */
let bagAir = 0;
const BAG_LANDED = 'shop:bag-landed';
export const BAG_FLIGHT_MS = 720;
/** How many pieces are on their way to the bag right now (the top bar holds its count until they land). */
export const bagsInAir = () => bagAir;
/** Call `fn` each time a piece lands in the bag. Returns the way to stop. */
export function onBagLanded(fn) {
  window.addEventListener(BAG_LANDED, fn);
  return () => window.removeEventListener(BAG_LANDED, fn);
}
const onScreen = (el) => {
  const r = el?.getBoundingClientRect?.();
  return r && r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth ? r : null;
};

/** Fly the product photo (`photoEl`, an img) into the bag; from the button when the photo has scrolled away. */
export function flyToBag(photoEl, fromEl) {
  const to = onScreen(document.querySelector('[data-bag-target]'));
  const src = photoEl?.currentSrc || photoEl?.src;
  const from = onScreen(photoEl) || onScreen(fromEl);
  if (!to || !from || !src || calm() || typeof document.body.animate !== 'function') return Promise.resolve(false);

  // A card a little smaller than the photo (never more than 140px), centred where the photo is.
  const size = Math.max(56, Math.min(140, Math.min(from.width, from.height) * 0.6));
  const sx = from.left + from.width / 2 - size / 2;
  const sy = from.top + from.height / 2 - size / 2;
  const dx = to.left + to.width / 2 - size / 2 - sx;
  const dy = to.top + to.height / 2 - size / 2 - sy;

  const outer = document.createElement('div');
  outer.className = 'flyphoto';
  outer.setAttribute('aria-hidden', 'true');
  outer.style.cssText = `left:${sx}px;top:${sy}px;width:${size}px;height:${size}px`;
  const inner = document.createElement('div');
  inner.style.backgroundImage = `url("${String(src).replace(/"/g, '%22')}")`;
  outer.appendChild(inner);
  document.body.appendChild(outer);
  bagAir++;

  // Lift (a little up and bigger), then the arc: sideways evenly, up-and-over fast-then-slow, shrinking to a dot.
  const lift = 0.2;
  const across = outer.animate(
    [{ transform: 'translateX(0)' }, { transform: 'translateX(0)', offset: lift }, { transform: `translateX(${dx}px)` }],
    { duration: BAG_FLIGHT_MS, easing: 'cubic-bezier(.45,0,.55,1)', fill: 'forwards' }
  );
  inner.animate(
    [
      { transform: 'translateY(0) scale(.9) rotate(0)', opacity: 0.4, borderRadius: '14px' },
      { transform: 'translateY(-14px) scale(1.06) rotate(-4deg)', opacity: 1, offset: lift, easing: 'cubic-bezier(.3,.7,.4,1)' },
      // Over the top: a little above the bag's height at 60% of the way, then down into it.
      { transform: `translateY(${dy * 0.9 - 36}px) scale(.5) rotate(6deg)`, opacity: 1, offset: 0.6, easing: 'cubic-bezier(.55,0,.8,.5)' },
      { transform: `translateY(${dy}px) scale(.14) rotate(12deg)`, opacity: 0.7, borderRadius: '50%' }
    ],
    { duration: BAG_FLIGHT_MS, fill: 'forwards' }
  );

  return new Promise(resolve => {
    const land = () => {
      outer.remove();
      bagAir = Math.max(0, bagAir - 1);
      window.dispatchEvent(new Event(BAG_LANDED));
      resolve(true);
    };
    across.onfinish = land;
    across.oncancel = land;
  });
}

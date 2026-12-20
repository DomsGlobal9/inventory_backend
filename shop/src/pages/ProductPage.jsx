import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { getProduct, getProducts, money, askOnWhatsApp, shareThis , offerWords, markSeen } from '../api';
import LengthPicker from '../components/LengthPicker';
import { isMetre, cutOf, toCut, perMetre, lengthText, bySize } from '../units';
import DeliveryCheck from '../components/DeliveryCheck';
import TellTheShop from '../components/TellTheShop';
import { addToBag, useBag } from '../bag';
import { Problem, Say } from '../components/States';
/* Fetched only when somebody presses the button: most shoppers never do, and it carries a
   file reader and a whole sheet with it. */
const TryOn = lazy(() => import('../components/TryOn'));
import { Ticked } from '../components/Motion';
import { flyToBag } from '../fly';
import MoreToExplore, { forgetSeen } from '../components/MoreToExplore';
import Tile from '../components/Tile';
import Reviews, { Stars } from '../components/Reviews';
import Heart from '../components/Heart';
import Banners, { placed } from '../components/Banners';
import { sized, orWhole, THUMB } from '../photo';
import { wishlistOn } from '../account';
import { photoAlt } from '../seoWords';

/**
 * One piece: its photographs, the colours and sizes it comes in, and the way to buy it.
 *
 * COLOUR IS REAL HERE. The swatch is the shade the shop itself recorded against that variant, and
 * the photographs change with it, because a shop that took a photograph of the green saree meant
 * it to be seen when green is chosen. Where a shop recorded no shade, the word alone is shown --
 * guessing a colour from its name would put a browser's idea of "maroon" next to a photograph of
 * the shop's maroon, and they are not the same colour.
 *
 * Sizes and colours a customer cannot actually buy are struck through rather than hidden: a shop
 * that stocks S, M and L and has sold out of M should look like a shop that stocks three sizes.
 */

/** The WhatsApp mark, used wherever the shop offers a chat. */
const Wa = () => (
  <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2 22l5.25-1.38a9.9 9.9 0 0 0 4.79 1.22h.01c5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2Zm0 18.13h-.01a8.2 8.2 0 0 1-4.19-1.15l-.3-.18-3.12.82.83-3.04-.2-.31a8.22 8.22 0 0 1-1.26-4.36c0-4.54 3.7-8.23 8.25-8.23 2.2 0 4.27.86 5.83 2.41a8.18 8.18 0 0 1 2.41 5.83c0 4.54-3.7 8.21-8.24 8.21Zm4.52-6.16c-.25-.12-1.47-.72-1.69-.81-.23-.08-.39-.12-.56.13-.17.24-.64.8-.79.97-.14.16-.29.18-.54.06-.25-.13-1.05-.39-1.99-1.23-.74-.66-1.23-1.47-1.38-1.72-.14-.25-.01-.38.11-.5.11-.11.25-.29.37-.43.13-.15.17-.25.25-.41.08-.17.04-.31-.02-.43-.06-.12-.56-1.34-.76-1.84-.2-.48-.41-.42-.56-.43h-.48c-.17 0-.43.06-.66.31-.23.25-.86.85-.86 2.07 0 1.22.89 2.4 1.01 2.56.12.17 1.75 2.67 4.23 3.74.59.26 1.05.41 1.41.52.59.19 1.13.16 1.56.1.48-.07 1.47-.6 1.67-1.18.21-.58.21-1.07.15-1.18-.06-.11-.23-.17-.48-.29Z" />
  </svg>
);

/** What is worth saying about the saving: shoppers compare the percentage, not the difference. */
function saving(now, was) {
  const a = Number(now), b = Number(was);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return null;
  return Math.round(((b - a) / b) * 100);
}

/**
 * The photographs.
 *
 * One strip, one shape on every screen: the big photograph, and a rail of small ones lying down
 * underneath it. The rail used to stand upright beside the picture on a laptop and lie down only
 * on a phone, so the same shop looked like two different shops depending on what you opened it
 * on. Sideways everywhere -- dragged with a finger on a phone or a tablet, with the trackpad or
 * the thumbnails themselves on a laptop.
 */
/**
 * Share, as Myntra does it (owner, 29 Oct).
 *
 * On a phone: the phone's own share sheet, so the shopper picks WhatsApp, Instagram, Messages, Gmail,
 * or Copy link -- the name, the shop and the link, and WhatsApp draws the piece's photo from the link
 * preview the backend serves. Closing the sheet does nothing (it used to fall through to WhatsApp).
 * Where there is no share sheet (a laptop): a small menu with Copy link, WhatsApp and Email.
 */
function ShareButton({ shopName, product, bare = false }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  // A browser that will not copy at all: the link is shown, selected, to copy by hand (never the browser's prompt box).
  const [byHand, setByHand] = useState(false);
  const box = useRef(null);
  const menu = useRef(null);
  const [at, setAt] = useState(null);
  /*
   * Where the menu goes, against the real screen (5 Nov, owner: "going backward"). It is drawn on the page itself,
   * not inside .piece: .piece's entrance animation makes it a layer of its own, so the photographs further down
   * painted over the menu. Below the button when it fits above the buy bar, above it when not, always on screen.
   */
  useLayoutEffect(() => {
    if (!open) { setAt(null); return undefined; }
    const place = () => {
      const button = box.current?.getBoundingClientRect();
      if (!button) return;
      const GAP = 6, EDGE = 8;
      const width = menu.current?.offsetWidth || 190, height = menu.current?.offsetHeight || 140;
      const dock = document.querySelector('.dock[data-show="true"]')?.getBoundingClientRect();
      const floor = dock && dock.height > 0 && dock.top < window.innerHeight ? dock.top : window.innerHeight;
      const header = document.querySelector('header')?.getBoundingClientRect();
      const ceiling = header && header.bottom > 0 ? header.bottom : 0;
      const fitsBelow = button.bottom + GAP + height + EDGE <= floor;
      const fitsAbove = button.top - GAP - height - EDGE >= ceiling;
      const top = fitsBelow || !fitsAbove
        ? Math.max(ceiling + EDGE, Math.min(button.bottom + GAP, floor - height - EDGE))
        : button.top - GAP - height;
      const left = Math.max(EDGE, Math.min(button.right - width, window.innerWidth - width - EDGE));
      setAt(was => (was && was.top === top && was.left === left ? was : { top, left }));
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [open]);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!box.current?.contains(e.target) && !menu.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  useEffect(() => { if (!open) setByHand(false); }, [open]);
  const s = shareThis(shopName, product);
  // The share sheet on a phone or tablet only: a computer's own (the Windows share window) is clumsy,
  // and the menu below does the job better there.
  const sheet = !!navigator.share && !!window.matchMedia?.('(pointer: coarse)')?.matches;
  const share = async () => {
    if (sheet) {
      try { await navigator.share({ title: product.title, text: s.text, url: s.url }); }
      catch { /* closed the sheet, or the phone refused: nothing to do */ }
      return;
    }
    setOpen(o => !o);
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(s.url); setCopied(true); window.setTimeout(() => { setCopied(false); setOpen(false); }, 1400); }
    catch {
      // The older way of copying (a selected text box and the copy command), for plain http or inside a frame.
      const box = document.createElement('textarea');
      box.value = s.url; box.setAttribute('readonly', ''); box.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
      document.body.appendChild(box); box.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      box.remove();
      if (ok) { setCopied(true); window.setTimeout(() => { setCopied(false); setOpen(false); }, 1400); }
      else setByHand(true);
    }
  };
  const mail = `mailto:?subject=${encodeURIComponent(`${product.title} from ${shopName}`)}&body=${encodeURIComponent(`${s.text}\n${s.url}`)}`;

  return (
    <div className="sharewrap" ref={box}>
      <button type="button" className={bare ? 'pact' : 'sharethis'} onClick={share} aria-label={bare ? 'Share' : undefined} title={bare ? 'Share' : undefined}
        aria-haspopup={sheet ? undefined : 'menu'} aria-expanded={sheet ? undefined : open}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="18" cy="5" r="2.6" /><circle cx="6" cy="12" r="2.6" /><circle cx="18" cy="19" r="2.6" />
          <path d="m8.3 10.8 7.4-4.4M8.3 13.2l7.4 4.4" />
        </svg>
        {bare ? null : 'Share'}
      </button>
      {open && createPortal(
        <div className="sharemenu" role="menu" ref={menu} style={at ? { top: at.top, left: at.left } : { visibility: 'hidden', top: 0, left: 0 }}>
          <button type="button" role="menuitem" onClick={copy}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></svg>
            {copied ? 'Link copied' : 'Copy link'}
          </button>
          {byHand && <input className="sm-byhand" readOnly value={s.url} aria-label="This product's link, to copy" autoFocus onFocus={(e) => e.target.select()} />}
          <a role="menuitem" href={s.whatsapp} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)}><Wa /> WhatsApp</a>
          <a role="menuitem" href={mail} onClick={() => setOpen(false)}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3.5 6.5 8.5 6.5 8.5-6.5" /></svg>
            Email
          </a>
        </div>,
        document.body
      )}
    </div>
  );
}

/** A phone-width screen (under the laptop layout at 880px), followed as it turns or resizes. */
const PHONE = '(max-width: 879px)';
function usePhoneWidth() {
  const [phone, setPhone] = useState(() => !!window.matchMedia?.(PHONE)?.matches);
  useEffect(() => {
    const m = window.matchMedia?.(PHONE);
    if (!m) return undefined;
    const change = () => setPhone(m.matches);
    m.addEventListener?.('change', change);
    return () => m.removeEventListener?.('change', change);
  }, []);
  return phone;
}

/*
 * The thumbnail strip shows the first four and a "+9" tile for the rest (16 Dec 2026, owner: "just show first four
 * imgs down, show first four and +3 like that, how Myntra works"). Thirteen thumbnails in a row read as clutter and
 * scroll off the edge; four and a count say the same in one look. The tile is the fifth photograph, darkened, with
 * the count on it; tapping it opens the whole strip and shows photograph five. Five or fewer: all show (a "+1" would
 * only hide one photograph behind a button).
 */
const ROLL_SHOWN = 4;

function Gallery({ photos, title, product = null, actions = null }) {
  const strip = useRef(null);
  const rail = useRef(null);
  const [at, setAt] = useState(0);
  const [allRolls, setAllRolls] = useState(false);
  const folded = photos.length > ROLL_SHOWN + 1 && !allRolls;
  /*
   * The heart and Share (13 Nov, owner: "on mobile they can float on the image, top right"): on a phone they sit
   * on the photograph's top-right corner, as the big fashion apps have them, so they are on screen while the
   * shopper looks at the piece instead of below the fold. On a laptop they stay in the row under the photographs.
   */
  const phone = usePhoneWidth();
  const onPhoto = actions && phone ? <div className="pactions onphoto">{actions}</div> : null;
  const below = actions && !phone ? <div className="pactions">{actions}</div> : null;
  /*
   * Photographs that are wider than they are tall (29 Oct): the flat cloth shots. In the tall frame
   * they sat as a strip with empty space above and below, so they are turned on their side to fill
   * it, here and in the thumbnails. Known only once each has loaded; a model photo is tall already
   * and is never turned.
   */
  const [wide, setWide] = useState({});
  const measure = (url) => (e) => {
    const t = e.currentTarget;
    if (t.naturalWidth > t.naturalHeight * 1.1 && !wide[url]) setWide(w => ({ ...w, [url]: true }));
  };

  // Back to the first photograph whenever the set changes -- choosing green should show the green
  // one, not photograph four of the red.
  useEffect(() => {
    setAt(0);
    setAllRolls(false);   // a new set (another colour) starts folded again
    if (strip.current) strip.current.scrollLeft = 0;
    if (rail.current) rail.current.scrollLeft = 0;
  }, [photos.map(p => p.url).join('|')]);

  // Swipe to photograph six and the marked thumbnail is off the end of the rail, so the rail is
  // saying nothing. Nudge it back into view -- by hand, with scrollLeft, rather than with
  // scrollIntoView, which is entitled to scroll the whole PAGE to do the same job.
  useEffect(() => {
    const el = rail.current;
    const btn = el?.children?.[at];
    if (!el || !btn) return;
    const left = btn.offsetLeft;
    const right = left + btn.offsetWidth;
    if (left < el.scrollLeft) el.scrollTo({ left: Math.max(0, left - 8), behavior: 'smooth' });
    else if (right > el.scrollLeft + el.clientWidth) {
      el.scrollTo({ left: right - el.clientWidth + 8, behavior: 'smooth' });
    }
  }, [at]);

  // One photograph per step. A step is the strip's width on a phone, but half of it on a wide screen, where
  // two photographs sit side by side (1 Dec) -- so it is measured from the photographs, not assumed.
  const step = (el) => {
    const [a, b] = el.children;
    return a && b ? b.offsetLeft - a.offsetLeft : el.clientWidth;
  };
  /*
   * Previous / next, one photograph a press, going round at the ends (owner, 1 Dec: "with the keyboard arrows
   * the pictures should change ... check which pic changes"). On a wide screen two photographs show at once, so
   * the last PAIR is the end: one more -> goes back to the first.
   *
   * Quick presses: a glide takes ~300ms, and starting a second glide while one is moving made the browser drop a
   * press or stop between two photographs. So there is only ever ONE glide: a press during it just moves the
   * target, and when the glide ends it carries on to wherever the presses asked for. (A timer covers browsers
   * without the scrollend event.)
   */
  const heading = useRef({ i: 0, t: 0, gliding: false });
  const lastIndex = (el) => {
    const s = step(el);
    return s ? Math.round((el.scrollWidth - el.clientWidth) / s) : photos.length - 1;
  };
  const glide = (el) => {
    const s = step(el);
    const want = Math.min(heading.current.i * s, el.scrollWidth - el.clientWidth);
    if (Math.abs(el.scrollLeft - want) <= 2) { heading.current.gliding = false; return; }
    heading.current.gliding = true;
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ left: want, behavior: still ? 'auto' : 'smooth' });
    clearTimeout(heading.current.timer);
    heading.current.timer = setTimeout(() => arrived(el), 700);
  };
  const arrived = (el) => {
    clearTimeout(heading.current.timer);
    if (!heading.current.gliding) return;
    heading.current.gliding = false;
    if (performance.now() - heading.current.t < 2000) glide(el);   // short of the target: carry on
  };
  const show = (i) => {
    const el = strip.current;
    if (!el) return;
    heading.current.i = Math.max(0, Math.min(i, lastIndex(el)));
    heading.current.t = performance.now();
    if (!heading.current.gliding) glide(el);
  };
  const atNow = useRef(0);
  atNow.current = at;
  const go = (d) => {
    const el = strip.current;
    if (!el || photos.length < 2) return;
    const from = heading.current.gliding || performance.now() - heading.current.t < 150 ? heading.current.i : atNow.current;
    const last = lastIndex(el);
    if (d > 0 && from >= last) return show(0);
    if (d < 0 && from <= 0) return show(last);
    show(from + d);
  };
  useEffect(() => {
    const el = strip.current;
    if (!el) return undefined;
    const done = () => arrived(el);
    el.addEventListener('scrollend', done);
    return () => { el.removeEventListener('scrollend', done); clearTimeout(heading.current.timer); };
  }, [photos.length]);
  const goRef = useRef(go);
  goRef.current = go;
  // <- and -> anywhere on the page. Not while typing, not inside a control that uses the arrows itself
  // (colours, the length picker), not while a pop-up is open (it has its own arrows), never with a
  // modifier held (Alt+<- is the browser's Back).
  useEffect(() => {
    if (photos.length < 2) return undefined;
    const onKey = (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (t?.closest?.('[role="radiogroup"], [role="slider"], [role="listbox"], [role="menu"]')) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      goRef.current(e.key === 'ArrowRight' ? 1 : -1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [photos.length]);

  if (!photos.length) {
    return (
      <div className="gallery" data-empty="true">
        <div className="frame">
          <div className="swipe">
            <figure style={{ display: 'grid', placeItems: 'center', color: 'var(--faint)', fontSize: 13 }}>
              Image coming soon
            </figure>
          </div>
          {onPhoto}
        </div>
        {/* A piece with no photograph can still be saved and sent on. */}
        {below}
      </div>
    );
  }


  /*
   * Zoom on a laptop: point at the zari and it comes up close.
   *
   * A saree is bought on the weave, and at 560px wide a border's motifs are a blur. With a mouse,
   * the photograph magnifies under the pointer and follows it; leave it and it settles back.
   *
   * Mouse only. A finger on this strip means "next photograph" -- the swipe is the browser's own
   * scroll-snap -- and a phone already pinch-zooms the page natively (the viewport allows it), so
   * touch is left entirely alone. The CSS is gated the same way, by (hover: hover) and
   * (pointer: fine).
   *
   * Written straight to the figure's style rather than through state: a pointermove is sixty
   * events a second, and re-rendering the gallery for each one is how a phone-first shop gets
   * sluggish on a laptop.
   */
  const zoomFollow = (e) => {
    if (e.pointerType !== 'mouse') return;
    const fig = e.currentTarget;
    const r = fig.getBoundingClientRect();
    fig.style.setProperty('--zx', `${((e.clientX - r.left) / r.width) * 100}%`);
    fig.style.setProperty('--zy', `${((e.clientY - r.top) / r.height) * 100}%`);
    if (fig.dataset.zoom !== 'on') fig.dataset.zoom = 'on';
  };
  const zoomOut = (e) => { delete e.currentTarget.dataset.zoom; };

  return (
    <div className="gallery" data-many={photos.length > 1}>
      <div className="frame">
        <div className="swipe" ref={strip}
          onScroll={e => setAt(Math.round(e.currentTarget.scrollLeft / step(e.currentTarget)))}>
          {photos.map((img, i) => (
            <figure key={img.url} onPointerMove={zoomFollow} onPointerLeave={zoomOut} data-wide={wide[img.url] ? 'true' : undefined}>
              {/* The big photograph is the original file, never a smaller copy (owner, 29 Oct): the
                  four views and the cloth shots are where a shopper looks at the weave and the zari,
                  and a 960px copy at 72% went soft on a sharp phone -- a turned cloth photo most of all,
                  since its width becomes the frame's height. Small copies are for tiles and thumbnails. */}
              <img src={img.url}
                alt={product ? photoAlt(product, img, i) : (i === 0 ? title : '')} onLoad={measure(img.url)}
                loading={i === 0 ? 'eager' : 'lazy'} fetchPriority={i === 0 ? 'high' : 'auto'} decoding="async" />
            </figure>
          ))}
        </div>
        {photos.length > 1 && (
          <div className="pips" aria-label={`Photo ${at + 1} of ${photos.length}`}>
            {photos.map((_, i) => <i key={i} data-on={i === at} />)}
          </div>
        )}

        {/*
          Where you are in the set.

          Without it the rail reads as though it were repeating the big photograph -- the first
          thumbnail IS the picture on show, and with nothing saying so it just looks like the same
          photograph twice. "1 / 5" makes the rail obviously a position, not a copy.
        */}
        {photos.length > 1 && (
          <div className="photonum" aria-hidden="true">{at + 1} / {photos.length}</div>
        )}
        {/* With a mouse: previous / next on the photographs, shown on hover (the keys do the same). */}
        {photos.length > 1 && (
          <>
            <button type="button" className="arrow back" aria-label="Previous photo" title="Previous photo (←)" onClick={() => go(-1)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="m14.5 5-7 7 7 7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button type="button" className="arrow on" aria-label="Next photo" title="Next photo (→)" onClick={() => go(1)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="m9.5 5 7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </>
        )}
        {onPhoto}
      </div>

      {photos.length > 1 && (
        <div className="rolls" ref={rail} role="tablist" aria-label="Photographs" data-opened={allRolls ? 'true' : undefined}>
          {(folded ? photos.slice(0, ROLL_SHOWN) : photos).map((img, i) => (
            <button key={img.url} type="button" role="tab" aria-selected={i === at}
              aria-label={i === at ? `Photograph ${i + 1}, showing now` : `Photograph ${i + 1}`}
              onClick={() => show(i)} data-wide={wide[img.url] ? 'true' : undefined}
              style={allRolls && i >= ROLL_SHOWN ? { '--roll-i': i - ROLL_SHOWN } : undefined}>
              <img src={sized(img.url, THUMB)} alt="" loading="lazy" decoding="async" onLoad={measure(img.url)} onError={orWhole(img.url)} />
            </button>
          ))}
          {folded && (
            // Ringed while a photograph it stands for is the one showing (swiped or arrowed past the fourth).
            <button type="button" role="tab" className="rollmore" data-roll-more aria-selected={at >= ROLL_SHOWN}
              aria-label={`${photos.length - ROLL_SHOWN} more photographs`}
              onClick={() => { setAllRolls(true); if (at < ROLL_SHOWN) show(ROLL_SHOWN); }}>
              <img src={sized(photos[ROLL_SHOWN].url, THUMB)} alt="" loading="lazy" decoding="async" onError={orWhole(photos[ROLL_SHOWN].url)} />
              <span aria-hidden="true">+{photos.length - ROLL_SHOWN}</span>
            </button>
          )}
        </div>
      )}
      {below}
    </div>
  );
}

/** A piece that is no longer in the shop (an old link, a sold saree): what happened, and what is new instead. */
function GonePiece({ slug, shop, code }) {
  const [fresh, setFresh] = useState(null);
  // Gone: off this phone's "Recently viewed" too, so it is not offered again.
  useEffect(() => { if (code) forgetSeen(slug, [code]); }, [slug, code]);
  useEffect(() => {
    const ac = new AbortController();
    getProducts(slug, { sort: 'NEW', limit: 8 }, { signal: ac.signal })
      .then(d => setFresh(d?.products ?? []))
      .catch(e => { if (e?.name !== 'AbortError') setFresh([]); });
    return () => ac.abort();
  }, [slug]);
  return (
    <div className="gone">
      <Say title="This piece is no longer here"
        action={<Link className="go quiet" style={{ flex: '0 0 auto' }} to={`/${slug}`}>See everything in {shop?.name || 'the shop'}</Link>}>
        It has been sold or taken off the shop. Have a look at what is new instead.
      </Say>
      {fresh === null ? (
        <div className="grid">{Array.from({ length: 4 }, (_, i) => <div key={i} className="tile"><div className="shot bone" style={{ aspectRatio: '3 / 4' }} /></div>)}</div>
      ) : fresh.length ? (
        <>
          <h2 className="gone-h">New in the shop</h2>
          <div className="grid">{fresh.map((x, i) => <div key={x.productCode} className="fl-in" style={{ '--i': i }}><Tile slug={slug} p={x} /></div>)}</div>
        </>
      ) : null}
    </div>
  );
}

export default function ProductPage({ slug, shop }) {
  const [rated, setRated] = useState(null);   // the reviews' average, for the line under the title
  const { code } = useParams();
  const nav = useNavigate();
  const bag = useBag(slug);
  const [state, setState] = useState({ loading: true, error: null, product: null });
  const [nonce, setNonce] = useState(0);
  // Cloth by the metre: the length chosen, in centimetres (null until the product is known).
  const [length, setLength] = useState(null);
  const [colour, setColour] = useState(null);
  const [size, setSize] = useState(null);
  const [added, setAdded] = useState(false);
  const [trying, setTrying] = useState(false);

  /*
   * The sticky bar exists for the shopper who has scrolled past the buttons, and for nobody else.
   * Shown always, it repeated the price three centimetres below where the page already said it,
   * which on a short page reads as a mistake rather than as help.
   */
  const buttons = useRef(null);
  const [dock, setDock] = useState(false);
  const watch = useCallback((node) => {
    buttons.current = node;
    if (!node || typeof IntersectionObserver !== 'function') return;
    const eye = new IntersectionObserver(([e]) => setDock(!e.isIntersecting), { rootMargin: '-70px 0px 0px 0px' });
    eye.observe(node);
    return () => eye.disconnect();
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    setState({ loading: true, error: null, product: null });
    setColour(null); setSize(null); setAdded(false); setTrying(false); setLength(null);
    window.scrollTo({ top: 0 });
    getProduct(slug, code, { signal: ac.signal })
      .then(product => setState({ loading: false, error: null, product }))
      .catch(e => { if (e?.name !== 'AbortError') setState({ loading: false, error: e, product: null }); });
    return () => ac.abort();
  }, [slug, code, nonce]);

  const p = state.product;

  /* Told to the shop only when this browser proved its number here (markSeen sends nothing otherwise). */
  useEffect(() => { if (p?.productCode) markSeen(slug, p.productCode); }, [slug, p?.productCode]);

  /**
   * The colours this piece comes in, in the order the shop entered them; its sizes in size order.
   *
   * A colour carries the shop's own shade, taken from the first variant of that colour that has
   * one -- a shop usually records it once and leaves the other sizes blank.
   */
  const choices = useMemo(() => {
    const variants = p?.variants ?? [];
    const colours = [];
    const sizes = [];
    for (const v of variants) {
      if (v.colour && !colours.some(c => c.name === v.colour)) colours.push({ name: v.colour, hex: v.colourHex ?? null });
      else if (v.colour && v.colourHex) {
        const found = colours.find(c => c.name === v.colour);
        if (found && !found.hex) found.hex = v.colourHex;
      }
      if (v.size && !sizes.includes(v.size)) sizes.push(v.size);
    }
    sizes.sort(bySize);   // size order, not the order they were saved (units.js)
    return { variants, colours, sizes };
  }, [p]);

  /*
   * Where the page starts.
   *
   * A link may ask for one colour (29 Oct: CRM's "your green is back", a banner, a shared piece):
   * ?v=<variantCode> for that exact colour and size, or ?colour=<name> (any letter case). The page
   * opens on that colour -- and on a size of it that can be bought, if the one asked for cannot.
   * A code or name the piece does not have is ignored. Otherwise: start on something a customer can
   * actually buy, rather than on a sold-out colour that makes the shop look empty.
   */
  useEffect(() => {
    if (!p) return;
    const ask = new URLSearchParams(window.location.search);
    const byCode = ask.get('v') ? p.variants.find(v => v.variantCode === ask.get('v')) : null;
    const wantColour = byCode?.colour ?? (ask.get('colour')
      ? p.variants.find(v => (v.colour ?? '').toLowerCase() === ask.get('colour').trim().toLowerCase())?.colour
      : null);
    if (wantColour) {
      const ofColour = p.variants.filter(v => v.colour === wantColour);
      const start = (byCode?.sellable ? byCode : null) ?? ofColour.find(v => v.sellable) ?? byCode ?? ofColour[0];
      setColour(wantColour); setSize(start?.size ?? null);
      return;
    }
    const first = p.variants.find(v => v.sellable) ?? p.variants[0];
    if (first) { setColour(c => c ?? first.colour ?? null); setSize(s => s ?? first.size ?? null); }
  }, [p]);

  const matches = (v, c, s) => (c == null || v.colour === c) && (s == null || v.size === s);
  const chosen = choices.variants.find(v => matches(v, colour, size)) ?? choices.variants[0] ?? null;
  const canBuy = (c, s) => choices.variants.some(v => matches(v, c, s) && v.sellable);

  if (state.loading) {
    return (
      <div className="piece">
        <div className="gallery"><div className="swipe"><figure className="bone" /></div></div>
        <div>
          <div className="bone" style={{ height: 24, width: '72%', margin: '18px 0 12px', borderRadius: 5 }} />
          <div className="bone" style={{ height: 16, width: '40%', borderRadius: 5 }} />
        </div>
      </div>
    );
  }

  if (state.error) {
    // Gone (sold, or binned in Inventory) is not a fault: say so, and show what is new, so the link still leads somewhere.
    if (state.error.kind === 'GONE') return <GonePiece slug={slug} shop={shop} code={code} />;
    return (
      <>
        <Problem error={state.error} shopName={shop?.name} onRetry={() => setNonce(n => n + 1)} />
        <div style={{ textAlign: 'center', paddingBottom: 40 }}>
          <Link className="go quiet" style={{ display: 'inline-flex' }} to={`/${slug}`}>Continue shopping</Link>
        </div>
      </>
    );
  }

  if (!p) return <Say title="That is no longer in this shop" />;

  /*
   * The photographs OF THE COLOUR ON SCREEN. Not the other colours'.
   *
   * This used to show every photograph the piece had, merely ordering the chosen colour's first
   * -- which was the right call back when a photograph belonged to the product as a whole and
   * hiding any of them meant hiding the only ones there were. Now that each colour has its own,
   * it reads as a mistake: a shopper looking at the green saree scrolled the rail and found
   * yellow ones underneath, as if the shop had muddled its stock.
   *
   * Photographs with no colour at all are kept alongside. Older products still have some, and
   * they are genuinely of the piece rather than of one colour -- the fabric, the border, the weave.
   */
  const all = p.images ?? [];
  const forColour = colour
    ? choices.variants.filter(v => v.colour === colour).map(v => v.variantCode)
    : [];
  const mine = all.filter(img => !img.variantCode || forColour.includes(img.variantCode));

  /*
   * The safety net, and the reason this is a filter with a fallback rather than a plain filter:
   * a colour nobody has photographed yet would otherwise leave the page with no picture on it.
   * Showing another colour is not ideal; showing a shopper an empty grey box is worse.
   */
  const shown = mine.length > 0 ? mine : all;

  const rank = (img) => {
    if (chosen && img.variantCode === chosen.variantCode) return 0;   // this exact size and colour
    if (img.variantCode && forColour.includes(img.variantCode)) return 1; // this colour
    if (!img.variantCode) return 2;                                    // the piece as a whole
    return 3;                                                          // another colour, only ever
  };                                                                   // reached by the fallback
  /*
   * Each photograph once (13 Nov). One colour in four sizes is four variants, and the same three views are
   * linked to every one of them -- so the rail showed each picture four times ("saree": 9 photos, 3 different).
   * Kept: the first of each, after the ranking, so the best match for the chosen size and colour stays first.
   * The same picture is the same address, whatever is after the `?`.
   */
  const seenPhoto = new Set();
  const photos = [...shown]
    .map((img, i) => ({ img, i, r: rank(img) }))
    // Stable inside each group, so the shop's own ordering is kept.
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map(x => x.img)
    .filter(img => {
      const k = String(img.url ?? '').split('?')[0];
      if (!k || seenPhoto.has(k)) return false;
      seenPhoto.add(k);
      return true;
    });

  const currency = chosen?.currency ?? 'INR';
  const ask = askOnWhatsApp(shop?.whatsapp, shop?.name, p);
  const soldOut = !choices.variants.some(v => v.sellable);
  const was = chosen && Number(chosen.compareAtPrice) > Number(chosen.price) ? chosen.compareAtPrice : null;
  const off = was ? saving(chosen.price, was) : null;

  const buying = shop?.buying?.open === true;
  const metre = isMetre(p.soldBy) && !!shop?.lengths;
  const cut = metre ? cutOf(p, shop.lengths) : 1;
  const cm = metre ? (length ?? toCut((shop.lengths.quickLengths ?? [])[0] ?? cut, cut)) : 1;
  const inBag = chosen ? bag.find(l => l.variantCode === chosen.variantCode)?.quantity ?? 0 : 0;
  const canAdd = buying && chosen && chosen.sellable;
  // Everything the shop has of this piece is already in the bag (26 Nov 2026): adding stops here, said plainly,
  // rather than letting a second one in and refusing at the checkout.
  const left = typeof chosen?.maxQty === 'number' ? chosen.maxQty : null;
  const full = canAdd && left !== null && inBag + (metre ? cm : 1) > left;

  const add = (thenGo, button) => {
    if (!canAdd) return;
    if (full) { if (thenGo) nav(`/${slug}/bag`); return; }
    // The photo flies into the bag first (fly.js), so the bag knows to wait for it before it counts up.
    if (!thenGo) {
      const photo = [...document.querySelectorAll('.frame img')].find(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.bottom > 0 && r.top < window.innerHeight; });
      flyToBag(photo, button);
    }
    addToBag(slug, chosen.variantCode, metre ? cm : 1, {
      title: p.title, size: chosen.size, colour: chosen.colour, colourHex: chosen.colourHex,
      ...(left !== null ? { max: left } : {}),
      ...(metre ? { soldBy: 'METRE', minCut: cut } : {})
    });
    if (thenGo) nav(`/${slug}/bag`);
    else { setAdded(true); window.setTimeout(() => setAdded(false), 2200); }
  };

  return (
    <>
      <p className="crumbs">
        {/* A house, not the word (13 Nov, owner): reads at a glance and leaves the category the words. */}
        <Link to={`/${slug}`} className="crumbhome" aria-label="Home" title="Home">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.5 10.6 12 3.8l8.5 6.8" /><path d="M5.8 9v10.2a.8.8 0 0 0 .8.8h3.6v-5.6h3.6V20h3.6a.8.8 0 0 0 .8-.8V9" />
          </svg>
        </Link>
        {p.category ? <> <span>›</span> <Link to={`/${slug}?category=${encodeURIComponent(p.category)}`}>
          {p.category.charAt(0) + p.category.slice(1).toLowerCase()}</Link></> : null}
      </p>

      <div className="piece">
        {/* The heart and Share, a row of equal buttons under the photographs (30 Oct, owner: "like
            Myntra"). Where a shopper's thumb already is after looking at the pictures. */}
        <Gallery photos={photos} title={p.title} product={p} actions={<>
          {wishlistOn(shop) ? <Heart slug={slug} productCode={p.productCode} variantCode={chosen?.variantCode} inRow /> : null}
          <ShareButton shopName={shop?.name ?? 'this shop'} product={p} bare />
        </>} />

        <div>
          <div className="titlerow">
            <h1>{p.title}</h1>
            {rated?.count ? (
              <a className="rv-titlelink" href="#reviews" onClick={(e) => { e.preventDefault(); document.getElementById('reviews')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}>
                <Stars value={rated.average} size={14} /><b>{Number(rated.average).toFixed(1)}</b><span>{rated.count === 1 ? '1 review' : `${rated.count} reviews`}</span>
              </a>
            ) : null}
          </div>
          <p className="of">{[p.fabric, p.dressType, p.brand].filter(Boolean).join(' · ') || p.productCode}</p>

          {chosen && (
            <>
              <div className="pricebox">
                <span className="now">{metre ? <>{money(perMetre(chosen.price), currency)}<small className="per"> per metre</small></> : money(chosen.price, currency)}</span>
                {was ? <span className="was">{money(metre ? perMetre(was) : was, currency)}</span> : null}
                {off ? <span className="cut">{off}% OFF</span> : null}
              </div>
              {/*
                The shop's offer on THIS size, which is a different thing from the strike-through
                above: that is the list price against the selling price. This comes off in the bag,
                and until now the only way to find out was to put the piece in the bag and look --
                so a shopper comparing two shops never knew this one was cheaper.

                Read from the chosen piece rather than the product, because an offer can cover one
                size and not another, and this is the moment they are choosing.
              */}
              {metre ? (
                <div className="lengthbox">
                  {p.widthCm ? <p className="lp-width">{p.widthCm} cm wide ({Math.round(p.widthCm / 2.54)} inches)</p> : null}
                  <LengthPicker cut={cut} value={cm} onChange={setLength} quick={shop.lengths.quickLengths ?? []} />
                  <p className="lp-total"><span>{lengthText(cm)} × {money(perMetre(chosen.price), currency)}</span><strong>{money(Math.round(cm * Number(chosen.price) * 100) / 100, currency)}</strong></p>
                  {!p.cutReturnable ? <p className="lp-note">Cut cloth is not taken back.</p> : null}
                </div>
              ) : null}
              <p className="tax">Inclusive of all taxes</p>
              {/* The offer as Myntra shows one (3 Nov): what it comes to, by name, and that nothing has to
                  be typed for it. "Best price" is this size's price less what the offer takes off one. */}
              {chosen.offer ? (
                <div className="offerbox" data-testid="offerbox">
                  <div className="offerhead">
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                      <path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" /><circle cx="7.5" cy="7.5" r="1.5" />
                    </svg>
                    Offers
                  </div>
                  <p className="best">Best price <b>{metre ? <>{money(perMetre(Math.max(0, chosen.price - (chosen.offer.saves ?? 0))), currency)} per metre</> : money(Math.max(0, chosen.price - (chosen.offer.saves ?? 0)), currency)}</b></p>
                  <p className="offerline">{chosen.offer.name ? <b>{chosen.offer.name}: </b> : null}{offerWords(chosen.offer, currency)}. Applied automatically, no code needed.</p>
                </div>
              ) : null}
            </>
          )}

          {soldOut ? (
            <p className="tax" style={{ color: 'var(--muted)', marginTop: -12 }}>
              Out of stock. Ask the store about a restock.
            </p>
          ) : null}

          {choices.colours.length > 1 && (
            <div className="pick">
              <p>Colour{colour ? <>: <b>{colour}</b></> : ''}</p>
              <div className="opts">
                {choices.colours.map(c => {
                  // Why it cannot be pressed, not just that it cannot. Greyed at 0.4 opacity says
                  // "no" to somebody looking at it and nothing at all to somebody listening to it,
                  // and even by eye a dimmed swatch reads as easily "not chosen" as "sold out".
                  const gone = !soldOut && !canBuy(c.name, size) && !canBuy(c.name, null);
                  return (
                  <button key={c.name} type="button" className="opt" aria-pressed={colour === c.name}
                    /*
                     * Shown as gone, NOT switched off.
                     *
                     * Disabling it meant a shopper who came for the rust saree could not select
                     * it, could not see its photographs, and could not tell the shop they wanted
                     * it -- the one moment a shop learns about demand it has no other way to
                     * see. Buying is still refused; looking and asking are not.
                     */
                    data-gone={gone ? 'true' : undefined}
                    title={gone ? `${c.name} — sold out` : undefined}
                    aria-label={gone ? `${c.name}, sold out` : undefined}
                    onClick={() => {
                      setColour(c.name);
                      // Moving to a colour that does not come in the chosen size would leave the
                      // page showing a combination nobody can buy: take the size that does exist.
                      if (size != null && !canBuy(c.name, size)) {
                        const fits = choices.variants.find(v => v.colour === c.name && v.sellable)
                          ?? choices.variants.find(v => v.colour === c.name);
                        setSize(fits?.size ?? null);
                      }
                    }}>
                    {/* The shop's own shade, or nothing at all rather than a guess. */}
                    {c.hex ? <span className="swatch" style={{ background: c.hex }} /> : null}
                    {c.name}
                  </button>
                  );
                })}
              </div>
            </div>
          )}

          {choices.sizes.length > 1 && (
            <div className="pick">
              <p>Size{size ? <>: <b>{size}</b></> : ''}</p>
              <div className="opts">
                {choices.sizes.map(s => {
                  const gone = !soldOut && !canBuy(colour, s);
                  return (
                    <button key={s} type="button" className="opt" aria-pressed={size === s}
                      data-gone={gone ? 'true' : undefined}
                      title={gone ? `${s} — sold out${colour ? ` in ${colour}` : ''}` : undefined}
                      aria-label={gone ? `${s}, sold out${colour ? ` in ${colour}` : ''}` : undefined}
                      onClick={() => setSize(s)}>{s}</button>
                  );
                })}
              </div>
            </div>
          )}

          {/*
            "Only 3 left", when the shop has asked to say it.
            
            Placed under the size and above the buttons, which is where the decision is made. The
            number arrives already capped by the server -- a shop with two hundred sarees sends
            nothing at all -- so this only ever prints a handful, and null means "say nothing"
            rather than "none": sold out is its own state above.
          */}
          {full ? (
            <p className="few">
              {left === 1 ? 'Only 1 left, and it is in your bag.' : `All ${metre ? lengthText(left) : left} left are in your bag.`}
            </p>
          ) : chosen?.fewLeft ? (
            <p className="few">
              {metre ? `Only ${lengthText(chosen.fewLeft)} left` : chosen.fewLeft === 1 ? 'Last one left' : `Only ${chosen.fewLeft} left`}
            </p>
          ) : null}

          {/* The buttons where a shop puts them: under the size, not floating over the page. */}
          {/* On a phone the bar at the bottom carries Add to bag and Buy now (always there, one set of
              buttons); these show on a wide screen. Sold out and WhatsApp stay here everywhere. */}
          <div ref={watch} className={`buyrow${canAdd ? ' sells' : ' one'}`}>
            {canAdd ? (
              <>
                <button type="button" className={`go quiet${added ? ' done' : ''}`} onClick={(e) => add(false, e.currentTarget)} disabled={full && !added}>
                  {added ? <><Ticked /> Added</> : full ? `In bag · ${metre ? lengthText(inBag) : inBag}` : inBag > 0 ? `In bag · ${metre ? lengthText(inBag) : inBag}` : 'Add to bag'}
                </button>
                <button type="button" className="go" onClick={() => add(true)}>{full ? 'Go to bag' : 'Buy now'}</button>
              </>
            ) : buying && chosen && !chosen.sellable ? (
              <>
                <button type="button" className="go" disabled>Sold out</button>
                {ask ? <a className="go quiet" href={ask} target="_blank" rel="noopener noreferrer">Ask the shop</a> : null}
                {/* WhatsApp works and people use it, but it leaves the shop nothing to count.
                    This records who is waiting, for the one moment a shop can learn about
                    demand it otherwise never sees. */}
                <TellTheShop slug={slug} product={p} variantCode={chosen?.variantCode}
                  piece={[p.title, chosen?.colour, chosen?.size].filter(Boolean).join(' · ')} />
              </>
            ) : ask ? (
              <a className="go" href={ask} target="_blank" rel="noopener noreferrer">
                <Wa /> {soldOut ? 'Ask if it is coming back' : 'Ask on WhatsApp'}
              </a>
            ) : (
              <p style={{ color: 'var(--muted)', fontSize: 13, margin: 0 }}>
                Chat is not available for this store yet.
              </p>
            )}
          </div>

          {/*
            Under the buttons, not floating above the sizes.
            
            On its own it was an outlined pill with nothing to relate to, and its FREE badge
            outweighed its own label. Here it is what it actually is: the thing to do BEFORE
            deciding, grouped with the deciding, and plainly not a third Buy now.
          */}
          {/* Not for cloth by the metre (17 Nov): a length of unstitched cloth is not a garment to try on, and each
              try-on is a paid generation. */}
          {shop?.tryOn && photos.length > 0 && !metre ? (
            <button type="button" className="tryonbtn" onClick={() => setTrying(true)}>
              <span className="mark">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                  <path d="M9 4 5 6v5h2.5v7h9v-7H19V6l-4-2" strokeLinejoin="round" />
                  <path d="M9 4a3 3 0 0 0 6 0" strokeLinecap="round" />
                </svg>
              </span>
              <span className="words">
                Virtual Try-On
                <small>See how it looks on you</small>
              </span>
              <em>Free</em>
              <svg className="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="m9.5 5 7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          ) : null}

          {/* What the shop promises about getting it there -- its own terms, read from its own
              settings, so a shop that changes them changes this. */}
          {/* Delivery options, as Myntra shows them (3 Nov): how it can be paid for and that it comes to the
              door -- no fee here. The charge and "add more for free delivery" are the bag's and the
              checkout's to say, where the total is known. */}
          {/* Only when the shop takes orders here: an empty box under "Ask on WhatsApp" said nothing. */}
          {buying ? (
          <div className="promise">
            {buying ? (
              <>
                <h3 className="promisehead">Delivery options</h3>
                <div>
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                    <path d="M3 7h11v9H3zM14 10h4l3 3v3h-7z" strokeLinejoin="round" />
                    <circle cx="7" cy="18" r="1.6" /><circle cx="17.5" cy="18" r="1.6" />
                  </svg>
                  <div style={{ display: 'block' }}><b>Delivered to your door</b><span>Delivery charges, if any, are shown at checkout.</span></div>
                </div>
                {shop.buying.payWays?.includes('UPI') ? (
                  <div>
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h3v3h-3zM18 18h3v3h-3zM14 20h2M20 14v2" /></svg>
                    <div style={{ display: 'block' }}><b>Pay by UPI available</b><span>GPay, PhonePe, Paytm or any UPI app, at checkout.</span></div>
                  </div>
                ) : null}
                {shop.buying.payWays?.includes('ON_DELIVERY') ? (
                  <div>
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true"><rect x="2.5" y="6" width="19" height="12" rx="2" /><circle cx="12" cy="12" r="2.6" /></svg>
                    <div style={{ display: 'block' }}><b>Cash on Delivery (COD) available</b><span>Pay by cash or UPI on delivery.</span></div>
                  </div>
                ) : null}
                {shop.buying.payWays?.includes('ONLINE') ? (
                  <div>
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="10.5" width="16" height="10" rx="2" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></svg>
                    <div style={{ display: 'block' }}><b>Secure online payment</b><span>UPI, card or net banking.</span></div>
                  </div>
                ) : null}
              </>
            ) : null}
            {/* "Sold by ... / Returns as set out at the bottom of this page" stood here; taken out (owner,
                29 Oct). The seller's name, address and return policy are in the footer of every page. */}
          </div>
          ) : null}

          {/* Sending ONE piece to somebody, which is how a great deal of this sells: a customer
              forwards a saree to their mother rather than the whole shop. The product page is
              already rendered with its own title and photograph attached, so what lands in the
              chat is a picture and a name, not a bare address.

              navigator.share where the phone has it -- that is the sheet people already know,
              and it offers WhatsApp among everything else. The plain WhatsApp link is the
              fallback for desktop, where the share sheet does not exist. */}
          {/* Asked here rather than at the checkout, where the same refusal already waits after
              a name, a number and a full address have been typed in. Renders nothing at all for
              a shop that delivers everywhere. */}
          <DeliveryCheck slug={slug} deliversEverywhere={shop?.buying?.deliversEverywhere !== false} />

          {/* What it is, as rows. A shopper scanning for "is this real silk" should find it. */}
          <div className="spec">
            <h3>Details</h3>
            <dl>
              {p.fabric ? <><dt>Fabric</dt><dd>{p.fabric}</dd></> : null}
              {p.dressType ? <><dt>Type</dt><dd>{p.dressType}</dd></> : null}
              {/* How it was made -- woven, block printed, embroidered. The shop is asked for it
                  while adding the product and it was shown on their own preview, but it never
                  reached the page: the one person actually choosing between two sarees could not
                  see it. For a saree it says more about the price than the brand does. */}
              {p.craft ? <><dt>Craft</dt><dd>{p.craft}</dd></> : null}
              {/* More about it (16 Dec 2026): saree type, border, pallu, zari, lengths, Silk Mark... only what is set. */}
              {(p.moreDetails ?? []).map(d => <React.Fragment key={d.label}><dt>{d.label}</dt><dd>{d.value}</dd></React.Fragment>)}
              {p.brand ? <><dt>Brand</dt><dd>{p.brand}</dd></> : null}
              {chosen?.colour ? <><dt>Colour</dt><dd>{chosen.colour}</dd></> : null}
              {/* Cloth: its width is what matters ("Free Size" says nothing about a length of fabric). */}
              {metre
                ? (p.widthCm ? <><dt>Width</dt><dd>{p.widthCm} cm ({Math.round(p.widthCm / 2.54)} inches)</dd></> : null)
                : chosen?.size ? <><dt>Size</dt><dd>{chosen.size}</dd></> : null}
              {metre ? <><dt>Sold by</dt><dd>The metre</dd></> : null}
              <dt>Product code</dt><dd>{p.productCode}</dd>
            </dl>
            {p.description ? <p>{p.description}</p> : null}
          </div>

          {/*
            The bar under the thumb. What it offers depends on the shop: one that takes orders gets
            a real Add to bag and Buy now; one that does not gets the WhatsApp chat that Phase 1
            sold with, because for that shop the chat IS the order.
          */}
          {/* Put on the page itself, not inside .piece: .piece plays an entrance animation, which
              shut the bar inside its layer, and the "More sarees" tiles below were drawn on top of it. */}
          {createPortal(<div className="dock" data-show={dock}>
            <div className="in">
              {/*
                THE PRICE IS NOT REPEATED HERE.

                The bar used to carry its own price block, so on a short page a shopper saw
                ₹3,500 in the page and ₹3,500 again three centimetres below it, which reads as a
                mistake rather than as help. It also took a third of a 393px bar, which is what
                squeezed the buttons until their labels wrapped and the bar changed height.

                The amount now rides on the button that needs it -- somebody who has scrolled past
                the price and is about to press Buy now is exactly who wants reminding, and it is
                the only place it can be said without saying it twice.
              */}
              {canAdd ? (
                <>
                  <button type="button" className={`go quiet${added ? ' done' : ''}`} onClick={(e) => add(false, e.currentTarget)} disabled={full && !added}>
                    {added ? <><Ticked /> Added</> : inBag > 0 ? `In bag · ${metre ? lengthText(inBag) : inBag}` : 'Add to bag'}
                  </button>
                  <button type="button" className="go" onClick={() => add(true)}>
                    {/* What they will pay: the Best price above, offer taken off (17 Dec 2026, the whole-app walk -- the
                        bar said "Buy now · ₹12,500" over "Best price ₹11,250", and the bag charged 11,250). */}
                    {full ? 'Go to bag' : 'Buy now'}{!full && chosen ? (() => {
                      const each = Math.max(0, Number(chosen.price) - Number(chosen.offer?.saves ?? 0));
                      return <span className="amt"> · {money(metre ? Math.round(cm * each * 100) / 100 : each, currency)}</span>;
                    })() : null}
                  </button>
                </>
              ) : buying && chosen && !chosen.sellable ? (
                <>
                  <button type="button" className="go" disabled>Sold out</button>
                  {ask ? <a className="go quiet" href={ask} target="_blank" rel="noopener noreferrer">Ask the shop</a> : null}
                </>
              ) : ask ? (
                <a className="go" href={ask} target="_blank" rel="noopener noreferrer">
                  <Wa /> {soldOut ? 'Ask if it is coming back' : 'Ask on WhatsApp'}
                </a>
              ) : (
                <p style={{ color: 'var(--muted)', fontSize: 13, margin: 0 }}>
                  Chat is not available for this store yet.
                </p>
              )}
            </div>
          </div>, document.body)}
        </div>
      </div>

      {/* The page carries on being a shop rather than stopping at the description: an offer, more
          like this, other fabrics and budgets, what they looked at before, then the rest of it. */}
      {/* Ratings and reviews, right after the piece itself: the next thing a shopper wants to know. */}
      {shop?.reviews !== false ? <Reviews slug={slug} shop={shop} product={p} variantCode={chosen?.variantCode} onSummary={setRated} /> : null}

      {/* Banners the shop placed on every product page (the same on all of them). */}
      <Banners slug={slug} banners={placed(shop?.banners, 'PRODUCT')} inline label="Offers" />

      <MoreToExplore slug={slug} product={p} shop={shop} />

      {trying ? (
        <Suspense fallback={null}>
          <TryOn slug={slug} product={p} chosen={chosen} asksForNumber={!!shop?.canVerifyPhone} onClose={() => setTrying(false)} />
        </Suspense>
      ) : null}
    </>
  );
}

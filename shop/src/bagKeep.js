import { useEffect, useState } from 'react';
import { heldProof, savedBag, saveBag } from './api';
import { getBag, mergeIntoBag } from './bag';
import { signedIn, onAccountChange } from './account';

/**
 * A signed-in shopper's bag, kept by the shop too (4 Dec 2026).
 *
 * The bag still lives in this browser (bag.js); this only keeps the shop's copy in step. Signing in brings back what
 * was kept on another phone (added, never replacing), and each change after that is sent a moment later. Nothing
 * happens for somebody not signed in, or in a shop without accounts: their bag stays theirs alone.
 *
 * The tick "Message me on WhatsApp about my bag" is kept with it. It is the shopper's own yes, for bag reminders only,
 * and the shop's CRM (not this page) decides whether one is ever sent.
 */
const REMIND = (slug) => `scaleezy.bagremind.${slug}`;
const EVENT = 'scaleezy:bagremind';
const readRemind = (slug) => { try { return window.localStorage.getItem(REMIND(slug)) === '1'; } catch { return false; } };
const writeRemind = (slug, on) => {
  try { on ? window.localStorage.setItem(REMIND(slug), '1') : window.localStorage.removeItem(REMIND(slug)); } catch { /* a private window */ }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { slug } }));
};
const linesNow = (slug) => getBag(slug).map(l => ({ variantCode: l.variantCode, quantity: l.quantity }));

/** Who has been brought back already on this page load: once per shop and number, never a loop. */
const fetched = new Set();

/** Keeps the shop's copy of the bag in step while somebody is signed in. Mounted once, by the shop's frame. */
export function useBagKeeping(slug, shop) {
  const [who, setWho] = useState(() => signedIn(slug)?.phone ?? null);
  useEffect(() => onAccountChange(() => setWho(signedIn(slug)?.phone ?? null)), [slug]);
  const on = !!who && shop?.accounts !== false;

  // Signing in (or opening the shop signed in): bring back what was kept, then keep this phone's bag.
  useEffect(() => {
    if (!on) return undefined;
    const key = `${slug}:${who}`;
    if (fetched.has(key)) return undefined;
    const ac = new AbortController();
    savedBag(slug, heldProof(slug), { signal: ac.signal })
      .then(kept => {
        fetched.add(key);
        if (typeof kept?.remind === 'boolean') writeRemind(slug, kept.remind);
        const grew = mergeIntoBag(slug, kept?.lines);
        // This phone had pieces the shop did not: keep them too (the 'bag' event sends them when it grew).
        if (!grew && getBag(slug).length) void saveBag(slug, heldProof(slug), linesNow(slug)).catch(() => {});
      })
      .catch(() => { /* offline, or signed out meanwhile: the bag here is still the bag */ });
    return () => ac.abort();
  }, [slug, who, on]);

  // Each change, a moment later: "+" pressed five times is one save, not five.
  useEffect(() => {
    if (!on) return undefined;
    let t = 0;
    const changed = (e) => {
      if (e?.detail?.slug && e.detail.slug !== slug) return;
      if (!fetched.has(`${slug}:${who}`)) return; // not before what was kept has been brought back
      window.clearTimeout(t);
      t = window.setTimeout(() => { void saveBag(slug, heldProof(slug), linesNow(slug)).catch(() => {}); }, 1500);
    };
    window.addEventListener('bag', changed);
    return () => { window.clearTimeout(t); window.removeEventListener('bag', changed); };
  }, [slug, who, on]);
}

/** The tick, as the bag page shows it: [on, set, saving, problem]. Only for a signed-in shopper. */
export function useBagRemind(slug) {
  const [on, setOn] = useState(() => readRemind(slug));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState(null);
  useEffect(() => {
    const again = (e) => { if (!e?.detail?.slug || e.detail.slug === slug) setOn(readRemind(slug)); };
    window.addEventListener(EVENT, again);
    return () => window.removeEventListener(EVENT, again);
  }, [slug]);
  const set = async (want) => {
    setSaving(true); setProblem(null);
    try {
      const kept = await saveBag(slug, heldProof(slug), linesNow(slug), want);
      writeRemind(slug, !!kept?.remind);
    } catch (e) {
      setProblem(e?.message || 'That did not save. Try again.');
    } finally { setSaving(false); }
  };
  return [on, set, saving, problem];
}

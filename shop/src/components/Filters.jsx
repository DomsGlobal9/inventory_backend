import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { money } from '../api';

/*
 * The shop's filters (1 Dec 2026, owner: "on the side like Myntra, much better UI, creative animations, do the
 * best filters, check every filter and sort").
 *
 * One set of groups, two ways to hold them:
 *   - a computer (>= 1024px): a panel down the left of the products, always there, sticking as the page scrolls;
 *   - a phone or tablet: a "Filter" button that lifts a sheet from the bottom -- groups down its left, the
 *     choices on the right, and "Show 24 pieces" to go back to them (the products change behind it as you pick).
 *
 * Several choices in a group (Silk OR Cotton); every group must hold. Beside each choice: how many pieces you
 * would see if you picked it, given everything else you have picked (the server's live counts). A choice that
 * would show nothing is greyed and cannot be picked -- no dead ends -- unless it is already picked.
 */

export const GROUPS = [
  { key: 'dressType', label: 'Kind', facet: 'dressTypes' },
  { key: 'price', label: 'Price' },
  { key: 'colour', label: 'Colour', facet: 'colours' },
  { key: 'fabric', label: 'Fabric', facet: 'fabrics' },
  { key: 'weave', label: 'Saree type', facet: 'weaves' },
  { key: 'occasion', label: 'Occasion', facet: 'occasions' },
  { key: 'craft', label: 'Made', facet: 'crafts' },
  { key: 'pattern', label: 'Pattern', facet: 'patterns' }
];
const SHORT = 6;   // a long group shows this many, then "Show all 14"

/** The groups worth showing for this shop: two or more choices, or one already picked. */
export function groupsFor(facets, chosen) {
  return GROUPS.filter(g => {
    if (g.key === 'price') return facets?.price && facets.price.max > facets.price.min;
    const opts = (facets?.[g.facet] ?? []).filter(o => String(o.value ?? '').trim());
    return opts.length > 1 || (chosen[g.key]?.length ?? 0) > 0;
  });
}

const low = s => String(s ?? '').trim().toLowerCase();

/* Clothing colour words the browser does not know (seen on the demo shop: Mustard, Off white). */
const CLOTH_COLOURS = {
  mustard: '#d4a017', offwhite: '#f4efe4', cream: '#f3e9d2', beige: '#e6d5b8', peach: '#f6b896', rust: '#b7410e',
  wine: '#722f37', ranipink: '#e0218a', bottlegreen: '#006a4e', mehendi: '#7c8a2e', mehndi: '#7c8a2e', mint: '#9fd8c1',
  navy: '#1f2a52', navyblue: '#1f2a52', skyblue: '#87ceeb', peacock: '#00787a', peacockblue: '#00787a', copper: '#b87333',
  onion: '#c98aa0', onionpink: '#c98aa0', lavender: '#b9a7d9', mauve: '#b784a7', teal: '#2a8c8c', golden: '#c9a23a',
  multicolour: '', multicolor: '', multi: ''
};
/** A colour word to a swatch when the shop saved no colour code: our cloth words, then the browser's own names. */
function swatchOf(o) {
  if (o.hex) return o.hex;
  const name = low(o.value).replace(/\s+/g, '');
  if (CLOTH_COLOURS[name] !== undefined) return CLOTH_COLOURS[name] || null;
  if (typeof CSS !== 'undefined' && CSS.supports?.('color', name)) return name;
  return null;
}

function Tick() {
  return (
    <svg className="fl-tick" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-7" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A number that rolls to its new value instead of jumping. */
function Count({ n }) {
  const [shown, setShown] = useState(n);
  const [dir, setDir] = useState(0);
  useEffect(() => {
    if (n === shown) return undefined;
    setDir(n > shown ? 1 : -1);
    const t = setTimeout(() => { setShown(n); setDir(0); }, 140);
    return () => clearTimeout(t);
  }, [n, shown]);
  return <span className="fl-count" data-dir={dir}>{shown}</span>;
}

function Options({ g, facets, counts, chosen, onToggle, all, setAll }) {
  const picked = new Set((chosen[g.key] ?? []).map(low));
  const raw = (facets?.[g.facet] ?? []).filter(o => String(o.value ?? '').trim());
  // Picked ones first, then the rest in the shop's own order (most first).
  const opts = [...raw.filter(o => picked.has(low(o.value))), ...raw.filter(o => !picked.has(low(o.value)))];
  const live = counts?.[g.key];
  const countOf = o => (live ? live[low(o.value)] ?? 0 : o.count);
  const long = opts.length > SHORT + 2;
  const list = long && !all ? opts.slice(0, SHORT) : opts;

  if (g.key === 'colour') {
    return (
      <>
        <div className="fl-swatches">
          {list.map(o => {
            const on = picked.has(low(o.value));
            const n = countOf(o);
            const dead = !on && n === 0;
            const sw = swatchOf(o);
            return (
              <button key={o.value} type="button" className="fl-sw" aria-pressed={on} disabled={dead}
                onClick={() => onToggle(g.key, o.value)} title={`${o.value} (${n})`}>
                <span className="fl-dot" style={sw ? { background: sw } : undefined} data-none={sw ? undefined : 'true'}>
                  <Tick />
                </span>
                <span className="fl-swname">{o.value}</span>
              </button>
            );
          })}
        </div>
        {long ? <button type="button" className="fl-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${opts.length}`}</button> : null}
      </>
    );
  }
  return (
    <>
      <ul className="fl-list" role="list">
        {list.map(o => {
          const on = picked.has(low(o.value));
          const n = countOf(o);
          const dead = !on && n === 0;
          return (
            <li key={o.value}>
              <button type="button" className="fl-opt" role="checkbox" aria-checked={on} disabled={dead}
                onClick={() => onToggle(g.key, o.value)}>
                <span className="fl-box"><Tick /></span>
                <span className="fl-name">{o.value}</span>
                <span className="fl-n"><Count n={n} /></span>
              </button>
            </li>
          );
        })}
      </ul>
      {long ? <button type="button" className="fl-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${opts.length}`}</button> : null}
    </>
  );
}

/*
 * Price: two handles on one track. Moving a handle shows the figure at once; the products change when the
 * handle is let go (or after a short pause on a keyboard), not on every pixel.
 */
function Price({ facets, minPrice, maxPrice, onPrice }) {
  const lo0 = facets.price.min, hi0 = facets.price.max;
  const step = hi0 - lo0 > 20000 ? 500 : hi0 - lo0 > 4000 ? 100 : 50;
  const [lo, setLo] = useState(minPrice ? Number(minPrice) : lo0);
  const [hi, setHi] = useState(maxPrice ? Number(maxPrice) : hi0);
  useEffect(() => { setLo(minPrice ? Number(minPrice) : lo0); }, [minPrice, lo0]);
  useEffect(() => { setHi(maxPrice ? Number(maxPrice) : hi0); }, [maxPrice, hi0]);
  const timer = useRef(null);
  const commit = (a, b) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => onPrice(a <= lo0 ? '' : String(a), b >= hi0 ? '' : String(b)), 250);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const pct = v => ((v - lo0) / (hi0 - lo0)) * 100;
  return (
    <div className="fl-price">
      <div className="fl-figs">
        <span>{money(lo)}</span><span className="fl-dash" aria-hidden="true" /><span>{hi >= hi0 ? `${money(hi)}+` : money(hi)}</span>
      </div>
      <div className="fl-track" style={{ '--a': `${pct(lo)}%`, '--b': `${pct(hi)}%` }}>
        <input type="range" min={lo0} max={hi0} step={step} value={lo} aria-label="Lowest price"
          onChange={e => { const v = Math.min(Number(e.target.value), hi - step); setLo(v); commit(v, hi); }} />
        <input type="range" min={lo0} max={hi0} step={step} value={hi} aria-label="Highest price"
          onChange={e => { const v = Math.max(Number(e.target.value), lo + step); setHi(v); commit(lo, v); }} />
      </div>
    </div>
  );
}

/** One group, folding open and shut (the computer's panel). */
function Fold({ g, open, onFlip, chosenCount, children }) {
  const id = useId();
  return (
    <section className="fl-group" data-open={open}>
      <button type="button" className="fl-head" aria-expanded={open} aria-controls={id} onClick={onFlip}>
        <span>{g.label}</span>
        {chosenCount ? <span className="fl-badge">{chosenCount}</span> : null}
        <svg className="fl-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 9 6 6 6-6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      <div className="fl-body" id={id}><div className="fl-inner">{children}</div></div>
    </section>
  );
}

const countChosen = (chosen, minPrice, maxPrice) =>
  Object.values(chosen).reduce((a, l) => a + (l?.length ?? 0), 0) + (minPrice || maxPrice ? 1 : 0);

/** The computer's panel. */
export function FilterPanel(props) {
  const { facets, chosen, minPrice, maxPrice, onClear } = props;
  const groups = groupsFor(facets, chosen);
  const [open, setOpen] = useState(() => new Set(groups.slice(0, 4).map(g => g.key)));
  const [all, setAll] = useState({});
  const n = countChosen(chosen, minPrice, maxPrice);
  if (!groups.length) return null;
  return (
    <aside className="fl-panel" aria-label="Filters">
      <div className="fl-top">
        <h2>Filters</h2>
        {n ? <button type="button" className="fl-clear" onClick={onClear}>Clear all</button> : null}
      </div>
      {groups.map(g => {
        const isOpen = open.has(g.key) || (g.key === 'price' ? !!(minPrice || maxPrice) : (chosen[g.key]?.length ?? 0) > 0);
        return (
          <Fold key={g.key} g={g} open={isOpen}
            chosenCount={g.key === 'price' ? (minPrice || maxPrice ? 1 : 0) : chosen[g.key]?.length}
            onFlip={() => setOpen(s => { const x = new Set(s); if (isOpen) x.delete(g.key); else x.add(g.key); return x; })}>
            {g.key === 'price'
              ? <Price facets={facets} minPrice={minPrice} maxPrice={maxPrice} onPrice={props.onPrice} />
              : <Options g={g} {...props} all={!!all[g.key]} setAll={v => setAll(a => ({ ...a, [g.key]: v }))} />}
          </Fold>
        );
      })}
    </aside>
  );
}

/** The phone's sheet, and its button. */
export function FilterSheet(props) {
  const { facets, chosen, minPrice, maxPrice, total, onClear } = props;
  const groups = groupsFor(facets, chosen);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState(groups[0]?.key);
  const [all, setAll] = useState({});
  const sheet = useRef(null);
  const opener = useRef(null);
  const n = countChosen(chosen, minPrice, maxPrice);

  useEffect(() => { if (!groups.find(g => g.key === tab)) setTab(groups[0]?.key); }, [groups.map(g => g.key).join()]);
  useEffect(() => {
    if (!open) return undefined;
    const was = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const key = e => {
      if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
      if (e.key === 'Tab' && sheet.current) {
        const all = [...sheet.current.querySelectorAll('button:not([disabled]), input')].filter(b => b.offsetParent !== null);
        if (!all.length) return;
        if (e.shiftKey && document.activeElement === all[0]) { e.preventDefault(); all[all.length - 1].focus(); }
        else if (!e.shiftKey && document.activeElement === all[all.length - 1]) { e.preventDefault(); all[0].focus(); }
      }
    };
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('keydown', key); document.body.style.overflow = was; opener.current?.focus({ preventScroll: true }); };
  }, [open]);
  useLayoutEffect(() => { if (open) sheet.current?.querySelector('.fl-tabs button[aria-selected="true"]')?.focus({ preventScroll: true }); }, [open]);

  if (!groups.length) return null;
  const g = groups.find(x => x.key === tab) ?? groups[0];
  return (
    <>
      <button type="button" className="pill fl-open" ref={opener} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M3 6h18M7 12h10M10 18h4" strokeLinecap="round" /></svg>
        Filter{n ? <span className="fl-pillbadge">{n}</span> : null}
      </button>
      {createPortal(
        <div className="fl-layer" data-open={open} aria-hidden={!open}>
          <div className="fl-dim" onClick={() => setOpen(false)} />
          <div className="fl-sheet" role="dialog" aria-modal={open ? 'true' : undefined} aria-label="Filters" ref={sheet}>
            <div className="fl-grab" aria-hidden="true" />
            <div className="fl-shead">
              <h2>Filters</h2>
              {n ? <button type="button" className="fl-clear" onClick={onClear}>Clear all</button> : null}
            </div>
            <div className="fl-split">
              <div className="fl-tabs" role="tablist" aria-orientation="vertical">
                {groups.map(x => {
                  const c = x.key === 'price' ? (minPrice || maxPrice ? 1 : 0) : chosen[x.key]?.length ?? 0;
                  return (
                    <button key={x.key} type="button" role="tab" aria-selected={x.key === g.key} tabIndex={x.key === g.key ? 0 : -1}
                      onClick={() => setTab(x.key)}
                      onKeyDown={e => {
                        const i = groups.indexOf(x);
                        const to = e.key === 'ArrowDown' ? groups[(i + 1) % groups.length] : e.key === 'ArrowUp' ? groups[(i - 1 + groups.length) % groups.length] : null;
                        if (to) { e.preventDefault(); setTab(to.key); requestAnimationFrame(() => sheet.current?.querySelector('.fl-tabs button[aria-selected="true"]')?.focus()); }
                      }}>
                      {x.label}{c ? <span className="fl-badge">{c}</span> : null}
                    </button>
                  );
                })}
              </div>
              <div className="fl-pane" role="tabpanel" key={g.key}>
                {g.key === 'price'
                  ? <Price facets={facets} minPrice={minPrice} maxPrice={maxPrice} onPrice={props.onPrice} />
                  : <Options g={g} {...props} all={!!all[g.key]} setAll={v => setAll(a => ({ ...a, [g.key]: v }))} />}
              </div>
            </div>
            <div className="fl-foot">
              <button type="button" className="go quiet" onClick={() => setOpen(false)}>Close</button>
              <button type="button" className="go" onClick={() => setOpen(false)}>
                Show <Count n={total ?? 0} /> {total === 1 ? 'piece' : 'pieces'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}

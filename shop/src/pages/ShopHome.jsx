import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { getProducts, money } from '../api';
import { GridSkeleton, Problem, Say } from '../components/States';
import { NoMatch } from '../components/Motion';
import Tile from '../components/Tile';
import Banners, { placed } from '../components/Banners';
import Picker from '../components/Picker';
import { FilterPanel, FilterSheet, GROUPS as FILTER_GROUPS } from '../components/Filters';

/** The filter groups that take several choices, kept in the address as comma lists (?fabric=Silk,Cotton). */
const LISTS = FILTER_GROUPS.filter(g => g.key !== 'price').map(g => g.key);
const listOf = v => (v ? v.split(',').map(x => x.trim()).filter(Boolean) : []);

/** A computer wide enough for the side panel (1 Dec 2026). */
function useWide() {
  const q = '(min-width: 1024px)';
  const [wide, setWide] = useState(() => !!window.matchMedia?.(q)?.matches);
  useEffect(() => {
    const m = window.matchMedia?.(q);
    if (!m) return undefined;
    const f = () => setWide(m.matches);
    m.addEventListener?.('change', f);
    return () => m.removeEventListener?.('change', f);
  }, []);
  return wide;
}

/**
 * The shop, as a customer sees it after tapping a link in WhatsApp.
 *
 * The filters are the shop's OWN: its categories, its fabrics, what kinds of thing it sells, and
 * the range its prices actually run over -- all read from its whole catalogue, not from whichever
 * products happen to be on the page being looked at. That was a real bug: a shop with sixty pieces
 * showed the fabrics of the first twenty-four, and turning to page two changed the filters
 * underneath the shopper's hand.
 *
 * Everything chosen lives in the address bar. A shopper who finds something and forwards the link
 * to her sister forwards what she is looking at, and Back undoes one choice rather than leaving
 * the shop.
 */

const SORTS = [
  ['NEW', 'Newest first'],
  ['PRICE_LOW', 'Price: low to high'],
  ['PRICE_HIGH', 'Price: high to low'],
  ['NAME', 'A–Z']
];

/** How many products come before banners placed between the products: a row or two on any screen. */
const SPLIT_AT = 4;

export default function ShopHome({ slug, shop }) {
  const middle = placed(shop?.banners, 'HOME_MIDDLE');
  const [params, setParams] = useSearchParams();
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const [nonce, setNonce] = useState(0);
  const wide = useWide();
  /*
   * The panel closes and opens like the Inventory sidebar (owner, 1 Dec 2026): it slides away and the products take
   * the room; remembered on this device. A shopper who has picked filters sees how many on the "Show filters" button.
   */
  const PANEL_KEY = 'scaleezy.shop.filtersOpen';
  const [panelOpen, setPanelOpen] = useState(() => { try { return localStorage.getItem(PANEL_KEY) !== '0'; } catch { return true; } });
  const flipPanel = () => setPanelOpen(o => {
    try { localStorage.setItem(PANEL_KEY, o ? '0' : '1'); } catch { /* private window: just for now */ }
    return !o;
  });
  // The live counts beside every choice: they come with the first page, and are kept while more pages load.
  const [counts, setCounts] = useState(null);

  /*
   * Everything shown so far, and how far in we are.
   *
   * A phone shopper going through sixty sarees should not be turning pages -- they scroll, and the
   * next lot arrives before they reach the bottom. The filters and the search stay in the ADDRESS,
   * because that is the part worth forwarding to your sister; how many pages deep somebody has
   * scrolled is not, and a link that reopened at page four of a scroll would be stranger than one
   * that starts at the top.
   */
  const [shown, setShown] = useState([]);
  const [deeper, setDeeper] = useState(1);
  const [fetchingMore, setFetchingMore] = useState(false);
  const edge = useRef(null);

  const q = params.get('q') ?? '';
  const sort = params.get('sort') ?? 'NEW';
  const category = params.get('category') ?? '';
  const maxPrice = params.get('maxPrice') ?? '';
  const minPrice = params.get('minPrice') ?? '';
  // Several choices per group, as the address holds them.
  const lists = LISTS.map(k => params.get(k) ?? '');
  const chosen = Object.fromEntries(LISTS.map((k, i) => [k, listOf(lists[i])]));
  const listsKey = lists.join('|');

  /* Anything chosen starts the list again from the top. */
  const filterKey = `${slug}|${q}|${sort}|${category}|${listsKey}|${maxPrice}|${minPrice}|${nonce}`;
  const lastFilterKey = useRef(filterKey);

  useEffect(() => {
    const ac = new AbortController();
    const filterChanged = lastFilterKey.current !== filterKey;
    if (filterChanged) {
      lastFilterKey.current = filterKey;
      setDeeper(1);
    }
    const pageToFetch = filterChanged ? 1 : deeper;
    const first = pageToFetch === 1;

    if (first) {
      setState(s => ({ ...s, loading: true, error: null, data: filterChanged ? null : s.data }));
      if (filterChanged) setShown([]);
    } else {
      setFetchingMore(true);
    }

    getProducts(slug, { q, sort, category, ...Object.fromEntries(LISTS.map((k, i) => [k, lists[i]])), maxPrice, minPrice, page: pageToFetch, limit: 24 }, { signal: ac.signal })
      .then(data => {
        setState({ loading: false, error: null, data });
        if (first && data.counts) setCounts(data.counts);
        setShown(was => {
          if (first) return data.products ?? [];
          // Guarded against a page arriving twice -- a fast scroll can ask before the last
          // answer has landed, and a saree shown twice in one grid is a shop that looks broken.
          const seen = new Set(was.map(p => p.productCode));
          return [...was, ...(data.products ?? []).filter(p => !seen.has(p.productCode))];
        });
        setFetchingMore(false);
      })
      .catch(e => {
        if (e?.name === 'AbortError') return;
        setFetchingMore(false);
        if (first) setState({ loading: false, error: e, data: null });
      });
    return () => ac.abort();
  }, [slug, q, sort, category, listsKey, maxPrice, minPrice, deeper, nonce, filterKey]);

  /*
   * The next lot, fetched before the bottom is reached.
   *
   * 600px of margin, so on a phone the grid has usually grown by the time a thumb gets there --
   * the point is that it never feels like waiting. The button below stays, for a keyboard, for a
   * screen reader, and for the browser where this observer does not exist.
   */
  const more = useCallback(() => {
    if (fetchingMore || !state.data?.hasMore) return;
    setDeeper(n => n + 1);
  }, [fetchingMore, state.data?.hasMore]);

  useEffect(() => {
    const node = edge.current;
    if (!node || typeof IntersectionObserver !== 'function') return undefined;
    const eye = new IntersectionObserver(
      ([e]) => { if (e.isIntersecting) more(); },
      { rootMargin: '600px 0px' }
    );
    eye.observe(node);
    return () => eye.disconnect();
  }, [more]);

  /** Changing anything goes back to page 1: page 3 of a different search is nonsense. */
  const setParam = (key, value) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    next.delete('page');
    setParams(next, { replace: key === 'q' });
  };

  // The shop's own catalogue, not this page of it.
  const facets = shop?.facets ?? { fabrics: [], crafts: [], dressTypes: [], price: null };
  const total = state.data?.total ?? 0;

  /** One choice in or out of its group. */
  const toggle = (key, value) => {
    const now = chosen[key] ?? [];
    const on = now.some(v => v.toLowerCase() === String(value).toLowerCase());
    setParam(key, (on ? now.filter(v => v.toLowerCase() !== String(value).toLowerCase()) : [...now, value]).join(','));
  };
  const setPrice = (lo, hi) => {
    const next = new URLSearchParams(params);
    if (lo) next.set('minPrice', lo); else next.delete('minPrice');
    if (hi) next.set('maxPrice', hi); else next.delete('maxPrice');
    next.delete('page');
    setParams(next, { replace: true });
  };
  const clearFilters = () => {
    const next = new URLSearchParams(params);
    for (const k of [...LISTS, 'minPrice', 'maxPrice']) next.delete(k);
    next.delete('page');
    setParams(next);
  };
  // The chips above the products: one per choice, each with its own cross.
  const label = k => FILTER_GROUPS.find(g => g.key === k)?.label ?? k;
  const chips = [
    q && { id: 'q', text: `“${q}”`, off: () => setParam('q', '') },
    category && { id: 'category', text: category.charAt(0) + category.slice(1).toLowerCase(), off: () => setParam('category', '') },
    ...LISTS.flatMap(k => chosen[k].map(v => ({ id: `${k}:${v}`, text: v, title: label(k), off: () => toggle(k, v) }))),
    (minPrice || maxPrice) && {
      id: 'price',
      text: minPrice && maxPrice ? `${money(minPrice)} – ${money(maxPrice)}` : maxPrice ? `Up to ${money(maxPrice)}` : `${money(minPrice)} and up`,
      off: () => setPrice('', '')
    }
  ].filter(Boolean);
  const filterCount = LISTS.reduce((a, k) => a + chosen[k].length, 0) + (minPrice || maxPrice ? 1 : 0);
  const filterProps = { facets, counts, chosen, minPrice, maxPrice, total, onToggle: toggle, onPrice: setPrice, onClear: clearFilters };

  const railBar = (
    <div className="rail" data-wide={wide ? 'true' : undefined}>
          {!wide ? <FilterSheet {...filterProps} /> : null}
          {/*
            The sort. Ours down to the list it opens -- see Picker, and the note in it about why a
            native <select> could not be made to match the pills it sits beside.
          */}
          <Picker
            value={sort}
            options={SORTS}
            onChange={v => setParam('sort', v)}
            label="Order them by"
          />
          {!wide ? facets.dressTypes.filter(d => String(d.value ?? '').trim()).slice(0, 6).map(d => {
            const on = chosen.dressType.some(v => v.toLowerCase() === d.value.toLowerCase());
            return <button key={d.value} type="button" className="pill" aria-pressed={on} onClick={() => toggle('dressType', d.value)}>{d.value}</button>;
          }) : null}
          {wide ? <span className="fl-total"><b>{total}</b> {total === 1 ? 'piece' : 'pieces'}</span> : null}
          {wide ? (
            <button type="button" className="fl-toggle" onClick={flipPanel} aria-expanded={panelOpen} aria-controls="shop-filters">
              <svg className="fl-toggle-ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16" /><path d="m15 10-2 2 2 2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              {panelOpen ? 'Hide filters' : 'Show filters'}
              {!panelOpen && filterCount ? <span className="fl-pillbadge">{filterCount}</span> : null}
            </button>
          ) : null}
        </div>
  );

  return (
    <>
      {!wide ? railBar : null}
      <div className="browse" data-panel={wide ? 'true' : undefined} data-closed={wide && !panelOpen ? 'true' : undefined}>
      {wide ? <div className="fl-slot" id="shop-filters" ref={el => { if (el) el.inert = !panelOpen; }}><FilterPanel {...filterProps} /></div> : null}
      <div className="browse-main">
      {wide ? railBar : null}
      {chips.length > 0 && (
        <div className="chosen fl-chips">
          {chips.map(c => (
            <button key={c.id} type="button" onClick={c.off} aria-label={`Remove ${c.title ? `${c.title}: ` : ''}${c.text}`}>
              {c.text}
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" strokeLinecap="round" /></svg>
            </button>
          ))}
          {chips.length > 1 ? <button type="button" className="all" onClick={() => setParams(new URLSearchParams())}>Clear all</button> : null}
        </div>
      )}

      {state.loading && !state.data ? <GridSkeleton /> : null}
      {state.error ? <Problem error={state.error} shopName={shop?.name} onRetry={() => setNonce(n => n + 1)} /> : null}

      {state.data && !state.error ? (
        total === 0 ? (
          chips.length ? (
            <Say title="Nothing matched that" art={<NoMatch />}
              action={<button className="go quiet" style={{ flex: '0 0 auto' }} onClick={() => setParams(new URLSearchParams())}>Show all</button>}>
              Try a shorter word, or have a look at everything {shop?.name || 'the shop'} has.
            </Say>
          ) : (
            <Say title="Nothing here yet">
              {shop?.name || 'This shop'} has not put anything online yet. Do come back.
            </Say>
          )
        ) : (
          <>
            {/* "59 pieces · showing 24" used to stand here: taken out (owner, 29 Oct) -- counting the stock
                at a shopper reads like a warehouse, not a shop. */}
            {/* Banners placed "between the products" sit after the first row or two, on the plain home
                page only: inside a search or filtered results they would interrupt what was asked for. */}
            {middle.length > 0 && !chips.length && shown.length > SPLIT_AT ? (
              <>
                <div className="grid">{shown.slice(0, SPLIT_AT).map(p => <Tile key={p.productCode} slug={slug} p={p} />)}</div>
                <Banners slug={slug} banners={middle} inline label="Offers" />
              </>
            ) : null}
            {/* Re-made when the choices change, so the new set comes in as one gentle wave (styles: .browse .grid). */}
            <div className="grid" key={filterKey}>
              {(middle.length > 0 && !chips.length && shown.length > SPLIT_AT ? shown.slice(SPLIT_AT) : shown).map((p, i) => (
                <div className="fl-in" key={p.productCode} style={{ '--i': Math.min(i % 24, 11) }}><Tile slug={slug} p={p} /></div>
              ))}
              {/* The shape of the next lot, while it is on its way. */}
              {fetchingMore ? Array.from({ length: 4 }, (_, i) => (
                <div key={`more-${i}`} className="tile">
                  <div className="shot bone" style={{ aspectRatio: '3 / 4' }} />
                </div>
              )) : null}
            </div>

            {/* What the observer watches for, and what anybody without one can press. */}
            <div ref={edge} className="edge">
              {state.data.hasMore ? (
                <button className="go quiet" style={{ flex: '0 0 auto' }} disabled={fetchingMore} onClick={more}>
                  {fetchingMore ? 'Loading…' : 'Show more'}
                </button>
              ) : shown.length > 12 ? (
                <p className="tiny">That is everything {shop?.name || 'this shop'} has online.</p>
              ) : null}
            </div>
          </>
        )
      ) : null}
      </div>
      </div>
    </>
  );
}

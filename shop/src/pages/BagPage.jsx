import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isMetre, lengthText, lineMax } from '../units';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { priceBag, money } from '../api';
import { useBag, setQuantity, removeFromBag } from '../bag';
import { Say, Problem } from '../components/States';
import { EmptyBag, Toward } from '../components/Motion';
import LottieArt from '../components/LottieArt';
import UpiWaiting from '../components/UpiWaiting';

// The owner's empty-bag animation (lottie.host, 30 Oct), kept in its own chunk with the player.
const loadEmptyBag = () => import('../art/empty-bag.json');
import { sized, orWhole, THUMB } from '../photo';
import { useBagRemind } from '../bagKeep';
import { signedIn } from '../account';

/**
 * The bag.
 *
 * What is in it lives in the shopper's browser; what it COSTS is worked out by the shop, every
 * time, from its own prices, its own offers and its own delivery terms. Nothing on this page is
 * arithmetic done here -- if it were, the day a shop set up "10% off silk" this page would show
 * one figure and the checkout another, and the customer would be right to walk away.
 *
 * That also means the bag tells the truth about a piece that sold out, or came off sale, while it
 * sat here. The shop says so by name, and the shopper can take it out and carry on.
 */
export default function BagPage({ shop }) {
  const { slug } = useParams();
  const nav = useNavigate();
  const lines = useBag(slug);
  const [state, setState] = useState({ loading: true, error: null, bag: null });
  /*
   * A line on its way out.
   *
   * Removing it outright made the rest of the bag jump up the screen, and on a phone that reads as
   * the wrong thing having gone. It collapses first, then goes -- long enough to follow, short
   * enough that nobody is waiting on it.
   */
  const [leaving, setLeaving] = useState(null);
  // The line whose Remove was pressed: asked once, in place (27 Nov 2026), so one stray tap never empties a line.
  const [asking, setAsking] = useState(null);
  const take = (variantCode) => {
    setLeaving(variantCode);
    window.setTimeout(() => { removeFromBag(slug, variantCode); setLeaving(null); }, 240);
  };

  const key = lines.map(l => `${l.variantCode}:${l.quantity}`).join('|');

  const reprice = useCallback((signal) => {
    if (lines.length === 0) { setState({ loading: false, error: null, bag: null }); return; }
    setState(s => ({ ...s, loading: true, error: null }));
    // No codes on the bag page -- they are typed at the checkout -- but the argument has to be
    // there, or the abort signal lands in its place and leaving the page cancels nothing.
    priceBag(slug, lines.map(l => ({ variantCode: l.variantCode, quantity: l.quantity })), [], { signal })
      .then(bag => setState({ loading: false, error: null, bag }))
      .catch(e => { if (e?.name !== 'AbortError') setState({ loading: false, error: e, bag: null }); });
    // `key` rather than `lines`: the same bag in a new array should not re-price.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, key]);

  /*
   * The first look is immediate; every change after it waits a moment.
   *
   * Each "+" re-prices, and the old request was aborted in the browser but had already been SENT.
   * Taking one line from one to ten is nine calls to the shop, and the shop counts them: a shopper
   * adjusting their own bag could be refused by it. A third of a second is below noticing and turns
   * a run of taps into one request.
   */
  /*
   * The shop brought a line down to what it has, or took out a piece that sold out (26 Nov 2026): the bag in this
   * browser is set to match at once, and each is said once, in a line above the bag, never as a refusal at the end.
   */
  const [notes, setNotes] = useState([]);
  useEffect(() => {
    const changed = state.bag?.adjusted ?? [];
    if (!changed.length) return;
    for (const c of changed) {
      if (c.to > 0) setQuantity(slug, c.variantCode, c.to); else removeFromBag(slug, c.variantCode);
    }
    setNotes(old => {
      const next = old.filter(n => !changed.some(c => c.variantCode === n.variantCode));
      for (const c of changed) {
        next.push({ variantCode: c.variantCode, text: c.to > 0
          ? `Only ${c.to} of ${c.title} ${c.to === 1 ? 'is' : 'are'} left, so your bag now has ${c.to}.`
          : `${c.title} has just sold out, so it was taken out of your bag.` });
      }
      return next;
    });
  }, [state.bag, slug]);

  const priced = useRef(false);
  useEffect(() => {
    const ac = new AbortController();
    const t = window.setTimeout(() => { priced.current = true; reprice(ac.signal); }, priced.current ? 350 : 0);
    return () => { window.clearTimeout(t); ac.abort(); };
  }, [reprice]);

  if (lines.length === 0) {
    return (
      <>
        <UpiWaiting slug={slug} />
        <Say title="Your bag is empty" art={<LottieArt load={loadEmptyBag} fallback={<EmptyBag />} size={200} />}
          action={<Link className="go" style={{ display: 'inline-flex', flex: '0 0 auto' }} to={`/${slug}`}>Start shopping</Link>}>
          Items you add are saved here until you check out.
        </Say>
      </>
    );
  }

  const bag = state.bag;
  const currency = bag?.currency ?? 'INR';

  /* How much more is needed for the shop's own free-delivery figure. Only ever encouraging. */
  const toFree = bag && bag.freeDeliveryAbove != null && bag.delivery > 0
    ? Math.max(0, bag.freeDeliveryAbove - (bag.goods - bag.saved))
    : 0;

  const short = bag && bag.minOrderValue != null && (bag.goods - bag.saved) < bag.minOrderValue
    ? bag.minOrderValue - (bag.goods - bag.saved)
    : 0;

  return (
    <div className="bagpage">
      <h1 className="pagetitle">Your bag</h1>
      <UpiWaiting slug={slug} />

      {notes.length > 0 && (
        <div className="bagnotes" role="status">
          {notes.map(n => <p key={n.variantCode}>{n.text}</p>)}
        </div>
      )}

      {state.error ? (
        <Problem error={state.error} shopName={shop?.name} onRetry={() => reprice()} />
      ) : null}

      <div className="bagbody">
        <ul className="baglines">
          {lines.map(line => {
            const priced = bag?.lines?.find(l => l.variantCode === line.variantCode);
            return (
              <li key={line.variantCode} className={leaving === line.variantCode ? 'going' : undefined}>
                <Link to={priced?.productCode ? `/${slug}/p/${encodeURIComponent(priced.productCode)}?v=${encodeURIComponent(line.variantCode)}` : `/${slug}`}
                  className="shot" aria-hidden={!priced}>
                  {priced?.imageUrl
                    ? <img src={sized(priced.imageUrl, THUMB)} onError={orWhole(priced.imageUrl)} alt="" loading="lazy" decoding="async" />
                    : <span className="bone" style={{ display: 'block', width: '100%', height: '100%' }} />}
                </Link>
                <div className="what">
                  <h2>{priced?.title ?? line.title ?? 'Loading…'}</h2>
                  <p className="of">
                    {[priced?.colour ?? line.colour, isMetre(line.soldBy ?? priced?.soldBy) ? null : (priced?.size ?? line.size)].filter(Boolean).join(' · ') || ' '}
                    {(priced?.colourHex ?? line.colourHex)
                      ? <i className="swatch" style={{ background: priced?.colourHex ?? line.colourHex }} aria-hidden="true" />
                      : null}
                  </p>

                  {/* Cloth by the metre: steps of its smallest cut, shown in metres, up to 100 m. */}
                  {(() => {
                    const metre = isMetre(line.soldBy);
                    const step = metre ? (Number(line.minCut) > 0 ? Number(line.minCut) : 25) : 1;
                    return (
                      <div className="qty" role="group" aria-label={metre ? `Length of ${priced?.title ?? 'this cloth'}` : `How many ${priced?.title ?? 'of this'}`}>
                        <button type="button" aria-label={metre ? `${lengthText(step)} less` : 'One fewer'} disabled={line.quantity <= step}
                          onClick={() => setQuantity(slug, line.variantCode, line.quantity - step)}>−</button>
                        <span aria-live="polite">{metre ? lengthText(line.quantity) : line.quantity}</span>
                        <button type="button" aria-label={metre ? `${lengthText(step)} more` : 'One more'}
                          disabled={line.quantity + step > Math.min(lineMax(line.soldBy), typeof priced?.max === 'number' ? priced.max : Infinity)}
                          title={typeof priced?.max === 'number' && line.quantity + step > priced.max ? (priced.max === 1 ? 'Only 1 left' : `Only ${metre ? lengthText(priced.max) : priced.max} left`) : undefined}
                          onClick={() => setQuantity(slug, line.variantCode, line.quantity + step)}>+</button>
                      </div>
                    );
                  })()}
                </div>
                <div className="cash">
                  <b>{priced ? money(priced.lineTotal, currency) : ''}</b>
                  {priced && priced.saved > 0 ? <span className="off">{money(priced.saved, currency)} off</span> : null}
                  {asking === line.variantCode ? null : (
                    <button type="button" className="bagrm" onClick={() => setAsking(line.variantCode)} aria-label={`Remove ${priced?.title ?? 'this piece'}`}>
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
                      </svg>
                      Remove
                    </button>
                  )}
                </div>
                {asking === line.variantCode ? (
                  <div className="bagrm-ask" role="group" aria-label={`Remove ${priced?.title ?? 'this piece'} from the bag?`}>
                    <span>Remove this from your bag?</span>
                    <button type="button" className="bagrm-keep" onClick={() => setAsking(null)}>Keep</button>
                    <button type="button" className="bagrm-yes" onClick={() => { setAsking(null); take(line.variantCode); }}>Remove</button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>

        <aside className="bill">
          <h2>Price details</h2>
          {bag ? (
            <>
              <dl>
                <div><dt>Items</dt><dd>{money(bag.goods, currency)}</dd></div>
                {bag.saved > 0 ? <div className="good"><dt>You save</dt><dd>−{money(bag.saved, currency)}</dd></div> : null}
                <div>
                  <dt>Delivery</dt>
                  <dd>{bag.delivery > 0 ? money(bag.delivery, currency) : <span className="good">Free</span>}</dd>
                </div>
                <div className="sum"><dt>Total amount</dt><dd>{money(bag.total, currency)}</dd></div>
              </dl>

              {/* Why money came off, in the shop's own words. */}
              {bag.offers?.length ? (
                <ul className="whyoff">
                  {bag.offers.map((o, i) => <li key={i}>{o.name} <b>−{money(o.saved, currency)}</b></li>)}
                </ul>
              ) : null}

              {/*
                Offers within reach. The same shape as the free-delivery nudge below,
                deliberately: a shopper reads "add this much more and you get that" once and knows
                what both of them mean. Above delivery, because a discount on the pieces is worth
                more to them than the delivery fee, and it is the one the shop is actually selling.

                The engine has worked these out all along and the shop threw them away, so
                somebody 300 rupees short of a 15% discount was told nothing and left without it.
              */}
              {bag.almost?.map((a, i) => (
                <div className="nudge" key={`almost-${i}`}>
                  {a.needMore != null ? (
                    <>
                      Add {money(a.needMore, currency)} more and you get <b>{a.name}</b>.
                      <Toward done={bag.goods / (bag.goods + a.needMore)} />
                    </>
                  ) : (
                    <>Add {a.needMoreItems} more {a.needMoreItems === 1 ? 'piece' : 'pieces'} and you get <b>{a.name}</b>.</>
                  )}
                </div>
              ))}

              {/* A bar that fills as they add, because "add ₹400 more" is a fact and a bar that is
                  nearly full is a reason. */}
              {toFree > 0 ? (
                <div className="nudge">
                  Add {money(toFree, currency)} more and delivery is free.
                  <Toward done={(bag.goods - bag.saved) / bag.freeDeliveryAbove} />
                </div>
              ) : bag.freeDeliveryAbove != null && bag.delivery === 0 && bag.goods > 0 ? (
                <p className="nudge">You get free delivery on this order.</p>
              ) : null}
              {short > 0 ? (
                <p className="nudge warn">This shop sends orders of {money(bag.minOrderValue, currency)} and above.
                  Add {money(short, currency)} more.</p>
              ) : null}

              <button type="button" className="go" disabled={short > 0 || state.loading}
                onClick={() => nav(`/${slug}/checkout`)}>
                {short > 0 ? 'Add more items' : 'Place order'}
              </button>
              <Link className="go quiet" to={`/${slug}`}>Continue shopping</Link>
              {shop?.accounts !== false && signedIn(slug) ? <RemindTick slug={slug} shopName={shop?.name} /> : null}
            </>
          ) : (
            <div className="bone" style={{ height: 150, borderRadius: 12 }} />
          )}
        </aside>
      </div>
    </div>
  );
}

/**
 * The shopper's own yes to ONE WhatsApp reminder about this bag (4 Dec 2026), signed in only. Off until they tick it;
 * the shop's CRM decides whether one is ever sent, and STOP ends it. Never ticked for them.
 */
function RemindTick({ slug, shopName }) {
  const [on, set, saving, problem] = useBagRemind(slug);
  return (
    <div className="bagremind">
      <label className="bagremind-row">
        <input type="checkbox" checked={on} disabled={saving} onChange={e => set(e.target.checked)} />
        <span>Message me on WhatsApp about my bag
          <small>From {shopName || 'this shop'}. Reply STOP any time.</small>
        </span>
      </label>
      {problem ? <p className="bagremind-problem" role="alert">{problem}</p> : null}
    </div>
  );
}

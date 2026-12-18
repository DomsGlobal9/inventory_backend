import React, { lazy, Suspense, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { trackView } from '../api';
import { Problem } from '../components/States';
import { isLightColour } from '../App';

const OrderPage = lazy(() => import('./OrderPage'));

/**
 * shop.scaleezy.com/t/<token> (18 Dec 2026, owner: "our tracking link, not Shiprocket's"): where a customer of an order
 * made in the shop's app lands from the shop's WhatsApp. Not a shop's address -- the token alone finds the order and
 * its shop, open online or not. The shop's name and colour on top, then the same receipt an online order has.
 */
export default function TrackPage() {
  const { token } = useParams();
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    setState({ loading: true, error: null, data: null });
    trackView(token, { signal: ac.signal })
      .then(data => setState({ loading: false, error: null, data }))
      .catch(e => { if (e?.name !== 'AbortError') setState({ loading: false, error: e, data: null }); });
    return () => ac.abort();
  }, [token, nonce]);

  const shop = state.data?.shop;
  useEffect(() => {
    const root = document.documentElement;
    if (shop?.accent) {
      root.style.setProperty('--accent', shop.accent);
      root.style.setProperty('--accent-ink', isLightColour(shop.accent) ? '#16181d' : '#ffffff');
    }
    if (shop?.name) document.title = `${shop.name}: your order`;
    return () => { root.style.removeProperty('--accent'); root.style.removeProperty('--accent-ink'); };
  }, [shop?.accent, shop?.name]);

  return (
    <>
      <header className="bar">
        <div className="row trackbar">
          {shop?.logoUrl ? <img className="tracklogo" src={shop.logoUrl} alt="" /> : null}
          {shop ? <b className="trackname">{shop.name}</b> : <div className="bone" style={{ height: 16, width: '40%' }} />}
        </div>
      </header>
      <main className="wrap grow">
        {state.loading ? <div className="bone" style={{ height: 260, borderRadius: 14, margin: '20px 0' }} />
          : state.error ? <Problem error={state.error} onRetry={() => setNonce(n => n + 1)} />
          : (
            <Suspense fallback={<div className="bone" style={{ height: 260, borderRadius: 14, margin: '20px 0' }} />}>
              <OrderPage shop={shop} preset={state.data.order} plain />
            </Suspense>
          )}
      </main>
    </>
  );
}

/**
 * Talking to ScaleEzy from a shopper's phone.
 *
 * Read-only, and it carries no credentials of any kind: `credentials: 'omit'` is deliberate and
 * load-bearing. A shopper is nobody -- there is no account, no session, nothing to attach -- and
 * the public routes are open to any origin precisely because nothing can be sent with them.
 *
 * Every failure is turned into something the page can say out loud. A shopper on a patchy phone
 * connection sees "we could not reach the shop" and a Try again button, never a blank screen or a
 * message about status codes.
 */

/**
 * The catalogue is served on the shop's own address, so there is no other host to reach and
 * nothing to ask permission for. VITE_API_URL only exists for running the app on its own in
 * development, against a backend somewhere else.
 */
const BASE = (import.meta.env.VITE_API_URL || '/_api').replace(/\/+$/, '');

/** What went wrong, in a form a page can render without knowing about HTTP. */
export class ShopError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // 'UNKNOWN_SHOP' | 'CLOSED' | 'GONE' | 'OFFLINE' | 'BROKEN' | 'RULE' | 'NEEDS_NUMBER'
  }
}

async function get(path, { signal, send, method } = {}) {
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      credentials: 'omit',
      signal,
      method: method ?? (send ? 'POST' : 'GET'),
      ...(send ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(send) } : {})
    });
  } catch (e) {
    // A cancelled request is the page moving on, not a problem to report.
    if (e?.name === 'AbortError') throw e;
    throw new ShopError('OFFLINE', 'We could not connect. Check your internet connection and try again.');
  }

  if (res.ok) {
    const body = await res.json().catch(() => null);
    if (!body?.success) throw new ShopError('BROKEN', 'Something went wrong. Please try again.');
    return body.data;
  }

  const body = await res.json().catch(() => ({}));
  /*
   * A rule the shopper can do something about -- "Add a little more to your bag", "That phone
   * number does not look right" -- comes back as 400 with the sentence to show. It is not a
   * failure of the shop, so it is not dressed up as one.
   */
  // A try-on asked for before the shopper proved their number (or the proof ran out): show that step.
  if (res.status === 400 && body?.needsNumber) throw new ShopError('NEEDS_NUMBER', body.message);
  if (res.status === 400 && body?.message) throw new ShopError('RULE', body.message);
  if (res.status === 404 && body?.state === 'UNKNOWN') throw new ShopError('UNKNOWN_SHOP', 'There is no shop at this address.');
  if (res.status === 503 && body?.state === 'CLOSED') throw new ShopError('CLOSED', body.message || 'This shop is not open just now.');
  if (res.status === 404) throw new ShopError('GONE', body?.message || 'That is no longer in this shop.');
  if (res.status === 429) throw new ShopError('OFFLINE', 'Too many requests. Please wait a moment and try again.');
  throw new ShopError('BROKEN', body?.message || 'Something went wrong. Please try again.');
}

export const getShop = (slug, opts) => get(`/shop/${encodeURIComponent(slug)}`, opts);

/** Which of these product codes are still in the shop (for "Recently viewed", kept on the phone). */
export const stillHere = (slug, codes, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/still-here?codes=${encodeURIComponent(codes.join(','))}`, opts).then(d => d?.codes ?? []);

export const getProducts = (slug, query, opts) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && String(v).trim() !== '') q.set(k, String(v));
  }
  const qs = q.toString();
  return get(`/shop/${encodeURIComponent(slug)}/products${qs ? `?${qs}` : ''}`, opts);
};

/** A reel link's page: its title and pieces (PLAN-reel-links.md), or `available: false` with new arrivals. */
export const getLook = (slug, code, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/looks/${encodeURIComponent(code)}`, opts);

/** The bio page: every switched-on reel link of the shop, newest first. */
export const getReels = (slug, opts) => get(`/shop/${encodeURIComponent(slug)}/reels`, opts);

/** /_look/<code> while developing: which shop address the reel link lives at now. */
export const findLook = (code, opts) => get(`/shop/_look/${encodeURIComponent(code)}`, opts);

export const getProduct = (slug, code, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/products/${encodeURIComponent(code)}`, opts);

/** "Customers who bought this also bought": the shop's own bills; empty until two people bought both. */
export const getAlsoBought = (slug, code, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/products/${encodeURIComponent(code)}/also-bought`, opts);

/*
 * "I looked at this", told to the shop ONLY by a browser that proved its number here -- so the shop
 * can greet the shopper knowing it. Anonymous browsing sends nothing at all. Never fails the page.
 */
export const markSeen = (slug, code, variantCode) => {
  const token = heldProof(slug);
  if (!token) return Promise.resolve();
  return get(`/shop/${encodeURIComponent(slug)}/products/${encodeURIComponent(code)}/seen`, { send: { token, variantCode } })
    .catch(() => {});
};

/*
 * ── Buying ────────────────────────────────────────────────────────────────────────────────
 *
 * The bag is priced by the shop, never in here. The shop's own prices, the shop's own offers and
 * the shop's own delivery terms are all decided in one place, and a page that worked out its own
 * totals would sooner or later show a figure the checkout disagreed with.
 */

/**
 * "Do you deliver to me?", asked before anything else.
 *
 * The same refusal already waits at the end of the checkout, after a name, a number and a full
 * address have been typed in -- which is the worst moment to find out, because everything asked
 * for was wasted. One PIN code at a time; the shop's delivery area is never sent to the page.
 */
export const deliversTo = (slug, pincode, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/delivers/${encodeURIComponent(pincode)}`, opts);

export const priceBag = (slug, lines, couponCodes, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/bag`, { ...opts, send: { lines, couponCodes } });

/**
 * "Tell the shop I want this", on a piece that is sold out. Promises nothing about being
 * messaged later -- the shop is shown who is waiting and rings them.
 */
export const wantThis = (slug, body, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/interest`, { ...opts, send: body });

export const placeOrder = (slug, order, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/orders`, { ...opts, send: order });

export const getOrder = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/orders/${encodeURIComponent(token)}`, opts);

export const cancelOrder = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/orders/${encodeURIComponent(token)}/cancel`, { ...opts, send: {} });

/*
 * ── Paying online ─────────────────────────────────────────────────────────────────────────
 *
 * Pay: the shop checks and prices the bag, sets the pieces aside and answers with what Razorpay's
 * checkout needs -- or, if this bag is already paid for, with the order. The amount is the shop's;
 * nothing this page sends can change it.
 *
 * Confirm: Razorpay's "paid" handback, passed straight on. It is only the shop's cue to ask
 * Razorpay itself; this page never decides that anything was paid.
 *
 * Status: what the payment page shows while it waits, by the payment's own link.
 */
export const startPayment = (slug, order, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/pay`, { ...opts, send: order });

export const confirmPayment = (slug, token, handback, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/pay/${encodeURIComponent(token)}/confirm`, { ...opts, send: handback });

export const paymentStatus = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/pay/${encodeURIComponent(token)}`, opts);

/* Pay by UPI straight to the shop (26 Nov 2026): the page's QR and state; "I have paid" with the 12-digit reference. */
export const upiStatus = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/upi/${encodeURIComponent(token)}`, opts);
export const upiPaid = (slug, token, utr, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/upi/${encodeURIComponent(token)}/paid`, { ...opts, send: { utr } });
export const upiPayAnotherWay = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/upi/${encodeURIComponent(token)}/change`, { ...opts, send: {} });

/*
 * Proving the number typed at the checkout belongs to whoever typed it.
 *
 * The page never decides this. It asks for a code and sends back what was typed; whether the
 * number counts as proved is the server's answer, read again when the order is placed -- a page
 * that could claim "verified" would make the whole thing decorative.
 */
/**
 * "See it on you": the shop puts this piece on a photograph of the shopper.
 *
 * The photograph is sent once and deleted by the shop as soon as the picture is made. It is never
 * kept here either -- it lives in this page's memory until the sheet is closed.
 */
export const tryOn = (slug, productCode, photo, variantCode, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/products/${encodeURIComponent(productCode)}/tryon`,
    // variantCode says which COLOUR is on screen, so the shop sends the front view of that one.
    // Without it a shopper looking at the blue saree was tried on in whichever colour happened to
    // lead the product.
    // The proof token (only if this browser proved its number) lets the shop note the try-on for them.
    { ...opts, send: { photo, variantCode, token: heldProof(slug) || undefined } });

// purpose 'TRYON' for the number asked before a try-on: its own WhatsApp wording, and always a fresh code.
export const sendCode = (slug, phone, opts, purpose, token) =>
  get(`/shop/${encodeURIComponent(slug)}/verify/send`, { ...opts, send: { phone, ...(purpose ? { purpose } : {}), ...(token ? { token } : {}) } });

export const checkCode = (slug, phone, code, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/verify/check`, { ...opts, send: { phone, code } });

/*
 * Addresses a shopper has saved.
 *
 * Every one of these is a POST, including the listing, because the token that says who this is
 * would otherwise sit in a URL -- in history, in server logs, in a Referer header on the way to
 * somebody else's site -- and it is the key to a person's home address.
 */
export const myAddresses = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/addresses`, { ...opts, send: { token } });

export const saveAddress = (slug, token, address, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/addresses/save`, { ...opts, send: { token, address } });

export const removeAddress = (slug, token, id, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/addresses/remove`, { ...opts, send: { token, id } });

/*
 * A signed-in shopper's bag, kept by the shop too (4 Dec 2026): it follows them to another phone, and their own tick
 * lets the shop's CRM send one WhatsApp reminder if they leave it. POSTs, like the addresses: the token stays out of URLs.
 */
export const savedBag = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/bag/saved`, { ...opts, send: { token } });
export const saveBag = (slug, token, lines, remind, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/bag/save`, { ...opts, send: { token, lines, ...(typeof remind === 'boolean' ? { remind } : {}) } });

/*
 * The shopper's account (29 Oct): start turns this browser's pass into a 90-day sign-in; the account
 * and signing out are read with that secret. A heart is saved only for a proved or signed-in number.
 */
export const startAccount = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/account/start`, { ...opts, send: { token } });
export const getAccount = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/account`, { ...opts, send: { token } });
export const signOutOf = (slug, token, everywhere, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/account/signout`, { ...opts, send: { token, everywhere: everywhere === true } });
/** Every other device signed out; this one stays signed in. Answers { devices: how many were ended }. */
export const signOutOthers = (slug, token, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/account/signout`, { ...opts, send: { token, others: true } });
/* Reviews (services/shop-reviews). Reading them is public; writing needs the number proved. */
const reviewsPath = (slug, productCode) => `/shop/${encodeURIComponent(slug)}/products/${encodeURIComponent(productCode)}/reviews`;
export const getReviews = (slug, productCode, { page = 1, sort = 'NEW', rating } = {}, opts) => {
  const q = new URLSearchParams({ page: String(page), sort });
  if (rating) q.set('rating', String(rating));
  return get(`${reviewsPath(slug, productCode)}?${q}`, opts);
};
export const myReview = (slug, token, productCode, opts) => get(`${reviewsPath(slug, productCode)}/mine`, { ...opts, send: { token } });
export const saveReview = (slug, token, productCode, review, opts) => get(reviewsPath(slug, productCode), { ...opts, send: { token, ...review } });
export const removeMyReview = (slug, token, productCode, opts) => get(`${reviewsPath(slug, productCode)}/remove`, { ...opts, send: { token } });
export const addReviewPhoto = (slug, token, productCode, photo, opts) => get(`${reviewsPath(slug, productCode)}/photo`, { ...opts, send: { token, photo } });
export const orderReviewState = (slug, orderToken, opts) => get(`/shop/${encodeURIComponent(slug)}/reviews/order`, { ...opts, send: { orderToken } });
export const sendOrderFeedback = (slug, orderToken, body, opts) => get(`/shop/${encodeURIComponent(slug)}/reviews/feedback`, { ...opts, send: { orderToken, body } });

export const likePiece = (slug, token, productCode, liked, variantCode, opts) =>
  get(`/shop/${encodeURIComponent(slug)}/products/${encodeURIComponent(productCode)}/like`, { ...opts, send: { token, liked, variantCode } });

/*
 * The secret the browser earned by proving its number, kept on the device that earned it.
 *
 * Per shop, because a proof given to one shop means nothing at another -- the server checks that
 * too, but a browser has no business holding one shop's key under another's name.
 */
const KEY = (slug) => `scaleezy.proof.${slug}`;
export const heldProof = (slug) => {
  try { return window.localStorage.getItem(KEY(slug)) || null; } catch { return null; }
};
export const holdProof = (slug, token) => {
  try { if (token) window.localStorage.setItem(KEY(slug), token); } catch { /* private window: they type it again */ }
};
export const dropProof = (slug) => {
  try { window.localStorage.removeItem(KEY(slug)); } catch { /* nothing to do */ }
};

/** Money as an Indian shopper reads it: ₹8,500, and ₹8,500.50 only when there are paise. */
export const money = (amount, currency = 'INR') => {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '';
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2
  }).format(n);
};

/**
 * What an offer is worth, said the way a price is said.
 *
 * "in your bag" is doing real work, not padding. This discount is not in the price above it --
 * it comes off when the piece is in the bag -- and a shopper who reads "15% off" beside a price
 * reasonably believes the price already has it. Saying where it happens is the difference
 * between a badge that helps and one that starts an argument at the last step.
 */
export const offerWords = (offer, currency = 'INR') => {
  if (!offer) return null;
  if (offer.kind === 'PERCENT') return `${offer.value}% off in your bag`;
  if (offer.kind === 'AMOUNT') return `${money(offer.value, currency)} off in your bag`;
  return `${money(offer.value, currency)} in your bag`;
};

/**
 * A chat with the shop about one piece, with the first line already typed.
 *
 * This is how Phase 1 sells: there is no basket and no payment yet, so "Ask on WhatsApp" is the
 * order. Naming the piece and its code means the shopkeeper knows what is being asked about
 * without a second message.
 */
export const askOnWhatsApp = (phone, shopName, product) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  const text = product
    ? `Hi ${shopName}, I saw ${product.title} (${product.productCode}) on your shop. Is it available?`
    : `Hi ${shopName}, I saw your shop online.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
};

/**
 * Send this piece to somebody.
 *
 * The whole shop is shared as a WhatsApp link, and a customer forwarding ONE saree to their
 * mother or their sister is how a great deal of this actually sells. Until now they had to
 * select the address bar and copy it, which on a phone is the point most people give up.
 *
 * The link is the product's own page, which the backend already renders with the shop's name
 * and the piece's photograph attached -- so what arrives in the chat is a picture and a title,
 * not a bare URL.
 */
export const shareThis = (shopName, product) => {
  const url = typeof window !== 'undefined' ? window.location.href : '';
  return {
    url,
    text: `${product?.title ?? 'This'}${product?.productCode ? ` (${product.productCode})` : ''} from ${shopName}`,
    whatsapp: `https://wa.me/?text=${encodeURIComponent(`${product?.title ?? 'Have a look at this'} from ${shopName}
${url}`)}`
  };
};

/* ── Pay links (20 Nov 2026): what is due on one order, paid online from a link the shop sent ── */
/** Our tracking page for an order made in the shop's app (18 Dec 2026): shop.scaleezy.com/t/<token>. */
export const trackView = (token, opts) => get(`/shop/_track/${encodeURIComponent(token)}`, opts);
export const payLinkView = (token, opts) => get(`/shop/_pay/${encodeURIComponent(token)}`, opts);
export const payLinkCheckout = (token) => get(`/shop/_pay/${encodeURIComponent(token)}/checkout`, { send: {} });
export const payLinkConfirm = (token) => get(`/shop/_pay/${encodeURIComponent(token)}/confirm`, { send: {} });

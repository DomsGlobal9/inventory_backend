import { HttpError } from '../../utils/httpError';

/**
 * The one door from Inventory to the ScaleEzy Logistics server (11 Dec 2026, PLAN-logistics.md section 14). The browser
 * never calls Logistics: our routes do, for the shop that is signed in, with this server's own key.
 *
 *   LOGISTICS_API_URL    e.g. https://…/api/v1. Without it (or the key) nothing here is on and Inventory works as before.
 *   LOGISTICS_API_KEY    the ordinary key: a shop's wallet, prices and parcels.
 *   LOGISTICS_MONEY_KEY  for the Platform Console only: whether a shop pays from its wallet.
 *
 * Logistics' 4xx answers are sentences written for the shop and are passed on; anything else is said in our words.
 */
const base = () => (process.env.LOGISTICS_API_URL || '').trim().replace(/\/+$/, '');
export const configured = () => !!base() && !!process.env.LOGISTICS_API_KEY;
export const moneyConfigured = () => configured() && !!process.env.LOGISTICS_MONEY_KEY;

export const AWAY = 'Shipping could not be reached just now. Nothing was changed. Try again in a minute.';
/** No answer to something that may have been done (a cancel, a booking): never said as "nothing changed". */
const UNSURE = 'Shipping did not answer. It may still have been done: look again in a minute before you press it a second time.';

export const seg = (v: unknown) => encodeURIComponent(String(v ?? ''));

type Opts = { body?: unknown; money?: boolean; timeoutMs?: number; pdf?: boolean };

async function send(method: string, path: string, o: Opts): Promise<Response> {
  if (!configured() || (o.money && !moneyConfigured())) throw new HttpError(503, 'ScaleEzy Logistics is not set up on this server yet.');
  const changes = method !== 'GET' && !/shipping-price$/.test(path);
  let r: Response;
  try {
    r = await fetch(`${base()}${path}`, {
      method,
      headers: { 'x-api-key': (o.money ? process.env.LOGISTICS_MONEY_KEY : process.env.LOGISTICS_API_KEY) as string, ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      signal: AbortSignal.timeout(o.timeoutMs ?? (changes ? 45_000 : 20_000))
    });
  } catch (e: any) {
    const never = /ECONNREFUSED|ENOTFOUND/.test(String(e?.cause?.code ?? ''));
    console.error(`[Logistics] ${method} ${path}: ${e?.cause?.code ?? e?.name ?? 'no answer'}`);
    throw new HttpError(503, changes && !never ? UNSURE : AWAY);
  }
  if (r.ok) return r;
  const answer: any = await r.json().catch(() => null);
  const detail = typeof answer?.detail === 'string' ? answer.detail : null;
  // Refused for the shop, in words it can read. 401/403/429/5xx are between the two servers.
  if ([400, 402, 404, 409].includes(r.status) && detail) throw Object.assign(new HttpError(r.status, detail), { fromLogistics: true });
  if (r.status === 422) {
    const said = Array.isArray(answer?.detail) ? String(answer.detail[0]?.msg ?? '').replace(/^Value error,\s*/i, '') : '';
    throw new HttpError(400, /^[A-Z][^{}<>]{5,120}$/.test(said) && !/^(Input|String|Field|List)/.test(said) ? said : 'Something typed here is not right. Check it and try again.');
  }
  console.error(`[Logistics] ${method} ${path}: HTTP ${r.status} ${detail ?? ''}`.slice(0, 300));
  if (r.status === 503 && detail && !/key|DATABASE|config|RAZORPAY|server/i.test(detail)) throw new HttpError(503, detail);
  // Somebody has just paid: Logistics says what became of the money ("If you paid, the wallet is filled by itself").
  if (r.status === 502 && detail && /\/wallet\/recharges/.test(path)) throw new HttpError(503, detail);
  throw new HttpError(503, r.status >= 500 && changes ? UNSURE : AWAY);
}

export async function call<T = any>(method: string, path: string, o: Opts = {}): Promise<T> {
  return (await send(method, path, o)).json() as Promise<T>;
}
export async function pdf(path: string): Promise<Buffer> {
  return Buffer.from(await (await send('GET', path, { pdf: true, timeoutMs: 45_000 })).arrayBuffer());
}
export const shopPath = (clientId: string) => `/inventory/shops/${seg(clientId)}`;

/** The courier partners' own addresses carry their name, and a shop never hears which partner it is. */
export const partnerNamed = (url: string | null | undefined) => /shiprocket|ithink/i.test(url ?? '');

/**
 * Does the Logistics server we reach have the wallet and the shop screens' calls? An older one answers "Not Found", and
 * then the new screens stay hidden. Remembered for a while, so opening a page does not wait on it.
 */
let known: { ok: boolean; at: number } | null = null;
export async function hasScreens(clientId: string): Promise<boolean> {
  if (!configured()) return false;
  if (known && Date.now() - known.at < (known.ok ? 10 * 60_000 : 60_000)) return known.ok;
  try {
    await call('GET', `${shopPath(clientId)}/wallet`, { timeoutMs: 6_000 });
    known = { ok: true, at: Date.now() };
  } catch (e: any) {
    // Away for a moment after it was there: the screens stay, and say it cannot be reached.
    if (e?.statusCode === 503 && known?.ok) return true;
    known = { ok: e?.statusCode === 404 ? e.message !== 'Not Found' : false, at: Date.now() };
  }
  return known.ok;
}

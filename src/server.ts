import { CampaignsScheduler } from './jobs/campaigns.scheduler';
import { realClientIp } from './lib/cloudflare';
import { startLive } from './services/live';
import { startPosPush } from './services/pos-push';
import { startPosKeyDoctor } from './services/pos-switch/doctor';
import { startModuleConnects } from './services/client-modules/connect';
import { PhotoJobsScheduler } from './jobs/photo-jobs.scheduler';
import { PosQueueScheduler } from './jobs/pos-queue.scheduler';
import { PaymentsScheduler } from './jobs/payments.scheduler';
import { DoorWaitScheduler } from './jobs/door-wait.scheduler';
import { PhoneNoticesScheduler } from './jobs/phone-notices.scheduler';
import express from 'express'; // Restart trigger 2
// Before any route is made: nothing a user does may stop the server (lib/crashGuard.ts, lib/heavyWork.ts).
import { installCrashGuard } from './lib/crashGuard';
import { tuneSharp } from './lib/heavyWork';
installCrashGuard();
void tuneSharp();
import cors from 'cors';
import { env } from './config/env';
import { requestLogger } from './middleware/request-logger';
import superAdminDoor from './routes/super-admin-door.routes';
import websiteLeadsRoutes from './routes/website-leads.routes';
import { linkHostGate, linkPathRouter } from './routes/link-open.routes';
import { shopV1Gate } from './routes/shop-v1.gate';
import shopPublicRoutes from './routes/shop-public.routes';
import { shopHostGate } from './routes/shop-page.routes';
import mediaUploadRoutes from './routes/media-upload.routes';
import { errorHandler } from './middleware/error.middleware';

import { prisma } from './lib/prisma';
import { tenantRateLimiter } from './middleware/rate-limiter.middleware';
import { ModuleOutboxDispatcher } from './services/module-outbox';
import { CrmLinkWorker } from './services/crm-identity';
import { SnapshotScheduler } from './jobs/snapshot.scheduler';
import { SupplierCreditScheduler } from './jobs/supplier-credit.scheduler';
import { PieceBacksScheduler } from './jobs/piece-backs.scheduler';
import { HousekeepingScheduler } from './jobs/housekeeping.scheduler';
import { LogisticsStoresScheduler } from './jobs/logistics-stores.scheduler';
import { WhatsAppDayBookScheduler } from './jobs/whatsapp-daybook.scheduler';
import { OfferMirrorWorker } from './services/shopify-discounts';
import { ShopifyProductWorker } from './services/shopify-products';
import { ShopifyOrderUpdateWorker } from './services/shopify-orders';
import { adminApiFor } from './services/shopify-mapping';
import { StorefrontDispatcherService } from './services/storefront-dispatcher.service';

import cookieParser from 'cookie-parser';
import { sameSiteWrites } from './middleware/same-site-writes.middleware';
import { isWebsiteSignIn } from './lib/websiteSignIn';
import helmet from 'helmet';

const app = express();

// Render (like any PaaS) terminates TLS at a load balancer and forwards the real client
// address in X-Forwarded-For. Without this, Express reports the proxy's address as req.ip
// for every request, which quietly breaks two things: express-rate-limit buckets every
// user together, so one caller can exhaust the limit for everybody, and the audit log
// records the proxy instead of whoever actually performed the action.
//
// Exactly one hop is trusted, not `true`. Trusting all hops would let a client set its own
// X-Forwarded-For and choose the identity used for rate limiting and audit records.
if (env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}
// The visitor's own address when that hop is Cloudflare (lib/cloudflare.ts): the security log, audit and rate limits
// saw only Cloudflare edges before (20 Dec 2026).
app.use(realClientIp);

// Global Middleware
app.use(helmet()); // HTTP Security Headers

// ScaleEzy Super Admin's private, signed door. Ahead of everything a browser needs: it reads the raw body itself.
app.use('/api/internal/superadmin', superAdminDoor);
// Requests to join, signed and passed on by www.scaleezy.com's own server.
app.use('/api/internal/website', websiteLeadsRoutes);

// Short links. On go.scaleezy.com nothing else of this server is reachable; elsewhere /l/<code>.
// Ahead of CORS, cookies and body parsing: opening a link needs none of them.
app.use(linkHostGate);
app.use('/l', linkPathRouter);

// On shop.scaleezy.com this server IS the shop: the page a customer opens, with that shop's own
// link-preview tags in it, and the app's own files. Ahead of CORS and cookies, like the short-link
// host, because opening a shop needs none of them.
app.use(shopHostGate);

// Every shop's own online shop, as a shopper's browser uses it at shop.scaleezy.com/<slug>.
// Ahead of the app's CORS on purpose: this carries no cookies, so it is open to any origin -- the
// shop app today, a shop's own domain later. `credentials: false` is the whole safety of that: a
// browser will not attach anyone's session to these calls, so nothing here can act as anybody.
// POST is allowed because a customer buys here; what stops that being abused is the rate limit on
// those routes and the fact that placing an order proves nothing about who is asking.
// Shop API v1 (20 Nov 2026, PLAN-shop-api.md): the same shop routes at a fixed address for partner apps (the Boutique
// app), behind a partner app key that reaches only its own boutique's shops. Ahead of /shop so /shop/v1 is never a shop.
app.use('/shop/v1', cors({ origin: '*', credentials: false, methods: ['GET', 'POST'] }), shopV1Gate, shopPublicRoutes);
app.use('/shop', cors({ origin: '*', credentials: false, methods: ['GET', 'POST'] }), shopPublicRoutes);
// A photo on its way to our own storage. The signed link is the permission, so like the shop it carries no cookies.
app.use('/api/v1/media', mediaUploadRoutes);
// The app's own origin, and only it, may send cookies.
const appCors = cors({
  origin: (origin, callback) => {
    if (env.NODE_ENV === 'development' && (!origin || origin.startsWith('http://localhost:'))) {
      callback(null, true);
    } else {
      callback(null, env.FRONTEND_URL);
    }
  },
  credentials: true,
});
// The website's Log in page: its origin on the sign-in paths only (lib/websiteSignIn.ts).
const websiteCors = cors({ origin: true, credentials: true, methods: ['GET', 'POST'] });

/**
 * Try-On, scanned from a garment tag, is the one surface a DIFFERENT origin calls from a
 * customer's browser -- the try-on app, and in time a merchant's own storefront.
 *
 * It gets its own policy rather than being added to the one above, and the difference that
 * matters is `credentials: false`. Widening the shared policy to another origin WITH
 * credentials would let a script on that origin call every authenticated route carrying the
 * signed-in merchant's cookie. These routes read no cookie and return nothing private, so any
 * origin may call them and none may bring a session.
 *
 * CORS is not what protects this surface in any case -- a browser policy stops nothing that
 * curl can do. The rate limit and the shop's monthly allowance are the protection.
 */
const PUBLIC_TRYON_PATH = '/api/v1/public/tryon';
app.use(PUBLIC_TRYON_PATH, cors({ origin: true, credentials: false }));

// Everything else keeps the strict single-origin policy. Skipped for the path above rather
// than layered after it, because the later handler would otherwise overwrite the
// Access-Control-Allow-Origin the scoped one just set.
app.use((req, res, next) => {
  if (req.path.startsWith(PUBLIC_TRYON_PATH)) return next();
  return (isWebsiteSignIn(req) ? websiteCors : appCors)(req, res, next);
});
app.use(cookieParser());
// A change made with the login cookie must come from our own app (see the middleware).
app.use(sameSiteWrites);
// Base64-encoded garment photos (up to 3-4 per generate-catalog call) comfortably
// exceed the default 100kb JSON limit -- raise it only for this path, ahead of the
// global parser below, so every other endpoint keeps the smaller DoS-safe default.
/*
 * The two routes that accept large bodies read them only from a caller carrying a login. The body is
 * parsed before authentication runs, so without this an anonymous caller could make the server read
 * 30 MB and only then be told to sign in. Presence only -- the login itself is still checked by the
 * route as before.
 */
const carriesLogin = (req: express.Request, res: express.Response, next: express.NextFunction) =>
  (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) || req.cookies?.token
    ? next()
    : res.status(401).json({ success: false, message: 'Unauthorized: Missing session token' });

app.use('/api/v1/catalog-tryon', carriesLogin, express.json({ limit: '30mb' }));
// Shopify signs its webhooks over the RAW BYTES of the body. express.json() would parse them
// away, and a re-serialised copy has different key order and whitespace, so the signature
// would never verify again -- the single most common way a Shopify integration fails. Mounted
// ahead of the global parser for that reason, exactly like the oversized path above.
// The cap is Shopify's own maximum webhook payload; anything larger is not from them.
app.use('/api/v1/shopify/webhooks', express.raw({ type: '*/*', limit: '5mb' }));
/*
 * A catalogue file is bigger than a form post.
 *
 * express.json() defaults to 100kb, which is generous for every other endpoint here and
 * far too small for an import: the service accepts up to 2000 rows, and a realistic row is
 * a couple of hundred bytes of JSON, so a merchant with a few hundred products was refused
 * with a bare 413 before any of the importer's own, friendlier limits were reached.
 *
 * Mounted before the default below, and scoped to the import routes only, so nothing else
 * gains a larger attack surface.
 */
app.use('/api/v1/products/import', carriesLogin, express.json({ limit: '10mb' }));
// A customer file of up to 5,000 rows, sent as rows (services/customer-import).
app.use('/api/v1/customers/import', carriesLogin, express.json({ limit: '8mb' }));

// WhatsApp: a document's PDF travels inside the send request (5 MB of PDF is ~7 MB of base64),
// and the service's events are signed over their raw bytes, like Shopify's above. Both scoped to
// their own paths so nothing else gains a larger body.
app.use('/api/v1/whatsapp/send', carriesLogin, express.json({ limit: '8mb' }));
app.use('/api/v1/whatsapp/events', express.raw({ type: '*/*', limit: '1mb' }));
// ScaleEzy CRM's customer events, signed over the raw bytes like the two above (services/crm-identity).
app.use('/api/v1/webhooks/crm/events', express.raw({ type: '*/*', limit: '256kb' }));
// Razorpay signs its webhooks over the raw bytes, exactly like Shopify above. A real delivery is a few
// kilobytes; the cap keeps a stranger who has learnt the address from sending anything large.
app.use('/api/v1/payments/webhooks', express.raw({ type: '*/*', limit: '256kb' }));
// A campaign picture travels as base64 inside JSON: 15 MB of photo is about 20 MB encoded. Only for
// a signed-in caller, like the other large bodies above; the picture is checked and remade server-side.
// A whole shop's customer groups from CRM: up to 50,000 customers, a few MB.
app.use(/^\/api\/v1\/internal\/modules\/crm\/shops\/[^/]+\/groups\/projection$/, express.json({ limit: '8mb' }),
  (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) =>
    err?.type === 'entity.too.large'
      ? res.status(413).json({ success: false, message: 'That is more than 8 MB of groups. Send at most 50,000 customers at once.' })
      : next(err));

/*
 * Two more paths that carry a photograph, and one bug they shared.
 *
 * A banner and a counter try-on both travel as base64 inside JSON, so 15 MB of photo is about
 * 20 MB encoded -- and both were mounted with nothing but the 100kb default below, which every
 * real photograph exceeds. The symptom was a bare "request entity too large" with no hint of
 * which limit or why. Scoped to their own paths, like every other large body above, so nothing
 * else gains a bigger one; and each answers in words rather than with a bare 413.
 */
const tooBigIsSaidPlainly = (what: string) =>
  (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) =>
    err?.type === 'entity.too.large'
      ? res.status(413).json({ success: false, message: what })
      : next(err);

app.use('/api/v1/online-shop/banners', carriesLogin, express.json({ limit: '21mb' }),
  tooBigIsSaidPlainly('That picture is larger than 15 MB. Choose a smaller one.'));

// The shop's icon travels the same way as its banners, and was added without this -- so every
// real picture came back as a bare "request entity too large", which is the third time this
// exact mistake has been made on this file. A path that carries a photograph needs a line here.
app.use('/api/v1/online-shop/icon', carriesLogin, express.json({ limit: '21mb' }),
  tooBigIsSaidPlainly('That picture is larger than 15 MB. Choose a smaller one.'));

app.use('/api/v1/tryon', carriesLogin, express.json({ limit: '21mb' }),
  tooBigIsSaidPlainly('That photograph is larger than 15 MB. Take another one.'));

app.use(express.json());

/*
 * The NUL character (\u0000) in any text a request carries.
 *
 * Postgres refuses it in every text column and every comparison, so a search box sent "\u0000" -- or
 * a name containing one -- came back as a 500 from every search in the app, filling the console's
 * error log on demand. It has no meaning in anything a shop types; it is taken out before a route
 * sees the request.
 */
const stripNul = (value: any, depth = 0): any => {
  if (typeof value === 'string') return value.includes('\u0000') ? value.split('\u0000').join('') : value;
  if (depth > 20 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) value[i] = stripNul(value[i], depth + 1); return value; }
  for (const key of Object.keys(value)) value[key] = stripNul(value[key], depth + 1);
  return value;
};
app.use((req, _res, next) => {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) stripNul(req.body);
  if (req.query && typeof req.query === 'object') stripNul(req.query);
  next();
});

app.use(requestLogger);

// Health Check
app.get('/health', (req, res) => {
  // Which build answers: Render sets RENDER_GIT_COMMIT. Until now a deploy could only be checked by
  // behaviour, which cost an afternoon of "is it live yet" on 6 Oct 2026.
  res.status(200).json({ status: 'ok', commit: process.env.RENDER_GIT_COMMIT ?? null, ...devDatabase });
});
/*
 * A copy run on a developer's machine says which database it is on (29 Oct): one local server was
 * pointed at the live database for a test, and another session's checks signed in through it without
 * knowing. Only outside production, and only "local" or "hosted" -- never the address.
 */
const devDatabase = process.env.NODE_ENV === 'production' ? {} : (() => {
  try {
    const host = new URL(String(process.env.DATABASE_URL)).hostname;
    return { database: ['localhost', '127.0.0.1', '::1'].includes(host) ? 'local' : 'hosted' };
  } catch { return { database: 'unknown' }; }
})();

// Readiness Check
app.get('/ready', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({ status: 'ready', database: 'connected' });
  } catch (error) {
    res.status(503).json({ status: 'not_ready' });
  }
});

// Apply rate limiting to all /api routes
// Not Shopify's webhooks or a storefront's API. Shopify sends bursts from a handful of addresses and
// gives up on a store whose webhooks keep failing; every one is HMAC-verified before anything is
// read. A storefront has its own, higher limit per connection (storefront-public.routes). The
// WhatsApp Service's events come the same way -- a burst of ticks from one address, each signed.
// Razorpay's payment webhooks likewise: every shop's confirmations arrive from Razorpay's few
// addresses, and a limiter counting them together would drop one shop's payments for another's.
app.use('/api', (req, res, next) =>
  /^\/v1\/(shopify|storefront|payments\/webhooks|internal|service)\/|^\/v1\/(whatsapp\/events|webhooks\/crm\/events)$/.test(req.path) ? next() : tenantRateLimiter(req, res, next));

// Every response here is per-authenticated-user data (never a static public asset),
// and Express auto-generates an ETag on JSON bodies by default. Without an explicit
// no-store, a browser can and does reuse a cached GET response across a session
// switch on the same device -- e.g. a platform admin assuming one client's session
// after another, or any shared/kiosk browser -- silently showing one tenant's data
// under a different tenant's login. Confirmed live: this is what happened.
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

import apiRoutes from './routes/api.routes';

// Mount Routes
app.use('/api/v1', apiRoutes);
// An address no route answers: said in words, as every other answer is, never Express's own HTML page
// ("Cannot POST /api/v1/campaigns" after campaigns left Inventory, 19 Nov 2026).
app.use('/api', (_req, res) => res.status(404).json({ success: false, message: 'There is nothing at this address.' }));
// Global Error Handler (Must be last)
app.use(errorHandler);

const PORT = env.PORT;

app.listen(PORT, () => {
  console.log(`🚀 Inventory Microservice running on port ${PORT}`);
  // Every instance listens: each serves its own open screens (services/live). Not a background job.
  startLive();
  // Tell connected POS tills at once when their catalogue changes or a customer is erased (services/pos-push).
  if (startPosPush()) console.log('[pos-push] telling tills of catalogue changes and erasures.');
  // The old single-destination webhook poller is not started. It read one global
  // STOREFRONT_WEBHOOK_URL for every tenant, carried no clientId, and claimed rows before
  // checking it had somewhere to send them -- which is why all 747 of its events are stranded.
  // StorefrontDispatcherService replaces it; inventory_events stops growing from here.
  // The daily snapshot job existed but nothing ever called it, so the trend chart was fed
  // only by the old fabricating backfill.
  // A second instance pointed at the same database must serve requests without also running
  // the clock -- two dispatchers claim the same events and two schedulers write the same
  // closing snapshots. See DISABLE_BACKGROUND_JOBS in config/env.
  if (env.DISABLE_BACKGROUND_JOBS) {
    console.log('   background jobs disabled for this instance (DISABLE_BACKGROUND_JOBS)');
    // A local server working with a local Logistics: its parcels must still be sent (like PHOTO_JOBS_IN_DEV).
    if (process.env.MODULE_OUTBOX_IN_DEV === 'true') ModuleOutboxDispatcher.start(1_000);
  } else {
    SnapshotScheduler.start();
    StorefrontDispatcherService.start();
    ModuleOutboxDispatcher.start();
    // POS till keys ScaleEzy switched on mend themselves: lost, retired, on a closed or empty store (services/pos-switch/doctor).
    if (startPosKeyDoctor()) console.log('[pos-key-doctor] watching POS till keys.');
    // One-switch onboarding: tell POS and CRM about a client's modules until they answer (services/client-modules/connect).
    startModuleConnects();
    // A boutique whose Inventory was switched off keeps its CRM feed (its data is here); one dropped before that rule is
    // put back (services/client-modules reconcileCrmFeeds, 22 Dec 2026).
    void import('./services/client-modules').then(async m => { await m.reconcileCrmFeeds(); await m.reconcileBoutiquePosLinks(); }).catch(e => console.error('[modules] CRM feed / till link check failed', e?.message ?? e));
    // Every customer of a shop with CRM on gets CRM's id (waits quietly until both sides are set up).
    CrmLinkWorker.start();
    HousekeepingScheduler.start();
    // Stores of shops on Logistics, registered for courier pickup by themselves (services/logistics/stores).
    LogisticsStoresScheduler.start();
    // Suppliers on credit: deliveries past their due date become due, their pieces held (services/supplier-credit).
    SupplierCreditScheduler.start();
    // Back in stock: pieces people hearted or asked about, back from 0, for CRM's To do today (services/piece-backs).
    PieceBacksScheduler.start();
    WhatsAppDayBookScheduler.start();
    CampaignsScheduler.start();
    OfferMirrorWorker.start();
    ShopifyProductWorker.start();
    // What Shopify must be told about its orders that Logistics ships (fulfilled, tracking, delivered, paid).
    ShopifyOrderUpdateWorker.start(installation => adminApiFor(installation.id, installation.shopDomain));
  }

  /*
   * Asked separately, and outside that switch on purpose.
   *
   * DISABLE_BACKGROUND_JOBS exists because two instances must not both write the same closing
   * snapshot or claim the same storefront event -- work where running twice is the bug. Photo
   * jobs are not that shape: a job is claimed with a conditional update, so a second instance
   * either wins it or is told it changed nothing.
   *
   * It still honours the switch by default, so production behaves exactly as it did. What this
   * allows is the one case the switch cannot express: a development machine that must NOT run
   * the clock, but does need to run photo jobs for a single test shop. The worker reads both
   * PHOTO_JOBS_IN_DEV and PHOTO_JOBS_ONLY_CLIENTS and decides for itself.
   */
  PhotoJobsScheduler.start();
  PosQueueScheduler.start();
  // Same shape: safe on two servers, off on a development machine unless asked and scoped.
  PaymentsScheduler.start();
  DoorWaitScheduler.start();
  PhoneNoticesScheduler.start();
});

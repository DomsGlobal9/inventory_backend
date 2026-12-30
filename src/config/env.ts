import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

/**
 * Boot-time environment validation.
 *
 * The rule this file exists to enforce: a misconfigured deployment must fail HERE, loudly,
 * with the variable named -- never silently boot and then 500 on a user's first real action.
 *
 * Previously only 9 variables were validated. Five more were read directly through
 * process.env elsewhere in the codebase and bypassed this entirely, and the worst of them
 * was CREDENTIAL_ENCRYPTION_KEY: with it missing the service booted, passed health checks
 * and looked fine, then threw the first time anyone onboarded a client or viewed a staff
 * password. A boot failure is a five-minute fix; that is a production incident.
 *
 * Dev stays frictionless -- the strict requirements below apply only when
 * NODE_ENV=production, so nothing changes for local work.
 */

const isProd = process.env.NODE_ENV === 'production';

// A variable left blank in a hosting dashboard arrives as "" rather than undefined, which
// would fail a format check ("must be a valid URL") AND the required check, reporting the
// same missing value twice under two different reasons. Normalise blank to absent so the
// message is the single actionable one.
const optionalStr = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema.optional());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // Render (and most PaaS) inject PORT at runtime; the default is for local only.
  PORT: z.string().transform(Number).prefault('4006'),

  /**
   * Turns off the snapshot and storefront-dispatch schedulers for this process.
   *
   * Needed to run a second copy of this service against the same database -- for local UI
   * work against real data, or a one-off debugging instance. Without it that second copy
   * competes with the deployed one: two dispatchers claiming the same events, two schedulers
   * writing the same closing snapshots. Serving requests is safe to duplicate; running the
   * clock is not.
   *
   * Off by default, so a deployment that never sets it keeps both jobs.
   */
  DISABLE_BACKGROUND_JOBS: z.preprocess(
    (v) => v === 'true' || v === true,
    z.boolean().default(false)
  ),

  DATABASE_URL: z.string().url("DATABASE_URL must be a valid URL"),
  // Declared by prisma/schema.prisma as `directUrl`. Only migrations use it, so it is not
  // required to boot -- but without it `prisma migrate deploy` fails on the deploy host,
  // which is a confusing place to discover it.
  DIRECT_URL: optionalStr(z.string().url("DIRECT_URL must be a valid URL")),

  JWT_SECRET: z.string().min(1, "JWT_SECRET is required"),

  // ScaleEzy Super Admin's key for its private door (routes/super-admin-door.routes.ts). Only on the server, the same
  // value on both sides. Empty: the door is closed.
  SUPERADMIN_CONSOLE_KEY: optionalStr(z.string().min(32, "SUPERADMIN_CONSOLE_KEY must have at least 32 letters")),

  // www.scaleezy.com's key for passing on requests to join (routes/website-leads.routes.ts). The same value in the
  // website's server settings. Empty: nothing is taken in that way.
  WEBSITE_LEADS_KEY: optionalStr(z.string().min(32, "WEBSITE_LEADS_KEY must have at least 32 letters")),

  // Used for the CORS allow-list. The localhost default is correct for dev and actively
  // wrong in production: it silently rejects every request from the deployed frontend,
  // which shows up as inexplicable browser CORS errors while curl works fine.
  FRONTEND_URL: z.string().default('http://localhost:5173'),

  // The marketing website, whose Log in page may sign people in and nothing else (lib/websiteSignIn.ts).
  WEBSITE_ORIGINS: z.string().default('https://www.scaleezy.com,https://scaleezy.com'),

  // The public address for Razorpay's webhooks, e.g. https://shop.scaleezy.com -- the shop host lets
  // that one path through to the API (shopHostGate), so a branded, stable address can be pasted into
  // Razorpay once. Only used to tell a shop the webhook address (Settings -> Payments). Unset, the
  // address is built from the request that asked for it -- right when the browser reaches the API
  // directly, and wrong behind a proxy that rewrites the host, which is when to set this.
  PUBLIC_API_URL: optionalStr(z.string().url("PUBLIC_API_URL must be a valid URL")),

  // Tests only: a stand-in Razorpay on 127.0.0.1 (scripts/verify-online-payments.ts).
  RAZORPAY_API_URL: optionalStr(z.string().url("RAZORPAY_API_URL must be a valid URL")),

  AUTH_MODE: z.enum(['local', 'gateway']).default('local'),
  GATEWAY_PUBLIC_KEY_PATH: z.string().optional(),
  INVENTORY_PRIVATE_KEY_PATH: z.string().optional(),
  TRUSTED_SERVICES_KEYS: z.string().optional().transform(str => {
    if (!str) return {};
    try { return JSON.parse(str); } catch (e) { return {}; }
  }),

  // --- Try-On ------------------------------------------------------------------------
  //
  // Two services through the same gateway, each with its own key per client, pasted into the
  // console. The keys below are only the SHARED fallback used by a client who has not been
  // given one of their own -- see credential.service.ts.
  //
  // 4-View Catalog Try-On: the merchant's tool, one garment photo in, four catalogue views out.
  CATALOG_TRYON_GATEWAY_URL: z.string().url().optional(),
  CATALOG_TRYON_API_KEY: z.string().optional(),

  // Try-On: the shopper's tool, reached by scanning the QR code on a product.
  //
  // The gateway URL falls back to the catalog one because today both services live behind the
  // same gateway; it is separate so that they can be moved apart without a code change.
  SHOPPER_TRYON_GATEWAY_URL: z.string().url().optional(),
  SHOPPER_TRYON_API_KEY: z.string().optional(),

  // Where a scanned QR code sends the shopper. The product code is appended to it.
  //
  // Env rather than hardcoded because the QR is PRINTED: a tag on a garment outlives any
  // deploy, so the destination has to be changeable without reprinting every label.
  SHOPPER_TRYON_APP_URL: z.string().url().optional(),

  // Origins a scan link may carry a shopper back to, comma separated.
  //
  // The try-on page shows a Back control, and for someone who arrived from one of our pages
  // that has to return them to OUR page rather than into the try-on vendor's own storefront.
  // The way back travels in the link as ?returnUrl=.
  //
  // An allow-list rather than "whatever the caller passes", because these links get PRINTED
  // and mailed. A returnUrl accepted unchecked would make every product QR a redirector to
  // anywhere, with our domain on the front of it -- and unlike a bug in a page, a bad tag on
  // a garment cannot be rolled back.
  //
  // Defaults to FRONTEND_URL's origin, which is the common case: the shopper came from our
  // own front end. Set explicitly when a storefront lives somewhere else too.
  SHOPPER_TRYON_RETURN_ORIGINS: z.string().optional(),

  // --- previously unvalidated, read directly via process.env elsewhere ---------------

  // AES-256-GCM key for the reversible credential store (see lib/credentialEncryption.ts).
  // Exactly 32 bytes as 64 hex characters -- validated here so a truncated or non-hex
  // value is caught at boot rather than by a throw mid-onboarding.
  CREDENTIAL_ENCRYPTION_KEY: optionalStr(z.string()
    .regex(/^[0-9a-fA-F]{64}$/, "CREDENTIAL_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)")),

  // Image upload (lib/supabase.ts). It falls back to '' when unset, so uploads fail at
  // use-time rather than at boot.
  SUPABASE_URL: optionalStr(z.string().url("SUPABASE_URL must be a valid URL")),
  SUPABASE_SERVICE_ROLE_KEY: optionalStr(z.string().min(1)),
  SUPABASE_ANON_KEY: optionalStr(z.string().min(1)),

  // Our own photo storage, Garage on the Dell server (lib/mediaStorage.ts). The S3_ names are the ones its own login
  // file uses. They may be set while new photos still go to Supabase: tools/moveMedia.ts copies the old ones first.
  MEDIA_STORAGE_PROVIDER: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.enum(['supabase', 'garage']).default('supabase')),
  MEDIA_PUBLIC_URL: optionalStr(z.string().url("MEDIA_PUBLIC_URL must be the address photos open at, e.g. https://images.domsglobal.co/inventory-images").transform(u => u.replace(/\/+$/, ''))),
  // Where browsers send a photo: this backend's own address. PUBLIC_API_URL when not set.
  MEDIA_UPLOAD_BASE_URL: optionalStr(z.string().url("MEDIA_UPLOAD_BASE_URL must be this backend's address, e.g. https://inventory-api.domsglobal.co")),
  S3_ENDPOINT: optionalStr(z.string().url("S3_ENDPOINT must be the storage address, e.g. http://server-storage:3900")),
  S3_REGION: optionalStr(z.string().min(1)),
  S3_BUCKET: optionalStr(z.string().min(1)),
  S3_ACCESS_KEY_ID: optionalStr(z.string().min(1)),
  S3_SECRET_ACCESS_KEY: optionalStr(z.string().min(1)),

  // Optional by design -- both fail SAFE when unset (the service-key branch cannot match,
  // and the admin-secret endpoint refuses everything), so they are validated for shape
  // only rather than required.
  INTERNAL_SERVICE_KEY: optionalStr(z.string().min(16, "INTERNAL_SERVICE_KEY should be at least 16 characters")),
  ADMIN_SECRET: optionalStr(z.string().min(16, "ADMIN_SECRET should be at least 16 characters")),

  // Signs outbound storefront webhooks. Deliberately NOT INTERNAL_SERVICE_KEY: that secret
  // also authenticates inbound internal calls, and the previous implementation sent it to
  // every merchant as a header -- handing each of them the key that guards internal traffic.
  //
  // Optional, and fails safe when unset: deliveries are requeued with a delay and the reason
  // is written to the delivery log the merchant can see, rather than being sent unsigned or
  // silently dropped. The feature simply does not deliver until it is configured.
  STOREFRONT_SIGNING_SECRET: optionalStr(z.string().min(32, "STOREFRONT_SIGNING_SECRET should be at least 32 characters")),

  // --- Email -------------------------------------------------------------------------
  //
  // Optional, and the app is fully usable without it: every send reports whether it went, and
  // the credential screens keep their existing "share by WhatsApp / copy" fallback. Email is an
  // improvement on that, not a dependency of it -- an SMTP outage must not stop a shop adding
  // a staff member.
  EMAIL_HOST: optionalStr(z.string().min(1)),
  EMAIL_PORT: z.preprocess(
    v => (v === undefined || v === '' ? 587 : parseInt(String(v), 10)),
    z.number().int().min(1).max(65535).default(587)
  ),
  EMAIL_HOST_USER: optionalStr(z.string().min(1)),
  EMAIL_HOST_PASSWORD: optionalStr(z.string().min(1)),
  // Gmail and most providers on 587 use STARTTLS, which is `secure: false` plus an upgrade --
  // NOT `secure: true`. Setting secure on 587 produces a connection that hangs until timeout,
  // which reads like a firewall problem rather than a configuration one. Port 465 is the
  // implicit-TLS one. This flag means "use TLS at all", and the port decides which kind.
  EMAIL_USE_TLS: z.preprocess(
    v => (v === undefined || v === '' ? true : String(v).toLowerCase() === 'true'),
    z.boolean().default(true)
  ),
  // What recipients see in the From line. Falls back to EMAIL_HOST_USER.
  EMAIL_FROM_NAME: z.string().default('Scaleezy Inventory'),
  EMAIL_FROM_ADDRESS: optionalStr(z.string().email("EMAIL_FROM_ADDRESS must be a valid address")),

  // --- WhatsApp ----------------------------------------------------------------------
  //
  // The ScaleEzy WhatsApp Service (its own repo and Render service). All optional: without them
  // the WhatsApp screens say it is not set up, and every Send button falls back to opening
  // WhatsApp on the person's own device with the message typed -- exactly as before.
  /**
   * Where short links live (services/links): `https://go.scaleezy.com` in production, where the
   * whole host is short links; `http://localhost:4006/l` locally, a path on this server. Unset: no
   * short links are made (a campaign cannot use {link}), and existing ones still open at /l/<code>.
   * Set it only once the address really reaches this service, or every link sent will be dead.
   */
  LINK_BASE_URL: optionalStr(z.string().url("LINK_BASE_URL must be a valid URL, e.g. https://go.scaleezy.com")
    .refine(v => !/[?#]/.test(v) && !v.endsWith('/'), "LINK_BASE_URL must not end in / or contain ? or #")),

  /**
   * Where every shop's own online shop lives: https://shop.scaleezy.com, with each shop at
   * /<its-slug>. Unset means no shop can be opened yet, and the settings screen says so rather
   * than showing an owner an address that would not load. Like LINK_BASE_URL, set it only once
   * the address really reaches this service -- a shop's address ends up on printed QR codes.
   */
  SHOP_BASE_URL: optionalStr(z.string().url("SHOP_BASE_URL must be a valid URL, e.g. https://shop.scaleezy.com")
    .refine(v => !/[?#]/.test(v) && !v.endsWith('/'), "SHOP_BASE_URL must not end in / or contain ? or #")),

  // Notices on phones (services/phone-notices), through ScaleEzy's push service. Both empty: no phone is sent anything, and
  // the app is told so when it asks. The key is the server one (sk_...) of the product "ScaleEzy" there.
  PUSH_GATEWAY_URL: optionalStr(z.string().url("PUSH_GATEWAY_URL must be a valid URL")),
  PUSH_GATEWAY_SECRET_KEY: optionalStr(z.string().min(16, "PUSH_GATEWAY_SECRET_KEY should be at least 16 characters")),

  WHATSAPP_SERVICE_URL: optionalStr(z.string().url("WHATSAPP_SERVICE_URL must be a valid URL")),
  // This module's key, made once on the service (`npm run create-module`).
  WHATSAPP_SERVICE_KEY: optionalStr(z.string().min(16, "WHATSAPP_SERVICE_KEY should be at least 16 characters")),
  // Shared with the service; every event it posts here is signed with it.
  WHATSAPP_WEBHOOK_SECRET: optionalStr(z.string().min(16, "WHATSAPP_WEBHOOK_SECRET should be at least 16 characters")),
  // Who hears that ScaleEzy's own WhatsApp number dropped. Empty: every active console admin.
  // Comma-separated addresses: only those (a team inbox, or one address while testing). Not checked
  // here: a typo in an optional alert setting must not stop the whole backend from starting; the
  // alert skips a bad address and says so in the log.
  WHATSAPP_ALERT_EMAILS: optionalStr(z.string()),
  // The nightly Day Book job sends real messages to real owners. A development machine usually
  // points at the production database, so there it stays off unless this says otherwise.
  WHATSAPP_DAYBOOK_IN_DEV: z.preprocess((v) => v === 'true' || v === true, z.boolean().default(false)),
  // Campaigns and automatic loyalty messages go to real customers; off outside production unless this says so.
  WHATSAPP_CAMPAIGNS_IN_DEV: z.preprocess((v) => v === 'true' || v === true, z.boolean().default(false)),

  // --- Photo jobs --------------------------------------------------------------------
  //
  // Making a set of photographs spends a shop's paid generations, and a development machine
  // points at the production database -- so a laptop left running would quietly pick up real
  // shops' work, charge them for it, and strand the job the moment the laptop sleeps. Off
  // outside production unless this says otherwise.
  PHOTO_JOBS_IN_DEV: z.preprocess((v) => v === 'true' || v === true, z.boolean().default(false)),
  // And when it IS on here, which shops this instance may work for. Empty means all of them,
  // which is right in production and wrong on a laptop: set it to the test shop so a suite
  // cannot reach into a real one. Comma-separated client ids.
  PHOTO_JOBS_ONLY_CLIENTS: optionalStr(z.string()),

  // The POS event worker. Same shape as the photo-job switches above and for the same reason: a
  // development machine points at the production database, so a worker that writes sales has to
  // be asked for by name rather than assumed, and scoped to the test shop when it is on.
  POS_QUEUE_IN_DEV: z.preprocess((v) => v === 'true' || v === true, z.boolean().default(false)),
  POS_QUEUE_ONLY_CLIENTS: optionalStr(z.string()),
  /*
   * Lets a shop on Razorpay TEST keys offer "Online" at its checkout, so the whole flow can be
   * tried before Live keys arrive. Read straight from process.env in payments/account.service.
   *
   * OFF unless set, and it applies to the WHOLE deployment, not one shop: a test payment is a real
   * captured payment to the API with no money behind it, so any shop left on test keys would show
   * orders as paid, and the Day Book would count money that never came. Turn it off once a real
   * shop is selling.
   */
  PAYMENTS_ALLOW_TEST_KEYS: z.preprocess((v) => v === 'true' || v === true, z.boolean().default(false)),

  /*
   * The online-payment sweeper: lapsed stock holds, payments whose webhook never came, refunds
   * whose answer was lost. It lets go of real customers' holds and asks real shops' Razorpay
   * accounts for refunds, so a development machine -- which shares the production database -- runs
   * it only when told to, and then only for the named test shops.
   */
  PAYMENTS_SWEEP_IN_DEV: z.preprocess((v) => v === 'true' || v === true, z.boolean().default(false)),
  PAYMENTS_SWEEP_ONLY_CLIENTS: optionalStr(z.string()),
  // How many sales the worker applies at once. Three, not one, and not ten -- see tick().
  POS_QUEUE_CONCURRENCY: z.preprocess(
    (v) => (v === undefined || v === '' ? 3 : Number(v)),
    z.number().int().min(1).max(10).default(3)
  ),

  // --- Shopify -----------------------------------------------------------------------
  //
  // All optional, and the integration fails SAFE without them: the OAuth routes refuse to
  // start an install and say why, rather than redirecting a merchant to Shopify with an empty
  // client_id and letting them meet an error on Shopify's own domain.
  SHOPIFY_API_KEY: optionalStr(z.string().min(1)),
  SHOPIFY_API_SECRET: optionalStr(z.string().min(1)),

  // The public origin Shopify redirects back to, e.g. https://shopify.scaleezy.com. It must
  // match the redirect URL registered in the Shopify app EXACTLY -- Shopify compares strings,
  // not hosts. No trailing slash.
  //
  // This is env rather than derived from the request because the redirect_uri is part of the
  // OAuth signature: taking it from the Host header would let anyone who can spoof that header
  // choose where the authorization code is delivered.
  SHOPIFY_APP_URL: optionalStr(z.string().url("SHOPIFY_APP_URL must be a valid https URL")),

  // Shopify retires API versions on a fixed quarterly schedule, so this is pinned and dated
  // rather than "latest" -- an integration that silently follows the newest version breaks on
  // Shopify's timetable instead of ours.
  SHOPIFY_API_VERSION: z.string().default('2026-07'),

  // Requested at install. A merchant can grant fewer, so what was actually granted is stored
  // per installation and checked before any operation that needs one.
  SHOPIFY_SCOPES: z.string().default(
    // read_orders is what makes a shop's online sales visible here at all. Adding it means
    // every already-connected store has to approve again -- missingScopes() detects that and
    // Settings > Storefront says so. Orders are also PROTECTED CUSTOMER DATA: outside
    // development stores Shopify redacts the fields until the app is approved for that use,
    // which is a review, not a toggle, and the longest lead time in this work.
    //
    // write_discounts (which implies read_discounts) is what lets an offer written here be put on
    // the Shopify store, and read back to see whether it was changed there. Same consequence:
    // every connected store must approve again before its offers can be mirrored.
    //
    // write_merchant_managed_fulfillment_orders, write_fulfillments and write_orders (29 Oct): Logistics
    // ships Shopify orders, so Shopify is told -- fulfilled with tracking, delivery progress, and paid when
    // the courier collects cash on delivery (services/shopify-orders/updates). Same consequence again.
    'read_products,write_products,read_inventory,write_inventory,read_locations,read_publications,write_publications,read_orders,write_discounts,read_merchant_managed_fulfillment_orders,write_merchant_managed_fulfillment_orders,write_fulfillments,write_orders'
  ),

  // Submissions allowed per address per hour on the PUBLIC signup form. Deliberately low:
  // that endpoint is unauthenticated and each row costs a human's attention rather than
  // CPU. Configurable because a low ceiling is right for production but makes the endpoint
  // untestable end to end -- a suite that checks the validation rules exhausts the quota
  // before it ever reaches a valid submission. The default is the production value, so
  // omitting it stays safe.
  SIGNUP_RATE_LIMIT_MAX: z.preprocess(
    v => (v === undefined || v === '' ? 5 : parseInt(String(v), 10)),
    z.number().int().min(1, "SIGNUP_RATE_LIMIT_MAX must be at least 1").default(5)
  ),

  // The webhook dispatcher polls every 30s and falls back to a localhost URL, which in
  // production means it retries against localhost forever. Shape-checked here; the
  // production check below makes the omission explicit.
  STOREFRONT_WEBHOOK_URL: optionalStr(z.string().url("STOREFRONT_WEBHOOK_URL must be a valid URL")),
});

const _env = envSchema.superRefine((val, ctx) => {
  const require = (field: keyof typeof val, why: string) => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: why, path: [field as string] });
  };

  if (val.AUTH_MODE === 'gateway' && !val.GATEWAY_PUBLIC_KEY_PATH) {
    require('GATEWAY_PUBLIC_KEY_PATH', "required when AUTH_MODE is gateway");
  }

  // Half set, every upload would fail in front of a shop: better not to start.
  if (val.MEDIA_STORAGE_PROVIDER === 'garage') {
    for (const name of ['MEDIA_PUBLIC_URL', 'S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const) {
      if (!val[name]) require(name, 'required when MEDIA_STORAGE_PROVIDER is garage');
    }
    if (!val.MEDIA_UPLOAD_BASE_URL && !val.PUBLIC_API_URL) require('MEDIA_UPLOAD_BASE_URL', 'required when MEDIA_STORAGE_PROVIDER is garage and PUBLIC_API_URL is not set');
  }

  // Production-only requirements. Everything below boots fine without these in dev; in
  // production each one is a feature that would otherwise break in front of a user.
  if (!isProd) return;

  // 'super_secret_jwt_key_v1' was a hardcoded fallback in auth.service.ts and is committed
  // to this repository. Anyone able to read the source could forge a session token for any
  // user in any tenant, so it must never reach production -- and a short secret is barely
  // better. Refuse both rather than start and hope.
  const PUBLISHED_DEV_SECRET = 'super_secret_jwt_key_v1';
  if (val.JWT_SECRET === PUBLISHED_DEV_SECRET) {
    require('JWT_SECRET',
      "this is the development default committed to the repository -- anyone who can read the source could forge a token for any user. Generate a new one: node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\"");
  } else if (val.JWT_SECRET.length < 32) {
    require('JWT_SECRET',
      `must be at least 32 characters in production (currently ${val.JWT_SECRET.length})`);
  }

  if (!val.CREDENTIAL_ENCRYPTION_KEY) {
    require('CREDENTIAL_ENCRYPTION_KEY',
      "required in production -- client onboarding and Team & Users password viewing throw without it");
  }

  if (val.FRONTEND_URL.includes('localhost')) {
    require('FRONTEND_URL',
      "must be the deployed frontend origin in production -- the localhost default makes CORS reject every browser request");
  }

  if (!val.SUPABASE_URL || !(val.SUPABASE_SERVICE_ROLE_KEY || val.SUPABASE_ANON_KEY)) {
    require('SUPABASE_URL',
      "SUPABASE_URL plus SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ANON_KEY) are required in production -- product image upload silently fails without them");
  }

  // A short link is printed in a customer's WhatsApp for three months; it must be https and must
  // be a place of its own, not the API's address with a path on it.
  if (val.LINK_BASE_URL && !/^https:\/\/[^/]+$/.test(val.LINK_BASE_URL)) {
    require('LINK_BASE_URL', "must be https:// and a whole host in production, e.g. https://go.scaleezy.com");
  }

  if (!val.DIRECT_URL) {
    require('DIRECT_URL',
      "required in production -- prisma/schema.prisma declares directUrl, and migrations fail without it");
  }

  // Not fatal: the dispatcher simply has nowhere useful to post. Surfaced so it is a
  // decision rather than an accident.
  if (!val.STOREFRONT_WEBHOOK_URL) {
    console.warn(
      "[env] STOREFRONT_WEBHOOK_URL is not set. Inventory changes will not be pushed to a " +
      "storefront; the dispatcher stays idle rather than posting to a made-up target. Set " +
      "it if a storefront should be notified."
    );
  }
}).safeParse(process.env);

if (!_env.success) {
  console.error("\n❌ Invalid environment configuration -- refusing to start.\n");
  for (const issue of _env.error.issues) {
    console.error(`   • ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  console.error(
    "\n   These are checked at boot on purpose: a missing key here would otherwise\n" +
    "   surface as a 500 during a user's first onboarding, login or upload.\n"
  );
  process.exit(1);
}

export const env = _env.data;

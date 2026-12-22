# ScaleEzy WhatsApp Service

> Lives in the **inventory_backend** repo as `whatsapp-service/`, and is **deployed separately** (see *Where it runs*). It shares no code, settings or database with the Inventory backend.

## Where it runs (since 21 Dec 2026)

Production runs on the **Dell server in Docker, no longer on Render**: `https://whatsapp.domsglobal.co`
(Cloudflare tunnel -> `edge` nginx -> whatsapp-service -> whatsapp-engine, which has no public address).

- **Pushing does not deploy it.** Copy the changed files to `~/deployments/whatsapp` on the server, then `./up.sh up -d --build`.
  The server's own files: `~/deployments/whatsapp`, `~/deployments/edge`, `~/databases/postgres-prod` (backed up nightly, 02:30 IST).
- **Never resume the two suspended Render services.** Two engines on the same numbers get those numbers logged out.
- **Keep the engine's `DATABASE_CONNECTION_CLIENT_NAME` at `scaleezy_render`.** It is stored with each linked number; with any other
  value the engine loads none of them and the service marks them LOGGED_OUT. Keep `ENCRYPTION_KEY` unchanged too.
- The database is `postgres-prod` on the server. The old copy in Supabase is stale.
- `render.yaml` and the Render steps below are kept for reference only.

## Engine versions (22 Dec 2026)

- **`engine/Dockerfile` (production): Evolution 2.3.8** with our three patches. 2.3.8 stops numbers silently not
  receiving messages (or getting them hours late) and dropping every ~50 minutes. Still Baileys 7.0.0-rc.9.
- **`engine/Dockerfile.safe-baileys` (TEST ONLY): Evolution 2.3.8 with Baileys 7.0.2.** rc.9 has published security
  problems (one critical: message and history spoofing; also remote crashes, re-sent messages, an unchecked server
  certificate, link-preview and media requests to hosts a sender picks), all fixed in 7.0.2. Our QR and Unlink fixes
  are rewritten for it in `engine/baileys-7.0.2/`; libsignal 6 no longer logs keys (checked at build).
  Built and started on an empty database on 22 Dec: it reaches WhatsApp and shows a QR. **Not yet linked:** before it
  replaces production, link a SPARE number and test send, ticks, STOP, a door QR, Unlink. Never the ScaleEzy or a
  shop number while production runs (two engines on one number log it out).
- Not 7.1.1 to 7.2.1 (critical GHSA-gr39-hf76-ppfv). Evolution 2.4.0 (Baileys 7.2) is still a release candidate and
  needs licence activation.


One service owns every WhatsApp number ScaleEzy uses and sends through the WhatsApp engine
(Evolution API). Modules (Inventory now; CRM and Marketing later) never talk to the engine; they
call this service with their own key.

- **ScaleEzy's own number** messages ScaleEzy's clients only (logins, "your WhatsApp is
  disconnected", daily snapshots, Day Book).
- **Each client links its own number** and sends to its own customers and suppliers, on button
  press only.

Background and decisions: `SPEC.md` (this repo) and `PLAN-whatsapp.md` in the Inventory repo.

```
 Inventory ─┐                                             ┌─ ScaleEzy number
 CRM later ─┼─► whatsapp-service ──► whatsapp-engine ─────┤
            │   (this repo, service/)  (engine/, private)  └─ each shop's number
            └─◄── signed webhooks: ticks, disconnects, STOP
```

## What is in here

| Path | What |
|---|---|
| `engine/` | Our engine image: Evolution API 2.3.7 (pinned by digest) + three build-time patches: `patch-pairing.cjs` (QR linking), `patch-quiet-keys.cjs` (no keys in logs), `patch-logout.cjs` (Unlink waits for WhatsApp's answer, so the phone really drops the device). The build **fails** if a patch no longer fits. `docker-compose.local.yml` runs engine + Postgres + Redis on this PC (production has no Redis since 5 Oct 2026). |
| `service/` | The WhatsApp Service (Node 22, TypeScript, Express, Prisma/Postgres). |
| `render.yaml` | Render Blueprint for all four pieces (not deployed yet). |
| `../.github/workflows/whatsapp-ci.yml` | Every push that touches `whatsapp-service/`: typecheck, all tests, build, and build **both** Docker images. (At the repo root, where GitHub reads it.) |
| `../.github/workflows/whatsapp-upstream-watch.yml` | Weekly: opens an issue when Evolution or Baileys release something (incl. the pairing fix). |

### Service layout (`service/src`)

| Folder | Concern |
|---|---|
| `config.ts` | Every setting, checked at start (zod). Missing or malformed secret = refuses to start, naming it. |
| `engine/client.ts` | The only code that calls the engine. Classifies errors (engine down, 5xx, timeout, not connected, not on WhatsApp). |
| `accounts/` | Numbers: adopt the ScaleEzy number, link a client (QR or pairing code), disconnect, status changes + alerts. |
| `messages/` | Outbox rules (idempotency, 60 s double-click rule, PDF checks, STOP list) and the one place statuses change. |
| `worker/` | Sender (one message at a time per number, 4-9 s gaps, daily caps, retries, expiry, crash recovery), leader lock, runner. |
| `events/` | Engine webhook handler, and the module-webhook outbox (signed, retried, at-least-once). |
| `health/` | 5-minute health watch, daily canary. |
| `http/` | Routes, auth, plain-English errors. |
| `lib/` | Phone numbers, crypto, PDF check, log scrubbing. |

## API (JSON, `/v1`)

**How it works (ScaleEzy's number, shops' numbers, what customers see): [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).**
**Adding WhatsApp to another module (CRM, Marketing, Billing), step by step: [docs/USING-FROM-A-MODULE.md](docs/USING-FROM-A-MODULE.md).**

Module calls carry `x-module-key`; the platform console uses `x-admin-key`. Every error is
`{ "error": { "code", "message" } }` with a plain-English message; never a stack trace.

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/accounts/client/:clientId/link` | `{ method: 'qr' \| 'code', phone? }` → `{ status, qr?, pairingCode? }`. Never touches a connected number. |
| GET | `/v1/accounts/client/:clientId` | `{ status, phone (masked), linkedAt, lastSeenAt }` |
| POST | `/v1/accounts/client/:clientId/disconnect` | Logs the number out → `LOGGED_OUT`. |
| POST | `/v1/messages` | `{ from: 'scaleezy' \| { clientId }, to, text?, document?: { fileName, mimeType: 'application/pdf', base64 }, image?: { url }, linkPreview?, kind, reference?, idempotencyKey }` → `202 { id, status }` (`duplicate: true` when an earlier message is returned). |
| GET | `/v1/messages/:id` | Status and times (`sentAt`, `engineConfirmedAt`, `deliveredAt`, `readAt`, `failReason`, `failCode`). Own messages only. |
| GET | `/v1/capabilities` | What this service can send (pictures only when `MEDIA_URL_PREFIXES` is set). |
| POST | `/v1/numbers/check` | `{ from, to }` → `{ onWhatsApp }` (cached 7 days). |
| POST | `/engine/events/:secret` | The engine's webhook (secret compared in constant time). |
| GET | `/admin/accounts`, `/admin/accounts/verify`, `/admin/messages?status=&since=`, `/admin/canary` | Console views. No message text, full numbers masked. |
| POST | `/admin/scaleezy/link` (QR or pairing code for the ScaleEzy number), `/admin/accounts/:id/reconnect`, `/admin/canary/run`, `/admin/health-watch/run` | Console actions. |
| GET | `/health` (no detail), `/ready` (database + engine) | |

Refusals (4xx, plain English): number not linked / disconnected, invalid `to`, person replied
STOP, PDF over 5 MB or not a PDF (`%PDF-` check), a module sending as ScaleEzy without
`canSendAsScaleEzy`, a module acting for a client it may not (hook: `src/auth/allow.ts`).

### Module webhooks

Each event is `POST`ed to the module's `webhookUrl` as
`{ id, type, occurredAt, data }` with headers `x-event-id`, `x-event-type` and
`x-signature: sha256=<hex HMAC-SHA256(webhook secret, raw body)>`. Delivery is at-least-once
(3 tries: now, +10 s, +60 s, then recorded as failed): **dedupe by `id`**.

| type | when |
|---|---|
| `message.status` | a message moved forward: SENT, DELIVERED, READ, FAILED, EXPIRED (never backwards, one event per real change) |
| `account.disconnected` | a number went CONNECTED → DISCONNECTED / LOGGED_OUT (confirmed, not on a blip) |
| `account.connected`, `account.status` | other status changes |
| `contact.opted_out` | someone replied STOP |

### Ticks, and messages to yourself

`SENT` = the engine sent it; `engineConfirmedAt` = the engine's own event about it (its send
event or any WhatsApp tick) reached the service; `DELIVERED`/`READ` = the recipient's phone.
Checked on the real engine: **a message to one's own number gets no delivered tick**, and even
the server tick only arrives when the phone next syncs (minutes to hours later). So the canary,
when sent to the ScaleEzy number itself, passes once it is sent and confirmed by the engine; set
`CANARY_TO` to a second phone (spare SIM) for a real delivered check.

## Running locally

Needs Docker Desktop and Node 22 (`.nvmrc`).

```powershell
# 1. Engine + Postgres + Redis (keeps the linked ScaleEzy session: it lives in Postgres)
cd engine
copy .env.example .env.local   # fill in the three values once
docker compose -f docker-compose.local.yml --env-file .env.local up -d
# one time: the service's own databases on the same Postgres
docker exec scaleezy-whatsapp-local-db-1 psql -U evolution -d evolution -c "CREATE DATABASE whatsapp"
docker exec scaleezy-whatsapp-local-db-1 psql -U evolution -d evolution -c "CREATE DATABASE whatsapp_test"

# 2. The service (port 18081; the engine's webhook points at host.docker.internal:18081)
cd ..\service
copy .env.example .env         # fill in; ENGINE_API_KEY / ENGINE_WEBHOOK_SECRET = the engine's values
npm ci
npx prisma migrate deploy
npm run dev
```

Windows reserves port 8080: the engine is on **18080**, the service on **18081**.

### Tests

```powershell
npm run typecheck
npm test                                   # unit + resilience (needs TEST_DATABASE_URL, a *test* database; its tables are emptied)
npm run test:integration -- --no-send      # against the real local engine, sends nothing
npm run test:integration -- --skip-restart # + 3 real messages, ONLY to the ScaleEzy number itself
npm run test:integration                   # + 5 real messages (adds the restart test)
```

The resilience tests use a fake engine that misbehaves on purpose (down, 5xx, slow, not
connected), a real Postgres (cut off through a TCP proxy for the outage test), two service
instances on one database (single sender), and a module webhook that fails or never answers.

## Environment variables (service)

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | Postgres URL of the `whatsapp` database. Time limits are added automatically. |
| `ENGINE_URL` | yes | Engine address; `host:port` is fine (Render hands over `hostport`). |
| `ENGINE_API_KEY` | yes | The engine's `AUTHENTICATION_API_KEY` (that name is also accepted). |
| `ENGINE_WEBHOOK_SECRET` | yes | Secret in the engine's webhook URL (min 24 chars). |
| `ADMIN_KEY` | yes | Console key, `x-admin-key` (min 24 chars). |
| `ENCRYPTION_KEY` | yes | 32 random bytes, base64. Encrypts module webhook secrets. **Never change it once modules exist.** |
| `SCALEEZY_INSTANCE` | yes | Engine instance of the ScaleEzy number (`phase0-test` locally, `scaleezy` on Render). |
| `SCALEEZY_DAILY_CAP` | no (150) | Messages per Indian day from the ScaleEzy number. |
| `MEDIA_URL_PREFIXES` | no (empty) | Folders pictures may be sent from, comma-separated, each ending in `/` (e.g. `https://<project>.supabase.co/storage/v1/object/public/inventory-images/whatsapp-media/`). https only (plain http only to localhost outside production). Empty: pictures are refused. The worker re-checks it when sending, so removing a folder stops its waiting pictures. |
| `MESSAGE_RETENTION_DAYS` | no (30) | Finished messages are deleted after this many days (7–3650). Module events go after 7 days, number checks after 7, connection history and canary runs after 90. STOPs and messages still waiting are never deleted. |
| `PORT` | no (18081; Render sets 10000) | |
| `LOG_LEVEL` | no (info) | Logs never contain message text, documents, keys, or full numbers (last 4 digits only). |
| `WORKER_ENABLED` | no (true) | Only one instance ever sends (Postgres advisory lock), so this can stay on everywhere. |
| `SEND_GAP_MIN_MS` / `SEND_GAP_MAX_MS` | no (4000 / 9000) | Human-like gap between two messages from one number. |
| `HEALTH_WATCH_INTERVAL_MS` | no (300000) | How often every number is checked with the engine. |
| `CANARY_ENABLED` | no (false) | Daily canary on/off. |
| `CANARY_TO` | no (the ScaleEzy number) | Where the canary goes. A second phone gives a real delivered check. |
| `CANARY_HOUR_IST` | no (9) | Hour (India) after which the day's canary runs. |
| `TEST_DATABASE_URL` | tests only | A throwaway database whose name contains `test`. |

Daily caps per client number: 40/day for its first 14 days after linking, then 200 (override per
number with `Account.dailyCap`). Over the cap, messages stay queued until the next Indian day.
Queued messages older than 24 h expire ("Not sent within a day, so it was not sent late.").

## Creating a module key

```powershell
cd service
npm run module:create -- --name inventory --webhook-url https://<inventory-backend>/api/v1/whatsapp/events --can-send-as-scaleezy
# on Render (Shell tab of whatsapp-service):
node dist/scripts/create-module.js --name inventory --webhook-url https://... --can-send-as-scaleezy
```

The key (`WHATSAPP_SERVICE_KEY`) and webhook secret are printed **once**; only the key's sha256
and the encrypted secret are stored. Put both in the module's own secret settings. To replace a
leaked key: `--name inventory --rotate-key` (the old key stops working at once).

## Deploying to Render

1. **Region:** both services in `render.yaml` must be in the Inventory backend's region
   (Singapore), so they share Render's private network. Since 5 Oct 2026 there are only two:
   no Render Postgres and no Redis (see step 4).

2. Render → New → Blueprint → the inventory backend repo, **Blueprint path `whatsapp-service/render.yaml`**.
   The Inventory backend service itself ignores `whatsapp-service/**` (Build Filters), so the two deploy apart.
3. Set the `sync: false` values in the dashboard:
   - `whatsapp-service` → `ENCRYPTION_KEY`:
     `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
   - `whatsapp-service` → `DATABASE_URL` and `whatsapp-engine` → `DATABASE_CONNECTION_URI`:
     Inventory's Supabase, **session pooler** (port 5432), as the `whatsapp_svc` login, ending
     `?schema=whatsapp&connection_limit=3` and `?schema=evolution_api&connection_limit=3`:
     `postgresql://whatsapp_svc.<project>:<password>@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?schema=...`
   - `whatsapp-engine` → `WEBHOOK_GLOBAL_URL`:
     `http://<whatsapp-service internal hostname>:10000/engine/events/<ENGINE_WEBHOOK_SECRET>`
     (hostname from the service's Connect → Internal tab; the secret from the `whatsapp-shared` group).
     **URL-encode the secret** (Render's generated value can contain `/`, `+`, `=`):
     `node -e "console.log(encodeURIComponent(process.argv[1]))" '<secret>'`. Pasted raw, a `/`
     splits the path and every engine event gets 404 (messages send, but ticks never arrive).
4. One time, in Supabase's SQL editor (as postgres), create the login and its two schemas.
   Membership first: Postgres 16+ only lets you create a schema owned by a role you belong to.
   The login cannot read Inventory's tables (checked: "permission denied").
   ```sql
   create role whatsapp_svc login password '<long random password>';
   grant whatsapp_svc to postgres;
   create schema whatsapp authorization whatsapp_svc;
   create schema evolution_api authorization whatsapp_svc;
   ```
   Both services create their own tables on first start (`prisma migrate deploy`).
5. Create the module key for Inventory (above).
6. Link the ScaleEzy number (the engine is private, so this goes through the admin API):
   `npm run link:scaleezy -- --base https://<whatsapp-service>.onrender.com` with `ADMIN_KEY` set,
   opens `scaleezy-qr.html` to scan; or add `--code 91XXXXXXXXXX` for a pairing code. Then set
   `CANARY_ENABLED=true`.
7. Run the **smoke test** (below).

### Smoke test: after every deploy

```powershell
cd service
$env:ADMIN_KEY="<the service's ADMIN_KEY>"
npm run smoke -- --base https://<whatsapp-service>.onrender.com
npm run smoke -- --base https://<whatsapp-service>.onrender.com --canary   # also sends the canary
```

It checks `/health`, `/ready` (database + engine), and that every number the service believes is
CONNECTED really is connected in the engine. Exit code 0 = good. Run it after **every** deploy
of the service or the engine, and after any Render maintenance.

## Upgrading the engine, and rolling back

Every engine change goes **staging → test → production**:

1. **Staging engine**: a second private service `whatsapp-engine-staging` from the same
   `engine/` folder (Render dashboard: New → Private Service, Docker, same env group, its own
   `DATABASE_CONNECTION_URI` pointing at an `evolution_staging` database) plus a staging copy of
   the service, or point a local service at it.
2. Change `engine/Dockerfile` (new pinned tag **and** digest:
   `docker buildx imagetools inspect evoapicloud/evolution-api:<tag>`). If the build fails, the
   patch no longer fits: read `patch-pairing.cjs`, decide whether the new version still needs it.
3. On staging: link a **test** number by QR **and** by pairing code, send a text and a PDF,
   see the ticks, restart the engine, confirm it stays linked.
4. Then production (merge → Render deploys), then the smoke test.
5. **Remove the patch** when an Evolution release ships a Baileys containing the
   `companion_reg_refresh` fix (Baileys#2765, evolution PR #2727): delete `patch-pairing.cjs`
   and its two Dockerfile lines, go through steps 3-4. The weekly `upstream-watch` workflow opens
   an issue when that happens; update `.github/whatsapp-upstream-baseline.json` (repo root) once handled.

**Rollback** = the previous image: in Render, *Rollback* to the previous deploy of
`whatsapp-engine` (or revert the Dockerfile commit). Sessions live in Postgres, so a rollback
keeps every number linked. Never delete the engine's database or an instance to "fix" something:
that unlinks the number and needs a new QR scan on the phone.

## Safety rules while building and testing

- Test messages only to the ScaleEzy number itself (or a spare test SIM), spaced out.
- Never log out, delete or re-QR a linked instance. A throwaway instance to prove the QR /
  pairing-code endpoints is fine; delete it afterwards (the integration script does).
- No secrets in git: `.env*` are ignored; `.env.example` files document them.

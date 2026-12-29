-- Notices on phones (29 Dec 2026, services/phone-notices). New tables and new columns only; the server before this one never
-- reads them.
-- The app this phone receives notices in (its package name or bundle id); empty: no notices on this phone.
ALTER TABLE "app_devices" ADD COLUMN IF NOT EXISTS "push_app" TEXT;
-- The kinds of notice this person switched off.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "notices_off" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "phone_notices" (
  "id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "app" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "data" JSONB NOT NULL DEFAULT '{}',
  "audience" JSONB NOT NULL,
  "alert_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "status" TEXT NOT NULL DEFAULT 'WAITING',
  "send_after" TIMESTAMP(3) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "phones" INTEGER,
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "done_at" TIMESTAMP(3),
  CONSTRAINT "phone_notices_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "phone_notices_client_id_key_key" ON "phone_notices"("client_id", "key");
CREATE INDEX "phone_notices_status_send_after_idx" ON "phone_notices"("status", "send_after");
CREATE INDEX "phone_notices_created_at_idx" ON "phone_notices"("created_at");

-- Which bell alerts have been turned into a notice, and what the alert said then: each is told once.
CREATE TABLE "phone_notice_alerts" (
  "alert_id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "said" TEXT NOT NULL,
  "seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "phone_notice_alerts_pkey" PRIMARY KEY ("alert_id")
);
CREATE INDEX "phone_notice_alerts_seen_at_idx" ON "phone_notice_alerts"("seen_at");

ALTER TABLE "phone_notices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "phone_notice_alerts" ENABLE ROW LEVEL SECURITY;

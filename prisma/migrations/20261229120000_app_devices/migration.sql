-- The phone and tablet app (29 Dec 2026). New tables only; the server before this one never reads them.
-- A phone signed in with the app: it stays signed in by renewing, and can be signed out alone.
CREATE TABLE IF NOT EXISTS "app_devices" (
  "id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "install_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "platform" TEXT NOT NULL,
  "app_version" TEXT,
  "session_version" INTEGER NOT NULL,
  "step" INTEGER NOT NULL DEFAULT 1,
  "step_before" INTEGER,
  "stepped_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_used_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ends_at" TIMESTAMP(3) NOT NULL,
  "ended_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "app_devices_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "app_devices_client_id_user_id_idx" ON "app_devices"("client_id", "user_id");
CREATE INDEX IF NOT EXISTS "app_devices_client_id_install_id_idx" ON "app_devices"("client_id", "install_id");
CREATE INDEX IF NOT EXISTS "app_devices_last_used_at_idx" ON "app_devices"("last_used_at");

-- A change sent with an Idempotency-Key, and the answer it got: sent again, it is not made again.
CREATE TABLE IF NOT EXISTS "once_requests" (
  "client_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "status" INTEGER NOT NULL DEFAULT 0,
  "answer" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "once_requests_pkey" PRIMARY KEY ("client_id", "user_id", "key")
);
CREATE INDEX IF NOT EXISTS "once_requests_created_at_idx" ON "once_requests"("created_at");

ALTER TABLE "app_devices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "once_requests" ENABLE ROW LEVEL SECURITY;

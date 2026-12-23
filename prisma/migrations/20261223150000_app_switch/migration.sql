-- One sign-in, choose your app (23 Dec 2026, PLAN-one-login.md). Two small tables, both cleaned as they are used.
-- A one-time ticket that opens another ScaleEzy app for somebody already signed in. Only its hash is kept.
CREATE TABLE IF NOT EXISTS "sign_in_tickets" (
  "id" TEXT NOT NULL,
  "app" TEXT NOT NULL,
  "challenge" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "session_version" INTEGER NOT NULL,
  "sign_in_id" TEXT NOT NULL,
  "sign_in_until" TIMESTAMP(3) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "sign_in_tickets_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "sign_in_tickets_expires_at_idx" ON "sign_in_tickets"("expires_at");

-- Sign-ins that were signed out: every app on that device stops, other devices stay.
CREATE TABLE IF NOT EXISTS "ended_sign_ins" (
  "id" TEXT NOT NULL,
  "until" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ended_sign_ins_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ended_sign_ins_until_idx" ON "ended_sign_ins"("until");

-- Nobody reaches these through Supabase's public API: a row written there by an outsider would be a sign-in. The server owns
-- the tables, so it is not affected. (Live also locks every new table by itself; this does not rely on it.)
ALTER TABLE "sign_in_tickets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ended_sign_ins" ENABLE ROW LEVEL SECURITY;

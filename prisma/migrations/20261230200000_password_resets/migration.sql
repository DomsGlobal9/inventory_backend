-- "Forgot password" (30 Dec 2026, services/password-reset). A new table only; the server before this one never reads it.
CREATE TABLE "password_resets" (
  "id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "session_version" INTEGER NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "password_resets_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "password_resets_expires_at_idx" ON "password_resets"("expires_at");

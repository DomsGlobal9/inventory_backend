-- Shop-floor try-on kiosk (TryOn2Buy), 2 Dec 2026. New tables only: nothing existing changes, no enum value added.

CREATE TABLE IF NOT EXISTS "tryon_kiosks" (
    "client_id"  TEXT NOT NULL,
    "on"         BOOLEAN NOT NULL DEFAULT false,
    "linked_at"  TIMESTAMP(3),
    "linked_by"  TEXT,
    "updated_by" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tryon_kiosks_pkey" PRIMARY KEY ("client_id")
);

CREATE TABLE IF NOT EXISTS "tryon_kiosk_links" (
    "id"         TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "client_id"  TEXT NOT NULL,
    "user_id"    TEXT NOT NULL,
    "user_name"  TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at"    TIMESTAMP(3),
    "used_by"    TEXT,
    "confirmed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tryon_kiosk_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "tryon_kiosk_links_token_hash_key" ON "tryon_kiosk_links"("token_hash");
CREATE INDEX IF NOT EXISTS "tryon_kiosk_links_client_id_created_at_idx" ON "tryon_kiosk_links"("client_id", "created_at");

CREATE TABLE IF NOT EXISTS "tryon_kiosk_uses" (
    "client_id"  TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "product_id" TEXT,
    "colour"     TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tryon_kiosk_uses_pkey" PRIMARY KEY ("client_id", "request_id")
);
CREATE INDEX IF NOT EXISTS "tryon_kiosk_uses_client_id_created_at_idx" ON "tryon_kiosk_uses"("client_id", "created_at");

CREATE TABLE IF NOT EXISTS "tryon_kiosk_heart_days" (
    "client_id"  TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "colour"     TEXT NOT NULL DEFAULT '',
    "day"        DATE NOT NULL,
    "hearts"     INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "tryon_kiosk_heart_days_pkey" PRIMARY KEY ("client_id", "product_id", "colour", "day")
);

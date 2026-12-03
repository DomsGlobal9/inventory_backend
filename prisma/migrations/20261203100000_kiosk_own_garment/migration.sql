-- "Try your own garment" on the shop-floor kiosk (3 Dec 2026). New columns with defaults only: a server still on the
-- old code keeps working (it never names them, and its inserts get the defaults).
ALTER TABLE "tryon_kiosks" ADD COLUMN IF NOT EXISTS "own_garment" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tryon_kiosk_uses" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'piece';

-- Fitting rooms (28 Dec 2026): what a customer picked on CRM's Shop floor, opened together in Try-On by one link, and
-- what they tried on and liked there. New tables only; the server before this one never reads them.
CREATE TABLE IF NOT EXISTS "fitting_rooms" (
  "code" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "ref" TEXT NOT NULL,
  "phone" TEXT,
  "opened_at" TIMESTAMP(3),
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "fitting_rooms_pkey" PRIMARY KEY ("code")
);
CREATE UNIQUE INDEX IF NOT EXISTS "fitting_rooms_client_id_ref_key" ON "fitting_rooms"("client_id", "ref");
CREATE INDEX IF NOT EXISTS "fitting_rooms_client_id_phone_idx" ON "fitting_rooms"("client_id", "phone");
CREATE INDEX IF NOT EXISTS "fitting_rooms_expires_at_idx" ON "fitting_rooms"("expires_at");

CREATE TABLE IF NOT EXISTS "fitting_room_pieces" (
  "room_code" TEXT NOT NULL,
  "variant_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "tried_at" TIMESTAMP(3),
  "liked_at" TIMESTAMP(3),
  CONSTRAINT "fitting_room_pieces_pkey" PRIMARY KEY ("room_code", "variant_id"),
  CONSTRAINT "fitting_room_pieces_room_code_fkey" FOREIGN KEY ("room_code") REFERENCES "fitting_rooms"("code") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "fitting_rooms" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fitting_room_pieces" ENABLE ROW LEVEL SECURITY;

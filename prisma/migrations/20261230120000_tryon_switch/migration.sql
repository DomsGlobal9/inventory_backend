-- ScaleEzy can switch a shop's photo making or its customers' Try-On off and on (30 Dec 2026). The limit is kept beside
-- the switch, so switching on again brings it back. A new column only; the server before this one never reads it.
ALTER TABLE "client_service_limits" ADD COLUMN IF NOT EXISTS "switched_off" BOOLEAN NOT NULL DEFAULT false;

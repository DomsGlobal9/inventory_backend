-- 18 Dec 2026 (owner): every order the shop sends gets OUR tracking page, sent to the customer on WhatsApp by itself.
-- An online-shop order already has its page (online_shop_orders.token); an order made in the app gets a token here.
CREATE TABLE IF NOT EXISTS "order_track_links" (
  "id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "sales_order_id" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "order_track_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "order_track_links_sales_order_id_key" ON "order_track_links"("sales_order_id");
CREATE UNIQUE INDEX IF NOT EXISTS "order_track_links_token_key" ON "order_track_links"("token");
CREATE INDEX IF NOT EXISTS "order_track_links_client_id_idx" ON "order_track_links"("client_id");

-- The customer's page for this parcel (what CRM sends instead of a courier partner's link), and when the shop's
-- "on its way" WhatsApp went out (so "delivered" follows only a parcel whose customer was told it was coming).
ALTER TABLE "dispatches" ADD COLUMN IF NOT EXISTS "track_link" TEXT;
ALTER TABLE "dispatches" ADD COLUMN IF NOT EXISTS "notified_at" TIMESTAMP(3);

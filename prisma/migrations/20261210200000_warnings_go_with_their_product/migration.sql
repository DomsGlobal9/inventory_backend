-- 10 Dec 2026: a product deleted forever left its stock warnings behind, with no product to open (39 in one shop's bell).
-- The ones already left behind are closed; from now on a product's warnings go with it, whichever way it is deleted.
UPDATE "inventory_alerts" SET "is_resolved" = true, "updated_at" = now()
WHERE "variant_id" IS NULL AND "is_resolved" = false AND "type"::text IN ('LOW_STOCK', 'OUT_OF_STOCK', 'OVERSTOCK');

ALTER TABLE "inventory_alerts" DROP CONSTRAINT IF EXISTS "inventory_alerts_variant_id_fkey";
ALTER TABLE "inventory_alerts" ADD CONSTRAINT "inventory_alerts_variant_id_fkey"
  FOREIGN KEY ("variant_id") REFERENCES "inventory_product_variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

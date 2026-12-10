-- 10 Dec 2026 (the owner): a low stock warning is only for stock that CAME DOWN to the number. A saree that only ever had
-- one piece is not "low", and 124 of one shop's 125 warnings were exactly that.
-- most_stock: the most pieces of it any one store ever held. Kept by the database, whoever changes the stock.
ALTER TABLE "inventory_product_variants" ADD COLUMN IF NOT EXISTS "most_stock" INTEGER NOT NULL DEFAULT 0;
-- The shop's own number (0 = never warn). New products start with it.
ALTER TABLE "client_settings" ADD COLUMN IF NOT EXISTS "low_stock_at" INTEGER NOT NULL DEFAULT 5;

CREATE OR REPLACE FUNCTION note_most_stock() RETURNS trigger AS $$
BEGIN
  UPDATE "inventory_product_variants" SET "most_stock" = NEW."quantity" WHERE "id" = NEW."variant_id" AND "most_stock" < NEW."quantity";
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "note_most_stock" ON "inventory_stocks";
CREATE TRIGGER "note_most_stock" AFTER INSERT OR UPDATE OF "quantity" ON "inventory_stocks"
  FOR EACH ROW WHEN (NEW."quantity" > 0) EXECUTE FUNCTION note_most_stock();

-- From the stock history and what is there now.
-- Nothing a shop website or a till shows changes here, so products are not stamped "changed" for it: otherwise every website
-- would read its whole catalogue again, and every bill open on a till would be asked to check its prices.
ALTER TABLE "inventory_product_variants" DISABLE TRIGGER "catalogue_touch_upd";
UPDATE "inventory_product_variants" v SET "most_stock" = m.most
FROM (
  SELECT variant_id, MAX(q) AS most FROM (
    SELECT variant_id, GREATEST(balance_before, balance_after) AS q FROM inventory_transactions
    UNION ALL SELECT variant_id, quantity FROM inventory_stocks
  ) t GROUP BY variant_id
) m
WHERE m.variant_id = v.id AND m.most > v."most_stock";
ALTER TABLE "inventory_product_variants" ENABLE TRIGGER "catalogue_touch_upd";

-- Warnings about pieces that never had more than the number go quietly.
UPDATE "inventory_alerts" a SET "is_resolved" = true, "updated_at" = now()
FROM "inventory_product_variants" v
WHERE v.id = a.variant_id AND a.is_resolved = false AND a.type::text IN ('LOW_STOCK', 'OUT_OF_STOCK')
  AND COALESCE(a.current_quantity, 0) >= 0 AND v."most_stock" <= GREATEST(v.reorder_level, 1);

-- 18 Dec 2026 (owner, approved in the CRM chat): Back in stock. One row per person per return of a piece they saved
-- (a heart, in the shop or online) or asked to be told about, for CRM's To do today. services/piece-backs.
CREATE TABLE IF NOT EXISTS "piece_backs" (
  "id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "customer_id" TEXT,
  "product_id" TEXT NOT NULL,
  "product_code" TEXT NOT NULL,
  "colour" TEXT,
  "size" TEXT,
  "title" TEXT NOT NULL,
  "price_paise" INTEGER,
  "photo_url" TEXT,
  "store_name" TEXT,
  "left_qty" INTEGER NOT NULL DEFAULT 0,
  "wanted_how" TEXT NOT NULL,
  "wanted_at" TIMESTAMP(3) NOT NULL,
  "interest_id" TEXT,
  "try_ons" INTEGER NOT NULL DEFAULT 0,
  "back_at" TIMESTAMP(3) NOT NULL,
  "closed_at" TIMESTAMP(3),
  "closed_why" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "piece_backs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "piece_backs_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "inventory_products"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "piece_backs_open_idx" ON "piece_backs"("client_id", "product_id", "colour") WHERE "closed_at" IS NULL;
CREATE INDEX IF NOT EXISTS "piece_backs_client_id_phone_idx" ON "piece_backs"("client_id", "phone");

-- What each watched piece's free stock was at the last look, so a return (0 -> more) and a sell-out (more -> 0) are seen.
-- colour '*' is the whole product (a heart with no colour).
CREATE TABLE IF NOT EXISTS "piece_stock_seen" (
  "client_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "colour" TEXT NOT NULL,
  "free" INTEGER NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "piece_stock_seen_pkey" PRIMARY KEY ("client_id", "product_id", "colour")
);

-- CRM's feed: the whole row, slim, to CRM only (its own function: crm_slim_capture is left as it is).
CREATE OR REPLACE FUNCTION piece_backs_capture() RETURNS trigger AS $$
DECLARE
    r jsonb; cid text; action text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        cid := OLD.client_id; action := 'deleted';
        r := jsonb_build_object('id', OLD.id, 'client_id', OLD.client_id, 'phone', OLD.phone, 'customer_id', OLD.customer_id);
    ELSE
        cid := NEW.client_id; action := CASE WHEN TG_OP = 'INSERT' THEN 'created' ELSE 'updated' END;
        r := jsonb_build_object(
            'id', NEW.id, 'client_id', NEW.client_id, 'phone', NEW.phone, 'customer_id', NEW.customer_id,
            'product_id', NEW.product_id, 'product_code', NEW.product_code, 'colour', NEW.colour, 'size', NEW.size,
            'title', NEW.title, 'price_paise', NEW.price_paise, 'photo_url', NEW.photo_url, 'store_name', NEW.store_name,
            'left', NEW.left_qty, 'wanted_how', NEW.wanted_how, 'wanted_at', NEW.wanted_at, 'interest_id', NEW.interest_id,
            'try_ons', NEW.try_ons, 'back_at', NEW.back_at, 'closed_at', NEW.closed_at, 'closed_why', NEW.closed_why,
            'updated_at', NEW.updated_at);
    END IF;
    IF EXISTS (SELECT 1 FROM module_subscriptions WHERE client_id = cid AND module = 'crm') THEN
        INSERT INTO module_events (client_id, module, kind, source_table, row_id, payload)
        VALUES (cid, 'crm', 'piece_back.' || action, TG_TABLE_NAME, r->>'id', r);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS piece_backs_ins ON "piece_backs";
DROP TRIGGER IF EXISTS piece_backs_upd ON "piece_backs";
DROP TRIGGER IF EXISTS piece_backs_del ON "piece_backs";
CREATE TRIGGER piece_backs_ins AFTER INSERT ON "piece_backs" FOR EACH ROW EXECUTE FUNCTION piece_backs_capture();
CREATE TRIGGER piece_backs_upd AFTER UPDATE ON "piece_backs" FOR EACH ROW EXECUTE FUNCTION piece_backs_capture();
CREATE TRIGGER piece_backs_del AFTER DELETE ON "piece_backs" FOR EACH ROW EXECUTE FUNCTION piece_backs_capture();

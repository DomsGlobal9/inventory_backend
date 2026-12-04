-- 4 Dec 2026. Two things CRM needs from Inventory to send WhatsApp messages it owns (Inventory sends none of them):
--   1. "parcel": where a Logistics parcel has got to (out for delivery, missed, going back), so CRM can say so. A SLIM
--      row -- never the address, the customer or the Logistics payload -- and only when the status or tracking changes.
--   2. shop_bags: the online-shop bag of a SIGNED-IN shopper, saved so CRM can send one "you left this in your bag"
--      reminder to people who ticked for it. Its feed row carries no lines (CRM asks for them, priced and checked).
-- New table, new functions, new triggers only. Nothing existing changes.

CREATE TABLE IF NOT EXISTS "shop_bags" (
    "id"              TEXT NOT NULL,
    "client_id"       TEXT NOT NULL,
    "phone"           TEXT NOT NULL,
    "customer_id"     TEXT,
    "lines"           JSONB NOT NULL DEFAULT '[]',
    "line_count"      INTEGER NOT NULL DEFAULT 0,
    "remind"          BOOLEAN NOT NULL DEFAULT false,
    "remind_at"       TIMESTAMP(3),
    "remind_text"     TEXT,
    "remind_changed_at" TIMESTAMP(3),
    "lines_changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ordered_at"      TIMESTAMP(3),
    "sales_order_id"  TEXT,
    "created_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"      TIMESTAMP(3) NOT NULL,
    CONSTRAINT "shop_bags_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "shop_bags_client_id_phone_key" ON "shop_bags"("client_id", "phone");

-- CRM's slim rows. Sent to every module a shop is subscribed to except Logistics, like module_outbox_capture.
CREATE OR REPLACE FUNCTION crm_slim_capture() RETURNS trigger AS $$
DECLARE
    r      jsonb;
    cid    text;
    sub    record;
    action text;
    kind   text;
BEGIN
    IF TG_OP = 'DELETE' THEN cid := OLD.client_id; action := 'deleted';
    ELSIF TG_OP = 'INSERT' THEN cid := NEW.client_id; action := 'created';
    ELSE cid := NEW.client_id; action := 'updated';
    END IF;

    IF TG_TABLE_NAME = 'logistics_parcels' THEN
        IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
        IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.awb IS NOT DISTINCT FROM OLD.awb
           AND NEW.tracking_url IS NOT DISTINCT FROM OLD.tracking_url THEN RETURN NULL; END IF;
        kind := 'parcel';
        -- The same mapping as services/online-shop/tracking.ts FROM_LOGISTICS (the shop's own order page).
        r := jsonb_build_object(
            'id', NEW.id, 'client_id', NEW.client_id, 'sales_order_id', NEW.sales_order_id, 'dispatch_id', NEW.dispatch_id,
            'status', NEW.status,
            'stage', CASE NEW.status
                WHEN 'READY' THEN 'PACKED' WHEN 'BOOKED' THEN 'BOOKED'
                WHEN 'PICKED_UP' THEN 'ON_ITS_WAY' WHEN 'IN_TRANSIT' THEN 'ON_ITS_WAY'
                WHEN 'OUT_FOR_DELIVERY' THEN 'OUT_FOR_DELIVERY' WHEN 'FAILED_ATTEMPT' THEN 'MISSED'
                WHEN 'DELIVERED' THEN 'DELIVERED'
                WHEN 'RTO_INITIATED' THEN 'RETURNING' WHEN 'RTO_DELIVERED' THEN 'RETURNING'
                WHEN 'LOST' THEN 'PROBLEM' WHEN 'CANCELLED' THEN 'REARRANGING'
                ELSE 'PACKED' END,
            'awb', NEW.awb, 'tracking_url', NEW.tracking_url, 'last_status_at', NEW.last_status_at, 'updated_at', NEW.updated_at);
    ELSE
        kind := 'bag';
        IF TG_OP = 'DELETE' THEN
            -- Why it went: the shopper's own forget, the customer erased in Inventory, or 90 days untouched (housekeeping).
            r := jsonb_build_object('id', OLD.id, 'client_id', OLD.client_id, 'phone', OLD.phone, 'customer_id', OLD.customer_id,
                'reason', COALESCE(NULLIF(current_setting('scaleezy.bag_gone_reason', true), ''), 'FORGOTTEN'));
        ELSE
            r := jsonb_build_object(
                'id', NEW.id, 'client_id', NEW.client_id, 'customer_id', NEW.customer_id, 'phone', NEW.phone,
                'remind', NEW.remind, 'remind_at', NEW.remind_at, 'remind_changed_at', NEW.remind_changed_at, 'remind_words', NEW.remind_text,
                'line_count', NEW.line_count,
                'updated_at', NEW.lines_changed_at, 'ordered_at', NEW.ordered_at, 'sales_order_id', NEW.sales_order_id);
        END IF;
    END IF;

    FOR sub IN SELECT module FROM module_subscriptions WHERE client_id = cid AND module <> 'logistics' LOOP
        INSERT INTO module_events (client_id, module, kind, source_table, row_id, payload)
        VALUES (cid, sub.module, kind || '.' || action, TG_TABLE_NAME, r->>'id', r);
    END LOOP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS crm_parcel_ins ON "logistics_parcels";
DROP TRIGGER IF EXISTS crm_parcel_upd ON "logistics_parcels";
CREATE TRIGGER crm_parcel_ins AFTER INSERT ON "logistics_parcels" FOR EACH ROW EXECUTE FUNCTION crm_slim_capture();
CREATE TRIGGER crm_parcel_upd AFTER UPDATE ON "logistics_parcels" FOR EACH ROW EXECUTE FUNCTION crm_slim_capture();

DROP TRIGGER IF EXISTS crm_bag_ins ON "shop_bags";
DROP TRIGGER IF EXISTS crm_bag_upd ON "shop_bags";
DROP TRIGGER IF EXISTS crm_bag_del ON "shop_bags";
CREATE TRIGGER crm_bag_ins AFTER INSERT ON "shop_bags" FOR EACH ROW EXECUTE FUNCTION crm_slim_capture();
CREATE TRIGGER crm_bag_upd AFTER UPDATE ON "shop_bags" FOR EACH ROW EXECUTE FUNCTION crm_slim_capture();
CREATE TRIGGER crm_bag_del AFTER DELETE ON "shop_bags" FOR EACH ROW EXECUTE FUNCTION crm_slim_capture();

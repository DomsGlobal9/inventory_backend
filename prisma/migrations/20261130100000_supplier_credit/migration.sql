-- Suppliers on credit: sale or return (PLAN-supplier-credit.md, 30 Nov 2026). A supplier hands over pieces without
-- being paid; the shop pays only for what it sold (or lost) and gives back the rest. Its own service
-- (services/supplier-credit), used by Inventory's screens and by the boutique app. Plain text for every list of values:
-- no new database enum (the database is shared).

ALTER TABLE "suppliers" ADD COLUMN IF NOT EXISTS "buying_terms" TEXT NOT NULL DEFAULT 'PREPAID';
ALTER TABLE "suppliers" ADD COLUMN IF NOT EXISTS "credit_days" INTEGER NOT NULL DEFAULT 90;

-- One credit delivery (CR-000001): OPEN, DUE (due date passed, pieces left), TO_PAY (nothing left, money owed),
-- SETTLED (nothing left, nothing owed) or CANCELLED.
CREATE TABLE IF NOT EXISTS "consignments" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "location_id" TEXT NOT NULL,
    "challan_no" TEXT,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "due_at" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "hold_on_due" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "request_id" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settled_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    CONSTRAINT "consignments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "consignments_client_id_number_key" ON "consignments"("client_id", "number");
CREATE UNIQUE INDEX IF NOT EXISTS "consignments_client_id_request_id_key" ON "consignments"("client_id", "request_id");
CREATE INDEX IF NOT EXISTS "consignments_client_id_status_due_at_idx" ON "consignments"("client_id", "status", "due_at");
CREATE INDEX IF NOT EXISTS "consignments_supplier_id_idx" ON "consignments"("supplier_id");

-- Per item of a delivery, in the item's base unit (pieces, or centimetres for cloth): in, and how many were sold or
-- used, given back, bought out, lost or damaged. Left = in - all of those. The agreed price is per unit (per metre).
CREATE TABLE IF NOT EXISTS "consignment_lines" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "consignment_id" TEXT NOT NULL,
    "variant_id" TEXT NOT NULL,
    "qty_in" INTEGER NOT NULL,
    "qty_sold" INTEGER NOT NULL DEFAULT 0,
    "qty_back" INTEGER NOT NULL DEFAULT 0,
    "qty_bought" INTEGER NOT NULL DEFAULT 0,
    "qty_lost" INTEGER NOT NULL DEFAULT 0,
    "agreed_price_paise" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "consignment_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "consignment_lines_consignment_id_fkey" FOREIGN KEY ("consignment_id") REFERENCES "consignments"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "consignment_lines_consignment_id_variant_id_key" ON "consignment_lines"("consignment_id", "variant_id");
CREATE INDEX IF NOT EXISTS "consignment_lines_client_id_variant_id_idx" ON "consignment_lines"("client_id", "variant_id");

-- Everything that happened, one row each. amount_paise is what it adds to (or takes off) what the shop owes.
-- transaction_id is the stock-ledger row it came from. Not unique: one count can both find lost pieces and flag extra
-- ones on the same line. A retried movement cannot count twice anyway: its whole transaction is undone first.
CREATE TABLE IF NOT EXISTS "consignment_events" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "consignment_id" TEXT NOT NULL,
    "line_id" TEXT,
    "variant_id" TEXT,
    "kind" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "amount_paise" INTEGER NOT NULL DEFAULT 0,
    "reversed_qty" INTEGER NOT NULL DEFAULT 0,
    "sales_order_id" TEXT,
    "order_number" TEXT,
    "customer_id" TEXT,
    "customer_name" TEXT,
    "channel" TEXT,
    "sale_price_paise" INTEGER,
    "dispatch_id" TEXT,
    "sales_return_id" TEXT,
    "transaction_id" TEXT,
    "location_id" TEXT,
    "note" TEXT,
    "actor_name" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "consignment_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "consignment_events_consignment_id_fkey" FOREIGN KEY ("consignment_id") REFERENCES "consignments"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "consignment_events_transaction_id_idx" ON "consignment_events"("transaction_id");
CREATE INDEX IF NOT EXISTS "consignment_events_client_id_created_at_id_idx" ON "consignment_events"("client_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "consignment_events_consignment_id_idx" ON "consignment_events"("consignment_id");
CREATE INDEX IF NOT EXISTS "consignment_events_client_id_customer_id_idx" ON "consignment_events"("client_id", "customer_id");
CREATE INDEX IF NOT EXISTS "consignment_events_variant_id_kind_idx" ON "consignment_events"("variant_id", "kind");

-- Money paid to the supplier against a delivery (part or full).
CREATE TABLE IF NOT EXISTS "consignment_payments" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "consignment_id" TEXT NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "method" TEXT,
    "reference" TEXT,
    "paid_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supplier_invoice_no" TEXT,
    "gst_paise" INTEGER,
    "note" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "consignment_payments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "consignment_payments_consignment_id_fkey" FOREIGN KEY ("consignment_id") REFERENCES "consignments"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "consignment_payments_consignment_id_idx" ON "consignment_payments"("consignment_id");

-- Pieces kept off sale once a delivery is past its due date (counted in inventory_stocks.reserved_qty), per store.
CREATE TABLE IF NOT EXISTS "consignment_holds" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "line_id" TEXT NOT NULL,
    "location_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    CONSTRAINT "consignment_holds_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "consignment_holds_line_id_location_id_key" ON "consignment_holds"("line_id", "location_id");

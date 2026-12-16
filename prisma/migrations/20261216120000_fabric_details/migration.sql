-- Fabric details for boutique items (16 Dec 2026): the sort of a kind, and the details of a fabric. JSON, nullable.
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "kind_type" JSONB;
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "fabric_details" JSONB;

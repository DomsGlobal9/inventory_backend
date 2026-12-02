-- What a fabric can be used for (garment + section + part), moved from CRM-B to Inventory, 2 Dec 2026. New table only.
CREATE TABLE IF NOT EXISTS "fabric_uses" (
    "id"         TEXT NOT NULL,
    "client_id"  TEXT NOT NULL,
    "variant_id" TEXT NOT NULL,
    "garment"    TEXT NOT NULL,
    "section"    TEXT NOT NULL DEFAULT '',
    "slot"       TEXT NOT NULL DEFAULT '',
    "image_urls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fabric_uses_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "fabric_uses_variant_id_garment_section_slot_key" ON "fabric_uses"("variant_id", "garment", "section", "slot");
CREATE INDEX IF NOT EXISTS "fabric_uses_client_id_garment_section_slot_idx" ON "fabric_uses"("client_id", "garment", "section", "slot");
DO $$ BEGIN
  ALTER TABLE "fabric_uses" ADD CONSTRAINT "fabric_uses_variant_id_fkey" FOREIGN KEY ("variant_id") REFERENCES "inventory_product_variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

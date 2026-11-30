-- More about a product (30 Nov 2026, owner: "occasion, wedding-type saree and those things, while adding a product and in
-- settings"): what saree and ethnic-wear shops tag (Nykaa Fashion, Pothys filter by occasion, fabric, work, pattern,
-- blouse; describe border and pallu apart). Plain text columns and catalogue types -- no enum (the database is shared).
-- WEAVE is shown as "Saree type" (Kanchipuram, Banarasi...): kept apart from Fabric (what it is made of) and
-- Craft / work (what was done to it), so no name sits in two lists.
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "occasions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "weave" TEXT;
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "pattern" TEXT;
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "border" TEXT;
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "blouse" TEXT;

-- The lists, in the Default template (new shops get them) and for every shop that already has its catalogue lists.
WITH defaults(type, value, label, sort_order) AS (VALUES
  ('OCCASION', 'WEDDING', 'Wedding', 10),
  ('OCCASION', 'BRIDAL', 'Bridal', 20),
  ('OCCASION', 'FESTIVE', 'Festive', 30),
  ('OCCASION', 'PARTY_WEAR', 'Party wear', 40),
  ('OCCASION', 'DAILY_WEAR', 'Daily wear', 50),
  ('OCCASION', 'OFFICE_WEAR', 'Office wear', 60),
  ('OCCASION', 'CASUAL', 'Casual', 70),
  ('WEAVE', 'KANCHIPURAM', 'Kanchipuram', 10),
  ('WEAVE', 'BANARASI', 'Banarasi', 20),
  ('WEAVE', 'POCHAMPALLY', 'Pochampally', 30),
  ('WEAVE', 'GADWAL', 'Gadwal', 40),
  ('WEAVE', 'UPPADA', 'Uppada', 50),
  ('WEAVE', 'VENKATAGIRI', 'Venkatagiri', 60),
  ('WEAVE', 'NARAYANPET', 'Narayanpet', 70),
  ('WEAVE', 'DHARMAVARAM', 'Dharmavaram', 80),
  ('WEAVE', 'MANGALAGIRI', 'Mangalagiri', 90),
  ('WEAVE', 'CHANDERI', 'Chanderi', 100),
  ('WEAVE', 'MAHESHWARI', 'Maheshwari', 110),
  ('WEAVE', 'PAITHANI', 'Paithani', 120),
  ('WEAVE', 'PATOLA', 'Patola', 130),
  ('PATTERN', 'FLORAL', 'Floral', 10),
  ('PATTERN', 'PAISLEY', 'Paisley', 20),
  ('PATTERN', 'BUTTA', 'Butta', 30),
  ('PATTERN', 'CHECKS', 'Checks', 40),
  ('PATTERN', 'STRIPES', 'Stripes', 50),
  ('PATTERN', 'GEOMETRIC', 'Geometric', 60),
  ('PATTERN', 'TEMPLE_MOTIFS', 'Temple motifs', 70),
  ('PATTERN', 'ABSTRACT', 'Abstract', 80),
  ('BORDER', 'ZARI_BORDER', 'Zari border', 10),
  ('BORDER', 'TEMPLE_BORDER', 'Temple border', 20),
  ('BORDER', 'CONTRAST_BORDER', 'Contrast border', 30),
  ('BORDER', 'SELF_BORDER', 'Self border', 40),
  ('BORDER', 'EMBROIDERED_BORDER', 'Embroidered border', 50),
  ('BORDER', 'NO_BORDER', 'No border', 60),
  ('BLOUSE', 'BLOUSE_PIECE_INCLUDED', 'Blouse piece included', 10),
  ('BLOUSE', 'STITCHED_BLOUSE_INCLUDED', 'Stitched blouse included', 20),
  ('BLOUSE', 'NO_BLOUSE', 'No blouse', 30)
)
INSERT INTO "catalog_template_items" ("id", "template_id", "type", "value", "label", "sort_order", "created_at", "updated_at")
SELECT gen_random_uuid()::text, t."id", d.type, d.value, d.label, d.sort_order, now(), now()
FROM defaults d CROSS JOIN "catalog_templates" t
WHERE t."name" = 'Default' AND NOT EXISTS (
  SELECT 1 FROM "catalog_template_items" x WHERE x."template_id" = t."id" AND x."type" = d.type AND x."value" = d.value AND x."category" IS NULL
);

WITH defaults(type, value, label, sort_order) AS (VALUES
  ('OCCASION', 'WEDDING', 'Wedding', 10),
  ('OCCASION', 'BRIDAL', 'Bridal', 20),
  ('OCCASION', 'FESTIVE', 'Festive', 30),
  ('OCCASION', 'PARTY_WEAR', 'Party wear', 40),
  ('OCCASION', 'DAILY_WEAR', 'Daily wear', 50),
  ('OCCASION', 'OFFICE_WEAR', 'Office wear', 60),
  ('OCCASION', 'CASUAL', 'Casual', 70),
  ('WEAVE', 'KANCHIPURAM', 'Kanchipuram', 10),
  ('WEAVE', 'BANARASI', 'Banarasi', 20),
  ('WEAVE', 'POCHAMPALLY', 'Pochampally', 30),
  ('WEAVE', 'GADWAL', 'Gadwal', 40),
  ('WEAVE', 'UPPADA', 'Uppada', 50),
  ('WEAVE', 'VENKATAGIRI', 'Venkatagiri', 60),
  ('WEAVE', 'NARAYANPET', 'Narayanpet', 70),
  ('WEAVE', 'DHARMAVARAM', 'Dharmavaram', 80),
  ('WEAVE', 'MANGALAGIRI', 'Mangalagiri', 90),
  ('WEAVE', 'CHANDERI', 'Chanderi', 100),
  ('WEAVE', 'MAHESHWARI', 'Maheshwari', 110),
  ('WEAVE', 'PAITHANI', 'Paithani', 120),
  ('WEAVE', 'PATOLA', 'Patola', 130),
  ('PATTERN', 'FLORAL', 'Floral', 10),
  ('PATTERN', 'PAISLEY', 'Paisley', 20),
  ('PATTERN', 'BUTTA', 'Butta', 30),
  ('PATTERN', 'CHECKS', 'Checks', 40),
  ('PATTERN', 'STRIPES', 'Stripes', 50),
  ('PATTERN', 'GEOMETRIC', 'Geometric', 60),
  ('PATTERN', 'TEMPLE_MOTIFS', 'Temple motifs', 70),
  ('PATTERN', 'ABSTRACT', 'Abstract', 80),
  ('BORDER', 'ZARI_BORDER', 'Zari border', 10),
  ('BORDER', 'TEMPLE_BORDER', 'Temple border', 20),
  ('BORDER', 'CONTRAST_BORDER', 'Contrast border', 30),
  ('BORDER', 'SELF_BORDER', 'Self border', 40),
  ('BORDER', 'EMBROIDERED_BORDER', 'Embroidered border', 50),
  ('BORDER', 'NO_BORDER', 'No border', 60),
  ('BLOUSE', 'BLOUSE_PIECE_INCLUDED', 'Blouse piece included', 10),
  ('BLOUSE', 'STITCHED_BLOUSE_INCLUDED', 'Stitched blouse included', 20),
  ('BLOUSE', 'NO_BLOUSE', 'No blouse', 30)
), shops AS (SELECT DISTINCT "client_id" FROM "client_catalog_items")
INSERT INTO "client_catalog_items" ("id", "client_id", "type", "value", "label", "sort_order", "is_system", "is_active", "created_at", "updated_at")
SELECT gen_random_uuid()::text, s."client_id", d.type, d.value, d.label, d.sort_order, true, true, now(), now()
FROM defaults d CROSS JOIN shops s
WHERE NOT EXISTS (
  SELECT 1 FROM "client_catalog_items" x WHERE x."client_id" = s."client_id" AND x."type" = d.type AND x."value" = d.value AND x."category" IS NULL
);

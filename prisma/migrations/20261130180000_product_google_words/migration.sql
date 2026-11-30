-- On Google, the owner's own words (PLAN-seo.md part 2, 30 Nov 2026). All optional: empty means the title and
-- description are made from the product's details (services/online-shop/seo.ts). Plain columns, no enum (shared DB).
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "seo_title" TEXT;
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "seo_description" TEXT;
ALTER TABLE "inventory_products" ADD COLUMN IF NOT EXISTS "search_words" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- 15 Dec 2026: where a heart was saved. SHOP = from a swing tag scanned in the shop (the try-on page), ONLINE = on the
-- online shop or a try-on opened from it. Null for hearts saved before this column existed.
ALTER TABLE "shop_product_views" ADD COLUMN IF NOT EXISTS "liked_from" TEXT;

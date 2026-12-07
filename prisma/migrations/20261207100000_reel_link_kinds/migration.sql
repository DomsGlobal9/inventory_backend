-- 7 Dec 2026. A reel link can be "everything of one kind" (e.g. Occasion = Wedding, Craft = Kalamkari) instead of
-- hand-picked pieces: it keeps the rule, and the page works out the pieces each time it is opened. The kinds are the
-- shop's own lists in Settings -> Catalogue. Three nullable columns; nothing existing changes.
ALTER TABLE "reel_links" ADD COLUMN IF NOT EXISTS "kind_type" TEXT;
ALTER TABLE "reel_links" ADD COLUMN IF NOT EXISTS "kind_value" TEXT;
ALTER TABLE "reel_links" ADD COLUMN IF NOT EXISTS "kind_label" TEXT;

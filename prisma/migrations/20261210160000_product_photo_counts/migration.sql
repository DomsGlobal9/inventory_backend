-- 10 Dec 2026. Runs that made only a saree's product photos (no model) are counted and shown to ScaleEzy, though they are
-- not held to a shop's limit. Two counters beside the others; nothing existing changes.
ALTER TABLE "tryon_usage" ADD COLUMN IF NOT EXISTS "shots_completed" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "tryon_usage" ADD COLUMN IF NOT EXISTS "shots_failed" INTEGER NOT NULL DEFAULT 0;

-- The few made before today, from the jobs themselves.
INSERT INTO "tryon_usage" ("id", "client_id", "service", "day", "shots_completed", "shots_failed", "updated_at")
SELECT gen_random_uuid()::text, "client_id", 'CATALOG_TRYON', to_char(("finished_at" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'),
       count(*) FILTER (WHERE "status"::text = 'DONE'), count(*) FILTER (WHERE "status"::text = 'FAILED'), now()
FROM "photo_jobs"
WHERE "kind"::text = 'SHOTS' AND "status"::text IN ('DONE', 'FAILED') AND "finished_at" IS NOT NULL
GROUP BY 2, 4
ON CONFLICT ("client_id", "service", "day") DO UPDATE
SET "shots_completed" = EXCLUDED."shots_completed", "shots_failed" = EXCLUDED."shots_failed";

-- What was on when ScaleEzy switched a client off, so switching it on brings back exactly that and nothing else.
CREATE TABLE IF NOT EXISTS "client_pauses" (
  "client_id" TEXT NOT NULL PRIMARY KEY,
  "people" TEXT[] NOT NULL DEFAULT '{}',
  "connections" JSONB NOT NULL DEFAULT '[]',
  "shop_was_open" BOOLEAN NOT NULL DEFAULT false,
  "paused_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

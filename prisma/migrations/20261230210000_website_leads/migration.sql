-- Requests from www.scaleezy.com: where they are, which page they came from, what else they asked for, and the number of
-- the form, so that the same form sent twice is one lead.
ALTER TABLE "signup_leads" ADD COLUMN IF NOT EXISTS "also_wants" TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE "signup_leads" ADD COLUMN IF NOT EXISTS "address" TEXT;
ALTER TABLE "signup_leads" ADD COLUMN IF NOT EXISTS "source" TEXT;
ALTER TABLE "signup_leads" ADD COLUMN IF NOT EXISTS "request_id" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "signup_leads_request_id_key" ON "signup_leads"("request_id");

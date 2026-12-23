-- 23 Dec 2026: the apps a shop asks for on the public sign-up form, and what it sells. Both optional, so code that
-- does not know them yet keeps working while this deploys.
ALTER TABLE "signup_leads" ADD COLUMN IF NOT EXISTS "modules" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "signup_leads" ADD COLUMN IF NOT EXISTS "sells" TEXT;

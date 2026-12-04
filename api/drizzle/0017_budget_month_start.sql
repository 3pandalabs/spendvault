-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0017, research batch): the user's budget month start
-- (src/lib/insights/period.ts). calendar (default, nothing changes) | day + 1..28 | payday.
-- The new alert kinds (subscription_price_up, duplicate_charge) and the challenge_365
-- saving rule kind need no schema change (kind columns are plain text).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "month_start_kind" text DEFAULT 'calendar' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "month_start_day" smallint;

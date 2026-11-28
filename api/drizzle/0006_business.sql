-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start
-- (IF NOT EXISTS everywhere, constraints behind DO $$ guards). Mirrors
-- src/db/schema.ts (0006: business mode, Schedule C lines, accountant access).
--
-- Business mode is a user setting; markers live on transactions:
--   biz_use = 'business' | 'personal' | 'split' | NULL (unmarked, the default)
--   biz_pct = business share 1..99 for 'split' (NULL otherwise)
--   schedule_c_line = per-transaction override (lib/business/scheduleC.ts key or 'none'); NULL = rule, else category default
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "business_mode" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "business_name" text;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "biz_use" text;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "biz_pct" smallint;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "schedule_c_line" text;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_biz_use_check') THEN
    ALTER TABLE "transactions" ADD CONSTRAINT "transactions_biz_use_check"
      CHECK ("biz_use" IS NULL OR "biz_use" IN ('business','personal','split'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_biz_pct_check') THEN
    ALTER TABLE "transactions" ADD CONSTRAINT "transactions_biz_pct_check"
      CHECK ("biz_pct" IS NULL OR ("biz_pct" BETWEEN 1 AND 99));
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "transactions_user_biz" ON "transactions" ("user_id","posted_on") WHERE "biz_use" IN ('business','split');--> statement-breakpoint
-- "Merchant X is always business / personal / 60% business" (and optionally its Schedule C line).
-- Applied at read time: a transaction's own marker wins, so future statements are marked with no ingest change.
CREATE TABLE IF NOT EXISTS "business_rules" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "merchant" text NOT NULL,
  "biz_use" text NOT NULL CHECK ("biz_use" IN ('business','personal','split')),
  "biz_pct" smallint CHECK ("biz_pct" IS NULL OR ("biz_pct" BETWEEN 1 AND 99)),
  "schedule_c_line" text,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "business_rules_user_merchant" ON "business_rules" ("user_id","merchant");--> statement-breakpoint
-- Read-only accountant access to an owner's business-marked data. Token stored as sha256.
CREATE TABLE IF NOT EXISTS "accountant_grants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "email" text NOT NULL,
  "token_hash" text NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "accountant_user_id" uuid REFERENCES "users"("id") ON DELETE cascade,
  "accepted_at" timestamptz,
  "revoked_at" timestamptz,
  "last_access_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accountant_grants_owner" ON "accountant_grants" ("owner_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accountant_grants_accountant" ON "accountant_grants" ("accountant_user_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "accountant_grants_token" ON "accountant_grants" ("token_hash");

-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0009: balances from linked accounts for net worth).
--
-- balance = the provider's latest balance in major units, PROVIDER SIGN
-- CONVENTION (Stripe FC: positive = money owed TO the account holder, negative =
-- owed BY them, so a card with debt is negative). lib/insights/networth.ts turns
-- it into an asset / liability. balance_as_of = when the institution calculated
-- it. balance_requested_at = the last time WE asked the provider for a paid
-- refresh (weekly sweep + manual button share it; it is the cost guard).
-- institution_name = the provider's institution name, for banks the registry
-- (lib/institutions.ts) doesn't know (Robinhood, Fidelity...).
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "institution_name" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "balance" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "balance_as_of" timestamptz;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "balance_refresh_status" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "balance_requested_at" timestamptz;--> statement-breakpoint
-- Backfill: linked accounts saved before 0009 (institution "unknown" for banks outside the registry).
UPDATE "accounts" a SET "institution_name" = left(bc."institution_name", 200)
FROM "bank_connections" bc
WHERE a."bank_connection_id" = bc."id" AND a."institution_name" IS NULL AND bc."institution_name" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accounts_provider_account" ON "accounts" ("user_id","provider_account_id") WHERE "provider_account_id" IS NOT NULL;

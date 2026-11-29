-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start
-- (IF NOT EXISTS everywhere, constraints behind DO $$ guards). Mirrors
-- src/db/schema.ts (0008: optional bank linking, provider-neutral; Teller first).
--
-- Shipped dark: nothing writes these tables unless BANK_LINKING is pilot/on.
-- access_token_enc = AES-256-GCM with DATA_KEY (lib/crypto.ts), key_version for
-- a future rotation. Never returned by any route, never logged.
CREATE TABLE IF NOT EXISTS "bank_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "provider" text NOT NULL CHECK ("provider" IN ('teller','plaid','stripe')),
  "provider_item_id" text NOT NULL,
  "provider_user_id" text,
  "institution_id" text,
  "institution_name" text,
  "access_token_enc" bytea,
  "key_version" smallint DEFAULT 1 NOT NULL,
  "status" text DEFAULT 'active' NOT NULL CHECK ("status" IN ('active','reauth','revoked','error')),
  "cursor" text,
  "last_synced_at" timestamptz,
  "error" text,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bank_connections_provider_item" ON "bank_connections" ("provider","provider_item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bank_connections_user" ON "bank_connections" ("user_id");--> statement-breakpoint
-- Which provider account an accounts row is (an account already known from statements is reused).
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "bank_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "provider_account_id" text;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounts_bank_connection_fk') THEN
    ALTER TABLE "accounts" ADD CONSTRAINT "accounts_bank_connection_fk"
      FOREIGN KEY ("bank_connection_id") REFERENCES "bank_connections"("id") ON DELETE set null;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accounts_bank_connection" ON "accounts" ("bank_connection_id") WHERE "bank_connection_id" IS NOT NULL;--> statement-breakpoint
-- Bank rows: source_kind = 'bank' (no CHECK on source_kind exists), provider_txn_id = the provider's id.
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "provider_txn_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "transactions_user_provider_txn" ON "transactions" ("user_id","provider_txn_id") WHERE "provider_txn_id" IS NOT NULL;--> statement-breakpoint
-- Webhook idempotency (like stripe_events): one row per provider event id.
CREATE TABLE IF NOT EXISTS "bank_events" (
  "id" text PRIMARY KEY NOT NULL,
  "provider" text NOT NULL,
  "type" text NOT NULL,
  "connection_id" uuid,
  "created_at" timestamptz DEFAULT now() NOT NULL
);

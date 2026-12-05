-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0025): card rewards step 1 (lib/insights/cardRewards.ts, cardCatalog.ts).
-- One profile per credit-card account, only ever written by the user (PUT /cards/:accountId/rewards).
-- catalog_key = a static catalog card (rates follow the catalog; the columns are a snapshot) or null = custom.
-- Numbered after 0024 (journal `when` 1796500021000): drizzle skips any migration whose `when` is below the last one applied.
CREATE TABLE IF NOT EXISTS "card_reward_profiles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
  "catalog_key" text,
  "reward_unit" text DEFAULT 'cashback' NOT NULL,
  "base_rate" numeric(6, 2) NOT NULL,
  "category_rates" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "point_value_cents" numeric(6, 2) DEFAULT '1' NOT NULL,
  "annual_fee" numeric(10, 2),
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "card_reward_profiles_account" ON "card_reward_profiles" ("account_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "card_reward_profiles_user" ON "card_reward_profiles" ("user_id");

-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0026, card batch 2: closing dates, utilization threshold,
-- interest, sign-up bonus tracker). The new alert kinds (card_closing_soon,
-- card_utilization_high, card_bonus_deadline) need no schema change (kind is plain text).
--
-- users.card_util_threshold: utilization alert threshold in percent; NULL = off. Default 30.
-- accounts.apr: purchase APR the user typed in (percent). documents.purchase_apr: the APR the
-- rules parser read from a card statement. card_bonuses: one user-entered sign-up bonus per card.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "card_util_threshold" smallint DEFAULT 30;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "apr" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "purchase_apr" numeric(5, 2);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "card_bonuses" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE cascade,
  "description" text NOT NULL,
  "spend_target" numeric(14, 2) NOT NULL,
  "start_date" date NOT NULL,
  "deadline" date NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "card_bonuses_account" ON "card_bonuses" ("account_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "card_bonuses_user" ON "card_bonuses" ("user_id");

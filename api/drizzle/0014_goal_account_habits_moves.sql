-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0014, PennyVault batch 3A: goal account, habit
-- rule logs, detected-move decisions). Math in src/lib/insights/savingRules.ts
-- + detectedMoves.ts. SpendVault never moves money; detection is read-only.
--
-- Goal account (one per goal; NULL account_label = no account). url is https only
-- (checked in the route), never fetched. account_linked_account_id = one of the
-- user's accounts; account_since = the user's day it was set / relinked.
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "account_label" text;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "account_institution" text;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "account_url" text;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "account_linked_account_id" uuid;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "account_since" date;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "savings_goals" ADD CONSTRAINT "savings_goals_account_linked_account_id_fk"
    FOREIGN KEY ("account_linked_account_id") REFERENCES "accounts"("id") ON DELETE set null;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
-- habit rules: "I did it" taps per rule per date.
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "max_per_day" smallint;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "saving_rule_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "rule_id" uuid NOT NULL REFERENCES "saving_rules"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "logged_on" date NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "saving_rule_logs_rule_day" ON "saving_rule_logs" ("rule_id", "logged_on");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "saving_rule_logs_user" ON "saving_rule_logs" ("user_id");--> statement-breakpoint
-- Detected moves: each candidate is decided once (confirmed → a goal contribution
-- with source 'detected'; dismissed → nothing else). transaction_ids keeps the
-- rows it used so they never form another candidate.
CREATE TABLE IF NOT EXISTS "detected_move_decisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "goal_id" uuid NOT NULL REFERENCES "savings_goals"("id") ON DELETE cascade,
  "move_id" text NOT NULL,
  "decision" text NOT NULL,
  "amount" numeric(14,2) NOT NULL,
  "transaction_ids" text[] NOT NULL,
  "contribution_id" uuid REFERENCES "goal_contributions"("id") ON DELETE set null,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "detected_move_decisions_user_move" ON "detected_move_decisions" ("user_id", "move_id");

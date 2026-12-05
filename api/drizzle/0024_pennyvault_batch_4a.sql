-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0024, PennyVault batch 4A). Math in
-- src/lib/insights/savingRules.ts (pause ranges, applyWeeklyCap, skippedReason),
-- goalKinds.ts and paydaySplit.ts. SpendVault never moves money.
--
-- Safety settings + payday split (per user; every number is the user's).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "weekly_move_cap" numeric(14,2);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "rules_paused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "rules_pause_ranges" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "low_balance_floor" numeric(14,2);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "floor_account_id" uuid;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "users" ADD CONSTRAINT "users_floor_account_id_fk"
    FOREIGN KEY ("floor_account_id") REFERENCES "accounts"("id") ON DELETE set null;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "payday_split" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- Saving rules: round_up multiplier; pause ranges (a paused day earns nothing).
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "multiplier" smallint;--> statement-breakpoint
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "paused_ranges" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- Rules already paused count as paused from today (what they earned before stays).
-- The code never leaves an inactive rule without an open range, so a re-run matches nothing.
UPDATE "saving_rules" SET "paused_ranges" = jsonb_build_array(jsonb_build_object('from', current_date::text, 'to', null))
  WHERE "active" = false AND "paused_ranges" = '[]'::jsonb;--> statement-breakpoint
-- Goal kinds: standard (default, every existing goal) | maybuy | bill.
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "item" text;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "decide_by" date;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "decision" text;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "decided_at" timestamptz;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "recurrence_every" text;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "recurrence_days" smallint;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "due_day" smallint;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "due_anchor" date;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "cycle_started_at" timestamptz;--> statement-breakpoint
-- Bill fund cycles: one row per "I paid it".
CREATE TABLE IF NOT EXISTS "goal_cycles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "goal_id" uuid NOT NULL REFERENCES "savings_goals"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "started_at" timestamptz NOT NULL,
  "ended_at" timestamptz NOT NULL,
  "due_on" date NOT NULL,
  "saved" numeric(14,2) NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "goal_cycles_goal" ON "goal_cycles" ("goal_id", "ended_at");

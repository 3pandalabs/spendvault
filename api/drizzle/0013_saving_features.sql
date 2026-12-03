-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0013: more saving rule kinds, goal pace fields,
-- streak freezes, the PennyVault weekly nudge). Math in
-- src/lib/insights/savingRules.ts + goals.ts. SpendVault never moves money.
--
-- saving_rules: new kinds schedule | round_up | challenge_52 | percent_of_purchase
-- | spend_less | cancelled_subscription | refund (kind stays free text).
--   cadence:  schedule week|biweek|month; spend_less week|month
--   round_to: round_up 1|2|5
--   reverse:  challenge_52 counts down (52 → 1)
--   baseline: spend_less user baseline per period (NULL = average of the 3 periods before starts_on)
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "cadence" text;--> statement-breakpoint
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "round_to" integer;--> statement-breakpoint
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "reverse" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "baseline" numeric(14,2);--> statement-breakpoint
-- Goals: an emoji and a template label for the UI (no behaviour).
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "emoji" text;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "template" text;--> statement-breakpoint
-- Streak freezes: one per user per calendar month (the user's month); week_start = the Monday it covers.
CREATE TABLE IF NOT EXISTS "streak_freezes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "month" text NOT NULL,
  "week_start" date NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "streak_freezes_user_month" ON "streak_freezes" ("user_id", "month");--> statement-breakpoint
-- PennyVault weekly nudge: opt-in; last_pennyvault_nudge = the week's Monday last claimed.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pennyvault_nudge" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_pennyvault_nudge" text;

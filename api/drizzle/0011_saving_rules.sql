-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0011: saving rules, PennyVault stage 1).
--
-- A saving rule turns the user's own spending into a tally owed to one of
-- their savings goals. SpendVault never moves money: the user moves it in
-- their bank and "settles", which records a goal contribution with
-- source = 'rules'. Math lives in src/lib/insights/savingRules.ts.
--   kind per_purchase: amount = dollars per matching spend debit
--   kind payday:       amount = percent (1..50) of each income credit >= min_amount
--   starts_on: only transactions on/after this day count (the day it was created).
CREATE TABLE IF NOT EXISTS "saving_rules" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "goal_id" uuid NOT NULL REFERENCES "savings_goals"("id") ON DELETE cascade,
  "kind" text NOT NULL,
  "match" text,
  "category" text,
  "min_amount" numeric(14,2),
  "amount" numeric(14,2) NOT NULL,
  "active" boolean DEFAULT true NOT NULL,
  "starts_on" date NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "saving_rules_user" ON "saving_rules" ("user_id");--> statement-breakpoint
-- 'rules' = recorded by POST /saving-rules/settle; null = logged by hand.
ALTER TABLE "goal_contributions" ADD COLUMN IF NOT EXISTS "source" text;

-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0015: PennyVault web push, shared household goals,
-- friend challenges, habit coach usage). SpendVault never moves money.
--
-- Web push: opt-in flag + its own weekly / daily claim columns (lib/push/*).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pennyvault_push" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_push_weekly" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_push_streak" text;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "push_subscriptions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "endpoint" text NOT NULL,
  "p256dh" text NOT NULL,
  "auth" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "push_subscriptions_endpoint" ON "push_subscriptions" ("endpoint");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "push_subscriptions_user" ON "push_subscriptions" ("user_id");--> statement-breakpoint
-- Shared goals: the owner opts a goal in; household members may add contributions
-- (source = 'member', contributor_id = that member; user_id stays the goal owner).
ALTER TABLE "savings_goals" ADD COLUMN IF NOT EXISTS "shared" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "goal_contributions" ADD COLUMN IF NOT EXISTS "contributor_id" uuid REFERENCES "users"("id") ON DELETE set null;--> statement-breakpoint
-- Friend challenges: progress shown to others is a percent only (computed at read time).
CREATE TABLE IF NOT EXISTS "challenges" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "kind" text NOT NULL,
  "target" integer NOT NULL,
  "starts_on" date NOT NULL,
  "ends_on" date NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "challenges_owner" ON "challenges" ("owner_id");--> statement-breakpoint
-- One row per invite / member. user_id is NULL until the invitee joins; token_hash = sha256 of the join token.
CREATE TABLE IF NOT EXISTS "challenge_members" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "challenge_id" uuid NOT NULL REFERENCES "challenges"("id") ON DELETE cascade,
  "user_id" uuid REFERENCES "users"("id") ON DELETE cascade,
  "status" text DEFAULT 'invited' NOT NULL,
  "invited_email" text,
  "token_hash" text,
  "goal_id" uuid REFERENCES "savings_goals"("id") ON DELETE set null,
  "joined_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "challenge_members_challenge" ON "challenge_members" ("challenge_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "challenge_members_user" ON "challenge_members" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "challenge_members_challenge_user" ON "challenge_members" ("challenge_id", "user_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "challenge_members_token" ON "challenge_members" ("token_hash");--> statement-breakpoint
-- Habit coach shares ask_usage (tokens only, never text); feature = 'ask' | 'coach'.
ALTER TABLE "ask_usage" ADD COLUMN IF NOT EXISTS "feature" text DEFAULT 'ask' NOT NULL;

-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0023: PennyVault batch 4B: state store, weekly streak,
-- win-back repairs, earned freezes, accountability partner, friend streaks,
-- reminder timing). SpendVault never moves money; nothing here stores an amount
-- that another person can see.
--
-- Reminder timing: last visit + the local date of the last daily reminder push.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_active_at" timestamptz;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_push_reminder" text;--> statement-breakpoint
-- Generic PennyVault UI state (validated JSON, ≤ 16 KB, optimistic version).
CREATE TABLE IF NOT EXISTS "pennyvault_state" (
  "user_id" uuid PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "doc" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "version" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
-- Streak freezes: source monthly (0013) | earned (milestones) | repair (win-back).
-- Only monthly freezes are one per month; a daily repair covers one day.
ALTER TABLE "streak_freezes" ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE "streak_freezes" ADD COLUMN IF NOT EXISTS "streak" text;--> statement-breakpoint
ALTER TABLE "streak_freezes" ADD COLUMN IF NOT EXISTS "day" date;--> statement-breakpoint
DROP INDEX IF EXISTS "streak_freezes_user_month";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "streak_freezes_user_month_monthly" ON "streak_freezes" ("user_id", "month") WHERE "source" = 'monthly';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "streak_freezes_user" ON "streak_freezes" ("user_id");--> statement-breakpoint
-- A streak break the server saw (opens the 48 h repair window). missed = day or week Monday.
CREATE TABLE IF NOT EXISTS "pennyvault_streak_breaks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "streak" text NOT NULL,
  "missed" text NOT NULL,
  "previous_length" integer NOT NULL,
  "broken_at" timestamptz DEFAULT now() NOT NULL,
  "repaired_at" timestamptz,
  "partner_notified_at" timestamptz
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pennyvault_streak_breaks_unique" ON "pennyvault_streak_breaks" ("user_id", "streak", "missed");--> statement-breakpoint
-- Server-verified milestone tiers (each may grant one earned freeze, cap 3 held).
CREATE TABLE IF NOT EXISTS "pennyvault_milestones" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "tier" text NOT NULL,
  "granted_freeze" boolean DEFAULT false NOT NULL,
  "reached_at" timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY ("user_id", "tier")
);--> statement-breakpoint
-- Accountability partner: at most one row (pending or active) per user.
CREATE TABLE IF NOT EXISTS "pennyvault_partners" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "email" text NOT NULL,
  "partner_user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "status" text DEFAULT 'invited' NOT NULL,
  "token_hash" text,
  "expires_at" timestamptz,
  "accepted_at" timestamptz,
  "last_paused_notice" text,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pennyvault_partners_user" ON "pennyvault_partners" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pennyvault_partners_token" ON "pennyvault_partners" ("token_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pennyvault_partners_partner" ON "pennyvault_partners" ("partner_user_id");--> statement-breakpoint
-- Friend streaks: invite (friend_id NULL) → active pair. ≤ 5 per user (checked in code).
CREATE TABLE IF NOT EXISTS "pennyvault_friends" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "inviter_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "friend_id" uuid REFERENCES "users"("id") ON DELETE cascade,
  "invited_email" text NOT NULL,
  "status" text DEFAULT 'invited' NOT NULL,
  "token_hash" text,
  "expires_at" timestamptz,
  "accepted_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pennyvault_friends_inviter" ON "pennyvault_friends" ("inviter_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pennyvault_friends_friend" ON "pennyvault_friends" ("friend_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pennyvault_friends_token" ON "pennyvault_friends" ("token_hash");

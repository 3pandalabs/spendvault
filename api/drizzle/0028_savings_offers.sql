-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0028, savings offers; ROUTES.md "Savings offers").
--
-- Ops-managed catalog of savings accounts (high-yield savings now; money market
-- accounts and CDs later). Filled by PUT /ops/savings-offers; ships EMPTY (no
-- seeds: rates go stale fast and every row must carry a dated APY). No user data.
CREATE TABLE IF NOT EXISTS "savings_offers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "slug" text NOT NULL,
  "kind" text NOT NULL CHECK ("kind" IN ('hysa','money_market','cd')),
  "provider" text NOT NULL,
  "product" text NOT NULL,
  "apy" numeric(6, 3) NOT NULL CHECK ("apy" > 0 AND "apy" <= 25),
  "apy_as_of" date NOT NULL,
  "min_deposit" numeric(12, 2) DEFAULT 0 NOT NULL,
  "monthly_fee" numeric(8, 2) DEFAULT 0 NOT NULL,
  "currency" text DEFAULT 'USD' NOT NULL,
  "insurer" text CHECK ("insurer" IN ('fdic','ncua')),
  "term_months" integer CHECK ("term_months" BETWEEN 1 AND 120),
  "provider_url" text NOT NULL,
  "affiliate_url" text,
  "network" text DEFAULT 'none' NOT NULL,
  "disclosure" boolean DEFAULT true NOT NULL,
  "active" boolean DEFAULT true NOT NULL,
  "notes" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "savings_offers_slug" ON "savings_offers" ("slug");

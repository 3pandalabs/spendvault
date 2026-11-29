-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start
-- (IF NOT EXISTS everywhere, constraints behind DO $$ guards, seeds ON CONFLICT DO NOTHING).
-- Mirrors src/db/schema.ts (0007: Better deals; lib/deals/*, routes/deals.ts, DEALS_ENABLED).
--
-- users.deals_hidden: the user turned the Better deals feature off in Settings.
-- users.deals_zip:    optional US ZIP for regional offers; NULL = nationwide offers only.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "deals_hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "deals_zip" text;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_deals_zip_check') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_deals_zip_check" CHECK ("deals_zip" IS NULL OR "deals_zip" ~ '^[0-9]{5}$');
  END IF;
END $$;--> statement-breakpoint
-- Offer catalog, managed by ops (PUT /ops/deals/offers). zips NULL = nationwide;
-- otherwise 5-digit ZIPs or 3-digit prefixes ("100" = 100xx).
-- affiliate_url may contain {click_id}, replaced by the random click id (the only thing partners get).
CREATE TABLE IF NOT EXISTS "deal_offers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "slug" text NOT NULL,
  "category" text NOT NULL CHECK ("category" IN ('internet','mobile','energy','gas','insurance','streaming')),
  "provider" text NOT NULL,
  "plan" text NOT NULL,
  "monthly_price" numeric(10,2) NOT NULL CHECK ("monthly_price" >= 0),
  "currency" text DEFAULT 'USD' NOT NULL,
  "zips" text[],
  "provider_url" text NOT NULL,
  "affiliate_url" text,
  "network" text DEFAULT 'none' NOT NULL CHECK ("network" IN ('impact','awin','cj','direct','none')),
  "disclosure" boolean DEFAULT true NOT NULL,
  "active" boolean DEFAULT true NOT NULL,
  "price_as_of" date NOT NULL,
  "notes" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "deal_offers_slug" ON "deal_offers" ("slug");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deal_offers_active_category" ON "deal_offers" ("category") WHERE "active";--> statement-breakpoint
-- Outbound clicks: counts only. id is the random click id; no amount, merchant or ZIP is stored or sent.
CREATE TABLE IF NOT EXISTS "deal_clicks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "offer_id" uuid NOT NULL REFERENCES "deal_offers"("id") ON DELETE cascade,
  "user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "created_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deal_clicks_offer_time" ON "deal_clicks" ("offer_id","created_at");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "deal_dismissals" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "offer_id" uuid NOT NULL REFERENCES "deal_offers"("id") ON DELETE cascade,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY ("user_id","offer_id")
);--> statement-breakpoint
-- Seed: nationwide prepaid mobile plans, plain provider links (no affiliate program approved yet).
-- Prices read from each provider's public plans page on 2026-11-28; promos expire, so re-check before turning deals on.
INSERT INTO "deal_offers" ("slug","category","provider","plan","monthly_price","provider_url","network","price_as_of","notes") VALUES
  ('visible-visible','mobile','Visible','Visible (unlimited data, Verizon network)',25.00,'https://www.visible.com/plans','none','2026-11-28','Listed $25/mo, taxes and fees included.'),
  ('visible-visible-plus','mobile','Visible','Visible+ (unlimited data, Verizon network)',35.00,'https://www.visible.com/plans','none','2026-11-28','Listed $35/mo, taxes and fees included.'),
  ('us-mobile-unlimited-premium','mobile','US Mobile','Unlimited Premium (billed yearly, $390/yr)',32.50,'https://www.usmobile.com/plans','none','2026-11-28','Regular price $32.50/mo on yearly billing; per line.'),
  ('mint-unlimited-intro','mobile','Mint Mobile','Unlimited (new customers, $45 for 3 months upfront)',15.00,'https://www.mintmobile.com/plans/','none','2026-11-28','New-customer price for the first term only; taxes and fees extra; full price after.')
ON CONFLICT ("slug") DO NOTHING;

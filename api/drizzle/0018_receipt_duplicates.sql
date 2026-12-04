-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0018): content duplicates of receipts (lib/receipts/duplicates.ts).
-- duplicate_of = the older receipt this one looks like (same date + total, merchant not compared);
-- duplicate_kept = the user chose "keep both", never flag it again. Existing rows are untouched.
ALTER TABLE "receipts" ADD COLUMN IF NOT EXISTS "duplicate_of" uuid REFERENCES "receipts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "receipts" ADD COLUMN IF NOT EXISTS "duplicate_kept" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "receipts_user_purchased" ON "receipts" ("user_id", "purchased_on");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "receipts_duplicate_of" ON "receipts" ("duplicate_of") WHERE "duplicate_of" IS NOT NULL;

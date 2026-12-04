-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0019): item keys for "Could this be cheaper?" (lib/receipts/itemKey.ts, compare.ts).
-- canonical_name = generic product name from the AI read ("bananas, organic"); size_value + size_unit = the size of
-- ONE unit ("2" + "lb"). Existing rows stay null and fall back to the deterministic normalizer (never re-read).
ALTER TABLE "receipt_items" ADD COLUMN IF NOT EXISTS "canonical_name" text;--> statement-breakpoint
ALTER TABLE "receipt_items" ADD COLUMN IF NOT EXISTS "size_value" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "receipt_items" ADD COLUMN IF NOT EXISTS "size_unit" text;

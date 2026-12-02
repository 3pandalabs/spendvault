-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0012: pending bank transactions).
--
-- pending = a linked-bank row (source_kind 'bank') the bank still shows as
-- pending. It is listed on Transactions (marked "Pending") but left out of
-- every spend view until it posts; when the same provider transaction posts,
-- lib/bank/db.ts updates the SAME row in place and sets pending = false.
-- Every other source kind is always false.
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "pending" boolean NOT NULL DEFAULT false;

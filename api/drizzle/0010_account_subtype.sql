-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0010: the provider's account sub-type).
--
-- subtype = the provider's own sub-type for a linked account, lowercase
-- ("checking", "savings", ...). Null = unknown (statement-only accounts, and
-- linked accounts until their next sync fills it in). The idle-cash tip
-- (lib/insights/savings.ts) only looks at accounts whose subtype is "checking".
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "subtype" text;

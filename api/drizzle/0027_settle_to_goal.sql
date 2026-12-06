-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0027, settle saving rules to another goal).
--
-- goal_contributions.settles_goal_id: for a `rules` contribution recorded by
-- POST /saving-rules/settle with `toGoalId`, the goal whose owed it settled
-- (the contribution itself sits on the target goal). NULL = it settles its own
-- goal_id (every row before 0027). No foreign key on purpose: if the source goal
-- is deleted the id must keep pointing away from the target, or the move would
-- start lowering the target's owed.
ALTER TABLE "goal_contributions" ADD COLUMN IF NOT EXISTS "settles_goal_id" uuid;

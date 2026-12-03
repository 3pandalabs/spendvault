// Shared goals (0015, opt-in): a goal owner shares a goal with their household.
// Members see ONLY name, emoji, target, target date, progress and contributions
// (amount, date, which member): never rules, transactions or notes. Access is
// checked against CURRENT membership on every read, so leaving removes it at
// once. Logs ids only.
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import { goalContributions, savingsGoals, users } from "../../db/schema.js";
import { notFound } from "../errors.js";
import { goalProgress } from "../insights/goals.js";
import { num, toDbAmount } from "../money.js";
import { membersOf, membershipOf } from "./db.js";

const MAX_CONTRIBUTIONS_SHOWN = 50;

export type HouseholdGoal = {
  id: string;
  owner: { userId: string; displayName: string; isMe: boolean };
  name: string;
  emoji: string | null;
  targetAmount: number;
  targetDate: string | null;
  currency: string;
  progress: ReturnType<typeof goalProgress>;
  contributions: Array<{ id: string; amount: number; contributedOn: string; member: { userId: string; displayName: string } | null }>;
};

/** Every shared goal of the caller's household (their own included). [] outside a household. */
export async function householdGoals(userId: string, today: string): Promise<HouseholdGoal[]> {
  const m = await membershipOf(userId);
  if (!m) return [];
  const members = await membersOf(m.householdId);
  const memberIds = members.map((x) => x.userId);
  if (!memberIds.includes(userId)) return [];
  const goals = await db
    .select()
    .from(savingsGoals)
    .where(and(inArray(savingsGoals.userId, memberIds), eq(savingsGoals.shared, true)))
    .orderBy(savingsGoals.createdAt);
  if (!goals.length) return [];
  const contribs = await db
    .select({ id: goalContributions.id, goalId: goalContributions.goalId, userId: goalContributions.userId, amount: goalContributions.amount, contributedOn: goalContributions.contributedOn, source: goalContributions.source, contributorId: goalContributions.contributorId })
    .from(goalContributions)
    .where(and(inArray(goalContributions.goalId, goals.map((g) => g.id)), inArray(goalContributions.userId, memberIds)))
    .orderBy(desc(goalContributions.contributedOn), desc(goalContributions.createdAt));
  // Names: current members, plus anyone who contributed and has since left.
  const names = new Map(members.map((x) => [x.userId, x.displayName]));
  const missing = [...new Set(contribs.map((c) => c.contributorId).filter((id): id is string => Boolean(id) && !names.has(id!)))];
  if (missing.length) for (const u of await db.select({ id: users.id, displayName: users.displayName }).from(users).where(inArray(users.id, missing))) names.set(u.id, u.displayName);

  return goals.map((g) => {
    const mine = contribs.filter((c) => c.goalId === g.id && c.userId === g.userId);
    const input = { targetAmount: num(g.targetAmount), targetDate: g.targetDate, contributions: mine.map((c) => ({ amount: num(c.amount), contributedOn: c.contributedOn })) };
    return {
      id: g.id,
      owner: { userId: g.userId, displayName: names.get(g.userId) ?? "Member", isMe: g.userId === userId },
      name: g.name,
      emoji: g.emoji ?? null,
      targetAmount: num(g.targetAmount),
      targetDate: g.targetDate,
      currency: g.currency,
      progress: goalProgress(input, today),
      contributions: mine.slice(0, MAX_CONTRIBUTIONS_SHOWN).map((c) => {
        const who = c.source === "member" ? c.contributorId : c.userId;
        return { id: c.id, amount: num(c.amount), contributedOn: c.contributedOn, member: who ? { userId: who, displayName: names.get(who) ?? "Former member" } : null };
      }),
    };
  });
}

/** One shared goal the caller can see, else 404. */
export async function householdGoal(userId: string, goalId: string, today: string): Promise<HouseholdGoal> {
  const g = (await householdGoals(userId, today)).find((x) => x.id === goalId);
  if (!g) throw notFound();
  return g;
}

/**
 * A member adds to a shared goal: stored on the OWNER's goal (user_id = owner,
 * so the owner's own reads see it) with source 'member' + contributor_id.
 */
export async function addMemberContribution(userId: string, goalId: string, today: string, c: { amount: number; date: string; note: string | null }): Promise<HouseholdGoal> {
  const g = await householdGoal(userId, goalId, today); // access check (404)
  const own = g.owner.userId === userId;
  await db.insert(goalContributions).values({
    goalId: g.id,
    userId: g.owner.userId,
    amount: toDbAmount(c.amount),
    contributedOn: c.date,
    note: c.note,
    source: own ? null : "member",
    contributorId: own ? null : userId,
  });
  return householdGoal(userId, goalId, today);
}

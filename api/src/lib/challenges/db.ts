// Friend challenges (0015) DB side. Progress is computed at read time from each
// member's OWN data (their user id, currency and time zone) and reduced to an
// integer percent + done before it leaves this module. Logs ids/counts only.
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { challengeMembers, challenges, savingsGoals, users } from "../../db/schema.js";
import { randomToken, sha256Hex } from "../crypto.js";
import { conflict, DomainError, invalid, notFound } from "../errors.js";
import { normalizeEmail } from "../household/invite.js";
import { sendMail } from "../mailer.js";
import { loadGoals, loadNoSpendDays, loadSavingRuleHits } from "../toolsDb.js";
import { todayFor } from "../userTime.js";
import {
  CHALLENGE_JOIN_URL,
  CHALLENGE_MAX_OWNED,
  challengeInviteMail,
  challengeProgress,
  challengeStatus,
  checkDates,
  INVITES_PER_DAY,
  validTarget,
  type ChallengeKind,
} from "./rules.js";

type ChallengeRow = typeof challenges.$inferSelect;
type MemberRow = typeof challengeMembers.$inferSelect;
type UserBits = { id: string; email: string; displayName: string; baseCurrency: string; timezone: string | null };

const DAY_MS = 24 * 3_600_000;

/** The copyable join link for a raw token (the same link the invite email carries). */
export const joinUrlFor = (token: string) => `${CHALLENGE_JOIN_URL}?t=${encodeURIComponent(token)}`;

// In-process invite budget: ≤ 20 invite emails per user per rolling 24 h.
const inviteLog = new Map<string, number[]>();
function takeInviteBudget(userId: string, n: number, now = Date.now()): boolean {
  if (n === 0) return true;
  const recent = (inviteLog.get(userId) ?? []).filter((t) => now - t < DAY_MS);
  if (recent.length + n > INVITES_PER_DAY) {
    inviteLog.set(userId, recent);
    return false;
  }
  inviteLog.set(userId, [...recent, ...Array.from({ length: n }, () => now)]);
  if (inviteLog.size > 10_000) for (const [k, v] of inviteLog) if (!v.some((t) => now - t < DAY_MS)) inviteLog.delete(k);
  return true;
}
/** Tests only. */
export const resetInviteBudget = () => inviteLog.clear();

async function userBits(ids: readonly string[]): Promise<Map<string, UserBits>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: users.id, email: users.email, displayName: users.displayName, baseCurrency: users.baseCurrency, timezone: users.timezone })
    .from(users)
    .where(and(inArray(users.id, [...ids]), isNull(users.deletedAt)));
  return new Map(rows.map((r) => [r.id, r]));
}

async function ownGoal(userId: string, goalId: string | undefined, kind: ChallengeKind): Promise<string | null> {
  if (kind !== "goal_percent") return null;
  if (!goalId) throw invalid("goal_required");
  const [g] = await db.select({ id: savingsGoals.id }).from(savingsGoals).where(and(eq(savingsGoals.id, goalId), eq(savingsGoals.userId, userId))).limit(1);
  if (!g) throw notFound();
  return g.id;
}

/** The raw value for one member: days / hits / goal percent, from THEIR data only. */
async function memberValue(c: ChallengeRow, m: MemberRow, u: UserBits): Promise<number> {
  const today = todayFor(u);
  if (today < c.startsOn) return 0;
  switch (c.kind as ChallengeKind) {
    case "no_spend_days":
      return loadNoSpendDays(u.id, u.baseCurrency, today, c.startsOn, c.endsOn);
    case "rule_hits":
      return (await loadSavingRuleHits(u.id, u.baseCurrency, today, c.startsOn, c.endsOn)).items.length;
    case "goal_percent": {
      if (!m.goalId) return 0;
      const g = (await loadGoals(u.id, today)).find((x) => x.id === m.goalId);
      return g ? g.progress.progress * 100 : 0;
    }
  }
  return 0;
}

/**
 * The `Challenge` shape (ROUTES.md) for `viewerId`, who must be a joined member.
 * `joinUrls` (member row id → link) is passed only right after create: tokens are
 * stored hashed, so every later read has `joinUrl: null`.
 */
async function challengeView(c: ChallengeRow, viewerId: string, joinUrls?: ReadonlyMap<string, string>) {
  const rows = await db.select().from(challengeMembers).where(eq(challengeMembers.challengeId, c.id)).orderBy(challengeMembers.createdAt);
  const joined = rows.filter((r) => r.status === "joined" && r.userId);
  const invited = rows.filter((r) => r.status === "invited");
  const people = await userBits(joined.map((r) => r.userId!));
  const viewer = people.get(viewerId);
  const members = [];
  for (const r of joined) {
    const u = people.get(r.userId!);
    if (!u) continue;
    const { percent, done } = challengeProgress(await memberValue(c, r, u), c.target);
    // ONLY these fields leave: no amounts, merchants, categories, rules or goal names.
    members.push({ memberId: r.id, displayName: u.displayName, isMe: u.id === viewerId, isOwner: u.id === c.ownerId, percent, done });
  }
  const isOwner = c.ownerId === viewerId;
  return {
    id: c.id,
    name: c.name,
    kind: c.kind as ChallengeKind,
    target: c.target,
    startsOn: c.startsOn,
    endsOn: c.endsOn,
    isOwner,
    status: challengeStatus(c.startsOn, c.endsOn, viewer ? todayFor(viewer) : todayFor({})),
    members,
    invitedCount: invited.length,
    invites: isOwner ? invited.map((r) => ({ memberId: r.id, email: r.invitedEmail ?? "", joinUrl: joinUrls?.get(r.id) ?? null })) : null,
    createdAt: c.createdAt.toISOString(),
  };
}

/** The challenge when the caller is a joined member, else 404. */
async function memberChallenge(userId: string, challengeId: string) {
  const [row] = await db
    .select({ c: challenges, m: challengeMembers })
    .from(challengeMembers)
    .innerJoin(challenges, eq(challenges.id, challengeMembers.challengeId))
    .where(and(eq(challengeMembers.challengeId, challengeId), eq(challengeMembers.userId, userId), eq(challengeMembers.status, "joined")))
    .limit(1);
  if (!row) throw notFound();
  return row;
}

export async function getChallenge(userId: string, challengeId: string) {
  const { c } = await memberChallenge(userId, challengeId);
  return challengeView(c, userId);
}

export async function listChallenges(userId: string) {
  const rows = await db
    .select({ c: challenges })
    .from(challengeMembers)
    .innerJoin(challenges, eq(challenges.id, challengeMembers.challengeId))
    .where(and(eq(challengeMembers.userId, userId), eq(challengeMembers.status, "joined")))
    .orderBy(desc(challenges.createdAt));
  const items = [];
  for (const r of rows) items.push(await challengeView(r.c, userId));
  return items;
}

export type CreateChallenge = { name: string; kind: ChallengeKind; target: number; startsOn?: string; endsOn: string; emails: string[]; goalId?: string };

export async function createChallenge(userId: string, b: CreateChallenge, log: (msg: string) => void) {
  const me = (await userBits([userId])).get(userId);
  if (!me) throw notFound();
  const today = todayFor(me);
  const startsOn = b.startsOn ?? today;
  const dateErr = checkDates(startsOn, b.endsOn, today);
  if (dateErr) throw invalid(dateErr);
  if (!validTarget(b.kind, b.target, startsOn, b.endsOn)) throw invalid("invalid_target");
  const emails = [...new Set(b.emails.map(normalizeEmail))];
  if (emails.includes(normalizeEmail(me.email))) throw invalid("cannot_invite_self");
  const goalId = await ownGoal(userId, b.goalId, b.kind);
  const [owned] = await db.select({ n: sql<number>`count(*)::int` }).from(challenges).where(eq(challenges.ownerId, userId));
  if ((owned?.n ?? 0) >= CHALLENGE_MAX_OWNED) throw invalid("too_many_challenges");
  if (!takeInviteBudget(userId, emails.length)) throw new DomainError("RATE_LIMITED", "invite_limit_reached");

  const invites = emails.map((email) => ({ email, token: randomToken(32) }));
  const { c, rows } = await db.transaction(async (tx) => {
    const [c] = await tx.insert(challenges).values({ ownerId: userId, name: b.name, kind: b.kind, target: b.target, startsOn, endsOn: b.endsOn }).returning();
    await tx.insert(challengeMembers).values({ challengeId: c.id, userId, status: "joined", goalId, joinedAt: new Date() });
    const rows = invites.length
      ? await tx
          .insert(challengeMembers)
          .values(invites.map((i) => ({ challengeId: c.id, status: "invited", invitedEmail: i.email, tokenHash: sha256Hex(i.token) })))
          .returning({ id: challengeMembers.id, tokenHash: challengeMembers.tokenHash })
      : [];
    return { c, rows };
  });
  const tokenByHash = new Map(invites.map((i) => [sha256Hex(i.token), i.token]));
  const joinUrls = new Map<string, string>();
  for (const r of rows) {
    const t = r.tokenHash ? tokenByHash.get(r.tokenHash) : undefined;
    if (t) joinUrls.set(r.id, joinUrlFor(t));
  }
  if (invites.length) {
    const res = await sendMail(invites.map((i) => challengeInviteMail(i.email, me.displayName, { kind: b.kind, startsOn, endsOn: b.endsOn }, i.token)), log);
    log(`challenge ${c.id} invites delivered=${res.delivered} failed=${res.failed} skipped=${res.skipped}`);
  }
  return challengeView(c, userId, joinUrls);
}

export async function joinChallenge(userId: string, token: string, goalId: string | undefined) {
  const [row] = await db
    .select({ c: challenges, m: challengeMembers })
    .from(challengeMembers)
    .innerJoin(challenges, eq(challenges.id, challengeMembers.challengeId))
    .where(and(eq(challengeMembers.tokenHash, sha256Hex(token)), eq(challengeMembers.status, "invited")))
    .limit(1);
  const me = (await userBits([userId])).get(userId);
  if (!me) throw notFound();
  if (!row || todayFor(me) > row.c.endsOn) throw invalid("invalid_or_expired_token");
  if (normalizeEmail(row.m.invitedEmail ?? "") !== normalizeEmail(me.email)) throw conflict("wrong_account");
  const [already] = await db
    .select({ id: challengeMembers.id })
    .from(challengeMembers)
    .where(and(eq(challengeMembers.challengeId, row.c.id), eq(challengeMembers.userId, userId)))
    .limit(1);
  if (already) throw conflict("already_member");
  const goal = await ownGoal(userId, goalId, row.c.kind as ChallengeKind);
  const upd = await db
    .update(challengeMembers)
    .set({ userId, status: "joined", tokenHash: null, goalId: goal, joinedAt: new Date() })
    .where(and(eq(challengeMembers.id, row.m.id), eq(challengeMembers.status, "invited")))
    .returning({ id: challengeMembers.id });
  if (!upd.length) throw invalid("invalid_or_expired_token");
  return challengeView(row.c, userId);
}

/**
 * Owner only: gives a pending invite a NEW token and returns its link once (the
 * old link, emailed one included, stops working). No email. Anything else → 404.
 */
export async function rotateInviteLink(userId: string, challengeId: string, memberId: string): Promise<{ memberId: string; joinUrl: string }> {
  const [row] = await db
    .select({ c: challenges, m: challengeMembers })
    .from(challengeMembers)
    .innerJoin(challenges, eq(challenges.id, challengeMembers.challengeId))
    .where(and(eq(challengeMembers.id, memberId), eq(challengeMembers.challengeId, challengeId), eq(challenges.ownerId, userId), eq(challengeMembers.status, "invited")))
    .limit(1);
  if (!row) throw notFound();
  const me = (await userBits([userId])).get(userId);
  if (!me) throw notFound();
  if (todayFor(me) > row.c.endsOn) throw invalid("challenge_ended");
  const token = randomToken(32);
  const upd = await db
    .update(challengeMembers)
    .set({ tokenHash: sha256Hex(token) })
    .where(and(eq(challengeMembers.id, row.m.id), eq(challengeMembers.status, "invited")))
    .returning({ id: challengeMembers.id });
  if (!upd.length) throw notFound();
  return { memberId: row.m.id, joinUrl: joinUrlFor(token) };
}

/**
 * What a join link is for, shown before the explicit Join. Same checks as join
 * (pending, not ended, the caller's email is the invited one) but EVERY failure
 * is a 404 so a token can't be probed. Only the owner's display name leaves.
 */
export async function previewChallenge(userId: string, token: string) {
  const [row] = await db
    .select({ c: challenges, m: challengeMembers })
    .from(challengeMembers)
    .innerJoin(challenges, eq(challenges.id, challengeMembers.challengeId))
    .where(and(eq(challengeMembers.tokenHash, sha256Hex(token)), eq(challengeMembers.status, "invited")))
    .limit(1);
  if (!row) throw notFound();
  const people = await userBits([userId, row.c.ownerId]);
  const me = people.get(userId);
  const owner = people.get(row.c.ownerId);
  if (!me || !owner || todayFor(me) > row.c.endsOn) throw notFound();
  if (normalizeEmail(row.m.invitedEmail ?? "") !== normalizeEmail(me.email)) throw notFound();
  const [count] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(challengeMembers)
    .where(and(eq(challengeMembers.challengeId, row.c.id), eq(challengeMembers.status, "joined")));
  return {
    name: row.c.name,
    kind: row.c.kind as ChallengeKind,
    target: row.c.target,
    startsOn: row.c.startsOn,
    endsOn: row.c.endsOn,
    ownerDisplayName: owner.displayName,
    memberCount: count?.n ?? 0,
  };
}

/** Leave: deletes the caller's member row (their progress is gone). The owner deletes instead. */
export async function leaveChallenge(userId: string, challengeId: string): Promise<void> {
  const { c, m } = await memberChallenge(userId, challengeId);
  if (c.ownerId === userId) throw invalid("owner_must_delete");
  await db.delete(challengeMembers).where(and(eq(challengeMembers.id, m.id), eq(challengeMembers.userId, userId)));
}

export async function deleteChallenge(userId: string, challengeId: string): Promise<void> {
  const del = await db.delete(challenges).where(and(eq(challenges.id, challengeId), eq(challenges.ownerId, userId))).returning({ id: challenges.id });
  if (!del.length) throw notFound();
}

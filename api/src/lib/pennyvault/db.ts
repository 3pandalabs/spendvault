// PennyVault batch 4B (0023) DB side: state store, streaks (weekly, repair,
// earned freezes), accountability partner, friend streaks, last-active.
// Every query is scoped to the caller. Logs ids and counts only. Nothing that
// leaves for another person (partner, friend) ever carries an amount.
import { and, asc, eq, gt, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  goalContributions,
  pennyvaultFriends,
  pennyvaultMilestones,
  pennyvaultPartners,
  pennyvaultState,
  pennyvaultStreakBreaks,
  savingRuleLogs,
  savingsGoals,
  streakFreezes,
  users,
} from "../../db/schema.js";
import { env } from "../../env.js";
import { randomToken, sha256Hex } from "../crypto.js";
import { conflict, DomainError, invalid, notFound } from "../errors.js";
import { normalizeEmail } from "../household/invite.js";
import { loadTxns } from "../insights/load.js";
import { dailyStreakDetail, freezeTarget, STREAK_WINDOW_DAYS, weekStart } from "../insights/savingRules.js";
import { addDays, monthOf } from "../insights/util.js";
import { sendMail } from "../mailer.js";
import { num } from "../money.js";
import { pushToUser } from "../push/db.js";
import { todayFor } from "../userTime.js";
import { ACTIVE_WRITE_GAP_MS } from "./reminder.js";
import {
  FRIEND_JOIN_URL,
  FRIEND_STREAK_WINDOW_DAYS,
  friendInviteMail,
  friendStreak,
  hasFriendSlot,
  INVITE_TTL_MS,
  makeUnsubToken,
  PARTNER_ACCEPT_URL,
  PARTNER_EVENTS,
  partnerEventMail,
  partnerInviteMail,
  partnerPushBody,
  PENNYVAULT_HOME,
  SOCIAL_INVITES_PER_DAY,
  type PartnerEvent,
  type UnsubTarget,
} from "./social.js";
import { checkState, mergePatch, pennyStateSchema, stateSettings, type PennyState } from "./state.js";
import {
  EARNED_FREEZES_MAX,
  earnedLeft,
  freshBreak,
  grantNewTiers,
  repairConditionMet,
  repairWindow,
  tiersReached,
  WEEKLY_WINDOW_WEEKS,
  weeklyFreezeTarget,
  weeklyStreak,
  type DatedAmount,
  type StreakKind,
} from "./streaks.js";

const log = (msg: string, fields: Record<string, string | number> = {}) => console.log(JSON.stringify({ level: "info", component: "pennyvault", msg, ...fields }));
const DAY_MS = 24 * 3_600_000;

type UserBits = { id: string; email: string; displayName: string; baseCurrency: string; timezone: string | null; pennyvaultPush: boolean };

async function userBits(ids: readonly string[]): Promise<Map<string, UserBits>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: users.id, email: users.email, displayName: users.displayName, baseCurrency: users.baseCurrency, timezone: users.timezone, pennyvaultPush: users.pennyvaultPush })
    .from(users)
    .where(and(inArray(users.id, [...ids]), isNull(users.deletedAt)));
  return new Map(rows.map((r) => [r.id, r]));
}

async function me(userId: string): Promise<UserBits> {
  const u = (await userBits([userId])).get(userId);
  if (!u) throw notFound();
  return u;
}

// ---------------------------------------------------------------- state store

export type StateView = { version: number; updatedAt: string | null; state: PennyState };

export async function loadState(userId: string): Promise<StateView> {
  const [r] = await db.select().from(pennyvaultState).where(eq(pennyvaultState.userId, userId)).limit(1);
  if (!r) return { version: 0, updatedAt: null, state: {} };
  return { version: r.version, updatedAt: r.updatedAt.toISOString(), state: (r.doc ?? {}) as PennyState };
}

/** Stored settings with defaults; a stored doc that no longer validates reads as {}. */
export async function loadSettings(userId: string) {
  const { state } = await loadState(userId);
  const parsed = pennyStateSchema.safeParse(state);
  return stateSettings(parsed.success ? parsed.data : {});
}

export type PatchResult =
  | { ok: true; view: StateView }
  | { ok: false; error: "version_conflict"; current: StateView }
  | { ok: false; error: "invalid_state"; issues: Array<{ path: string; message: string }> }
  | { ok: false; error: "state_too_large" };

/** JSON merge patch with optimistic concurrency (`expected` = the version the client saw). */
export async function patchState(userId: string, patch: Record<string, unknown>, expected: number | undefined): Promise<PatchResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await loadState(userId);
    if (expected !== undefined && expected !== current.version) return { ok: false, error: "version_conflict", current };
    const check = checkState(mergePatch(current.state, patch));
    if (!check.ok) return check;
    const now = new Date();
    let wrote: { version: number }[];
    if (current.version === 0) {
      wrote = await db
        .insert(pennyvaultState)
        .values({ userId, doc: check.state, version: 1, updatedAt: now })
        .onConflictDoNothing()
        .returning({ version: pennyvaultState.version });
    } else {
      wrote = await db
        .update(pennyvaultState)
        .set({ doc: check.state, version: current.version + 1, updatedAt: now })
        .where(and(eq(pennyvaultState.userId, userId), eq(pennyvaultState.version, current.version)))
        .returning({ version: pennyvaultState.version });
    }
    if (wrote.length) return { ok: true, view: { version: wrote[0].version, updatedAt: now.toISOString(), state: check.state } };
    if (expected !== undefined) return { ok: false, error: "version_conflict", current: await loadState(userId) };
  }
  return { ok: false, error: "version_conflict", current: await loadState(userId) };
}

// ---------------------------------------------------------------- own activity

/** Own contributions: on own goals (not other members' rows) + member rows the user added to a shared goal. */
const ownContribution = (userId: string) =>
  or(
    and(eq(goalContributions.userId, userId), sql`${goalContributions.source} IS DISTINCT FROM 'member'`),
    and(eq(goalContributions.source, "member"), eq(goalContributions.contributorId, userId)),
  );

/** Own contributions dated on/after `from` on base-currency goals. */
async function ownContributions(userId: string, currency: string, from: string): Promise<DatedAmount[]> {
  const rows = await db
    .select({ date: goalContributions.contributedOn, amount: goalContributions.amount })
    .from(goalContributions)
    .innerJoin(savingsGoals, eq(savingsGoals.id, goalContributions.goalId))
    .where(and(ownContribution(userId), eq(savingsGoals.currency, currency), gte(goalContributions.contributedOn, from)));
  return rows.map((r) => ({ date: r.date, amount: num(r.amount) }));
}

/** What the user did after `since` (server clock): contribution amounts (base currency) + habit log count. */
async function actionsSince(userId: string, currency: string, since: Date) {
  const [contribs, [logs]] = await Promise.all([
    db
      .select({ amount: goalContributions.amount })
      .from(goalContributions)
      .innerJoin(savingsGoals, eq(savingsGoals.id, goalContributions.goalId))
      .where(and(ownContribution(userId), eq(savingsGoals.currency, currency), gte(goalContributions.createdAt, since))),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(savingRuleLogs)
      .where(and(eq(savingRuleLogs.userId, userId), gte(savingRuleLogs.createdAt, since))),
  ]);
  return { contributions: contribs.map((c) => num(c.amount)), habitLogs: logs?.n ?? 0 };
}

/** Days with any save/settle (own contribution, any currency) or habit log, on/after `from`. */
async function activityDays(userId: string, from: string): Promise<Set<string>> {
  const [c, l] = await Promise.all([
    db
      .selectDistinct({ d: goalContributions.contributedOn })
      .from(goalContributions)
      .where(and(ownContribution(userId), gte(goalContributions.contributedOn, from))),
    db
      .selectDistinct({ d: savingRuleLogs.loggedOn })
      .from(savingRuleLogs)
      .where(and(eq(savingRuleLogs.userId, userId), gte(savingRuleLogs.loggedOn, from))),
  ]);
  return new Set([...c.map((r) => r.d), ...l.map((r) => r.d)]);
}

// ---------------------------------------------------------------- streaks

async function freezeState(userId: string, today: string) {
  const [rows, [granted]] = await Promise.all([
    db.select().from(streakFreezes).where(eq(streakFreezes.userId, userId)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(pennyvaultMilestones)
      .where(and(eq(pennyvaultMilestones.userId, userId), eq(pennyvaultMilestones.grantedFreeze, true))),
  ]);
  const windowStart = addDays(weekStart(today), -7 * WEEKLY_WINDOW_WEEKS);
  const weeks = [...new Set(rows.filter((r) => r.source !== "repair").map((r) => r.weekStart))].filter((w) => w >= windowStart).sort().reverse();
  const used = rows.filter((r) => r.source === "earned").length;
  return {
    frozenWeeks: weeks,
    dailyRepairDays: rows.filter((r) => r.source === "repair" && r.streak === "daily" && r.day).map((r) => r.day!),
    weeklyRepairWeeks: rows.filter((r) => r.source === "repair" && r.streak === "weekly").map((r) => r.weekStart),
    monthlyLeft: (rows.some((r) => r.source === "monthly" && r.month === monthOf(today)) ? 0 : 1) as 0 | 1,
    granted: granted?.n ?? 0,
    used,
  };
}

/** Everything the streak view is computed from. */
async function streakInputs(u: UserBits) {
  const today = todayFor(u);
  const settings = await loadSettings(u.id);
  const [txns, contribs, freezes] = await Promise.all([
    loadTxns(u.id, u.baseCurrency, addDays(today, -STREAK_WINDOW_DAYS), today),
    ownContributions(u.id, u.baseCurrency, addDays(weekStart(today), -7 * WEEKLY_WINDOW_WEEKS)),
    freezeState(u.id, today),
  ]);
  const daily = dailyStreakDetail(txns, u.baseCurrency, today, { frozenWeeks: freezes.frozenWeeks, frozenDays: freezes.dailyRepairDays, weekendsOff: settings.weekendsOff });
  const weekly = weeklyStreak(contribs, settings.weeklyBar, today, [...freezes.frozenWeeks, ...freezes.weeklyRepairWeeks]);
  return { today, settings, txns, contribs, freezes, daily, weekly };
}

/** Records a fresh break (first sighting = brokenAt) and new milestone tiers. */
async function recordStreakEvents(userId: string, inp: Awaited<ReturnType<typeof streakInputs>>, now: Date) {
  const breaks: Array<{ streak: StreakKind; b: ReturnType<typeof freshBreak> }> = [
    { streak: "daily", b: freshBreak("daily", inp.daily.lastBreak, inp.today) },
    { streak: "weekly", b: inp.weekly.barSet ? freshBreak("weekly", inp.weekly.lastBreak, inp.today) : null },
  ];
  for (const { streak, b } of breaks) {
    if (!b) continue;
    await db.insert(pennyvaultStreakBreaks).values({ userId, streak, missed: b.missed, previousLength: b.previousLength, brokenAt: now }).onConflictDoNothing();
  }
  const reached = [...tiersReached("daily", inp.daily.current), ...(inp.weekly.barSet ? tiersReached("weekly", inp.weekly.current) : [])];
  if (!reached.length) return;
  await db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    const have = new Set((await tx.select({ tier: pennyvaultMilestones.tier }).from(pennyvaultMilestones).where(eq(pennyvaultMilestones.userId, userId))).map((r) => r.tier));
    const fresh = reached.filter((t) => !have.has(t));
    if (!fresh.length) return;
    const [g] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(pennyvaultMilestones)
      .where(and(eq(pennyvaultMilestones.userId, userId), eq(pennyvaultMilestones.grantedFreeze, true)));
    const [u] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(streakFreezes)
      .where(and(eq(streakFreezes.userId, userId), eq(streakFreezes.source, "earned")));
    const grants = grantNewTiers(fresh, earnedLeft(g?.n ?? 0, u?.n ?? 0));
    await tx
      .insert(pennyvaultMilestones)
      .values(grants.map((x) => ({ userId, tier: x.tier, grantedFreeze: x.granted, reachedAt: now })))
      .onConflictDoNothing();
  });
}

export type PennyStreaks = Awaited<ReturnType<typeof loadPennyStreaks>>;

/** GET /pennyvault/streaks (records breaks + milestones as a side effect). */
export async function loadPennyStreaks(userId: string, now: Date = new Date()) {
  const u = await me(userId);
  const inp = await streakInputs(u);
  await recordStreakEvents(userId, inp, now);
  const freezes = await freezeState(userId, inp.today);
  const [milestones, openBreaks] = await Promise.all([
    db.select().from(pennyvaultMilestones).where(eq(pennyvaultMilestones.userId, userId)).orderBy(asc(pennyvaultMilestones.reachedAt), asc(pennyvaultMilestones.tier)),
    db
      .select()
      .from(pennyvaultStreakBreaks)
      .where(and(eq(pennyvaultStreakBreaks.userId, userId), isNull(pennyvaultStreakBreaks.repairedAt), gt(pennyvaultStreakBreaks.brokenAt, new Date(now.getTime() - 48 * 3_600_000)))),
  ]);
  const open = openBreaks.sort((a, b) => (a.streak === b.streak ? b.brokenAt.getTime() - a.brokenAt.getTime() : a.streak === "daily" ? -1 : 1))[0];
  let repair = null;
  if (open) {
    const kind = open.streak as StreakKind;
    const met = repairConditionMet(kind, await actionsSince(userId, u.baseCurrency, open.brokenAt), inp.settings.weeklyBar);
    repair = {
      streak: kind,
      missed: open.missed,
      previousLength: open.previousLength,
      brokenAt: open.brokenAt.toISOString(),
      expiresAt: repairWindow(open.brokenAt, now).expiresAt.toISOString(),
      conditionMet: met,
    };
  }
  return {
    type: inp.settings.type,
    daily: { current: inp.daily.current, best90: inp.daily.best90, through: inp.daily.through, weekendsOff: inp.settings.weekendsOff },
    weekly: {
      barSet: inp.weekly.barSet,
      current: inp.weekly.current,
      best: inp.weekly.best,
      thisWeek: inp.weekly.thisWeek,
      thisWeekMet: inp.weekly.thisWeekMet,
      thisWeekPercent: inp.weekly.thisWeekPercent,
    },
    freezes: { monthlyLeft: freezes.monthlyLeft, earnedLeft: earnedLeft(freezes.granted, freezes.used), earnedMax: EARNED_FREEZES_MAX, frozenWeeks: freezes.frozenWeeks },
    milestones: milestones.map((m) => {
      const [streak, len] = m.tier.split("_");
      return { tier: m.tier, streak: streak as StreakKind, length: Number(len), reachedAt: m.reachedAt.toISOString(), grantedFreeze: m.grantedFreeze };
    }),
    repair,
  };
}

/** POST /pennyvault/streaks/repair. Throws the 400s from ROUTES.md. */
export async function repairStreak(userId: string, kind: StreakKind, now: Date = new Date()) {
  const u = await me(userId);
  const [b] = await db
    .select()
    .from(pennyvaultStreakBreaks)
    .where(and(eq(pennyvaultStreakBreaks.userId, userId), eq(pennyvaultStreakBreaks.streak, kind), isNull(pennyvaultStreakBreaks.repairedAt)))
    .orderBy(sql`${pennyvaultStreakBreaks.brokenAt} DESC`)
    .limit(1);
  if (!b) throw invalid("no_repair_window");
  if (!repairWindow(b.brokenAt, now).open) throw invalid("repair_window_closed");
  const settings = await loadSettings(userId);
  if (kind === "weekly" && settings.weeklyBar === null) throw invalid("weekly_bar_required");
  if (!repairConditionMet(kind, await actionsSince(userId, u.baseCurrency, b.brokenAt), settings.weeklyBar)) throw invalid("repair_condition_not_met");
  const today = todayFor(u, now);
  const done = await db.transaction(async (tx) => {
    const claimed = await tx
      .update(pennyvaultStreakBreaks)
      .set({ repairedAt: now })
      .where(and(eq(pennyvaultStreakBreaks.id, b.id), isNull(pennyvaultStreakBreaks.repairedAt)))
      .returning({ id: pennyvaultStreakBreaks.id });
    if (!claimed.length) return false;
    await tx.insert(streakFreezes).values({
      userId,
      month: monthOf(today),
      weekStart: kind === "daily" ? weekStart(b.missed) : b.missed,
      source: "repair",
      streak: kind,
      day: kind === "daily" ? b.missed : null,
    });
    return true;
  });
  if (!done) throw invalid("no_repair_window");
  log("streak repaired", { userId, streak: kind });
  return loadPennyStreaks(userId, now);
}

/** POST /pennyvault/streaks/freeze: this month's freeze first, else an earned one. */
export async function useFreeze(userId: string, kind: StreakKind, now: Date = new Date()) {
  const u = await me(userId);
  const inp = await streakInputs(u);
  const week =
    kind === "daily"
      ? freezeTarget(inp.txns, u.baseCurrency, inp.today, inp.freezes.frozenWeeks)
      : weeklyFreezeTarget(inp.contribs, inp.settings.weeklyBar, inp.today, inp.freezes.frozenWeeks);
  if (!week) throw invalid("already_frozen");
  const err = await db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    const rows = await tx.select({ source: streakFreezes.source, month: streakFreezes.month }).from(streakFreezes).where(eq(streakFreezes.userId, userId));
    const month = monthOf(inp.today);
    if (!rows.some((r) => r.source === "monthly" && r.month === month)) {
      await tx.insert(streakFreezes).values({ userId, month, weekStart: week, source: "monthly" });
      return null;
    }
    const [g] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(pennyvaultMilestones)
      .where(and(eq(pennyvaultMilestones.userId, userId), eq(pennyvaultMilestones.grantedFreeze, true)));
    if (earnedLeft(g?.n ?? 0, rows.filter((r) => r.source === "earned").length) <= 0) return "no_freezes_left";
    await tx.insert(streakFreezes).values({ userId, month, weekStart: week, source: "earned" });
    return null;
  });
  if (err) throw invalid(err);
  log("streak freeze used", { userId, streak: kind });
  return loadPennyStreaks(userId, now);
}

// ---------------------------------------------------------------- invite budget

const inviteLog = new Map<string, number[]>();
function takeInviteBudget(userId: string, now = Date.now()): boolean {
  const recent = (inviteLog.get(userId) ?? []).filter((t) => now - t < DAY_MS);
  if (recent.length >= SOCIAL_INVITES_PER_DAY) {
    inviteLog.set(userId, recent);
    return false;
  }
  inviteLog.set(userId, [...recent, now]);
  if (inviteLog.size > 10_000) for (const [k, v] of inviteLog) if (!v.some((t) => now - t < DAY_MS)) inviteLog.delete(k);
  return true;
}
/** Tests only. */
export const resetSocialInviteBudget = () => inviteLog.clear();

export const unsubUrlFor = (t: UnsubTarget) => `${env.API_ORIGIN}/pennyvault/unsubscribe?t=${makeUnsubToken(t, env.DATA_KEY)}`;
const mailLog = (userId: string) => (msg: string) => log("mailer", { userId, detail: msg.slice(0, 120) });

// ---------------------------------------------------------------- partner

type PartnerRow = typeof pennyvaultPartners.$inferSelect;

async function partnerView(p: PartnerRow) {
  const linked = p.partnerUserId ? (await userBits([p.partnerUserId])).get(p.partnerUserId) : undefined;
  return {
    id: p.id,
    email: p.email,
    status: p.status as "invited" | "active",
    displayName: linked?.displayName ?? null,
    invitedAt: p.createdAt.toISOString(),
    acceptedAt: p.acceptedAt ? p.acceptedAt.toISOString() : null,
  };
}

export async function getPartner(userId: string) {
  const [p] = await db.select().from(pennyvaultPartners).where(eq(pennyvaultPartners.userId, userId)).limit(1);
  const of = await db
    .select({ id: pennyvaultPartners.id, ownerDisplayName: users.displayName, acceptedAt: pennyvaultPartners.acceptedAt })
    .from(pennyvaultPartners)
    .innerJoin(users, eq(users.id, pennyvaultPartners.userId))
    .where(and(eq(pennyvaultPartners.partnerUserId, userId), eq(pennyvaultPartners.status, "active"), isNull(users.deletedAt)));
  return {
    partner: p ? await partnerView(p) : null,
    partnerOf: of.map((r) => ({ id: r.id, ownerDisplayName: r.ownerDisplayName, acceptedAt: r.acceptedAt ? r.acceptedAt.toISOString() : null })),
  };
}

export async function invitePartner(userId: string, email: string, now: Date = new Date()) {
  const u = await me(userId);
  const to = normalizeEmail(email);
  if (to === normalizeEmail(u.email)) throw invalid("cannot_invite_self");
  const [existing] = await db.select().from(pennyvaultPartners).where(eq(pennyvaultPartners.userId, userId)).limit(1);
  if (existing?.status === "active") throw conflict("partner_exists");
  if (!takeInviteBudget(userId, now.getTime())) throw new DomainError("RATE_LIMITED", "invite_limit_reached");
  const token = randomToken(32);
  const p = await db.transaction(async (tx) => {
    if (existing) await tx.delete(pennyvaultPartners).where(and(eq(pennyvaultPartners.id, existing.id), eq(pennyvaultPartners.status, "invited")));
    const [row] = await tx
      .insert(pennyvaultPartners)
      .values({ userId, email: to, status: "invited", tokenHash: sha256Hex(token), expiresAt: new Date(now.getTime() + INVITE_TTL_MS), createdAt: now })
      .returning();
    return row;
  });
  const res = await sendMail([partnerInviteMail(to, u.displayName, token, unsubUrlFor({ kind: "partner", id: p.id }))], mailLog(userId));
  log("partner invited", { userId, partnerId: p.id, delivered: res.delivered });
  return { partner: await partnerView(p), joinUrl: `${PARTNER_ACCEPT_URL}?t=${encodeURIComponent(token)}` };
}

async function pendingPartnerByToken(token: string, now: Date) {
  const [p] = await db
    .select()
    .from(pennyvaultPartners)
    .where(and(eq(pennyvaultPartners.tokenHash, sha256Hex(token)), eq(pennyvaultPartners.status, "invited"), gt(pennyvaultPartners.expiresAt, now)))
    .limit(1);
  return p ?? null;
}

export async function previewPartner(token: string, now: Date = new Date()) {
  const p = await pendingPartnerByToken(token, now);
  const owner = p ? (await userBits([p.userId])).get(p.userId) : undefined;
  if (!p || !owner) throw notFound();
  return { ownerDisplayName: owner.displayName, events: [...PARTNER_EVENTS] };
}

export async function acceptPartner(token: string, viewerId: string | undefined, now: Date = new Date()) {
  const p = await pendingPartnerByToken(token, now);
  const owner = p ? (await userBits([p.userId])).get(p.userId) : undefined;
  if (!p || !owner) throw invalid("invalid_or_expired_token");
  if (viewerId === p.userId) throw invalid("cannot_accept_own");
  const viewer = viewerId ? (await userBits([viewerId])).get(viewerId) : undefined;
  const linked = Boolean(viewer && normalizeEmail(viewer.email) === p.email);
  const upd = await db
    .update(pennyvaultPartners)
    .set({ status: "active", tokenHash: null, acceptedAt: now, partnerUserId: linked ? viewer!.id : null })
    .where(and(eq(pennyvaultPartners.id, p.id), eq(pennyvaultPartners.status, "invited")))
    .returning({ id: pennyvaultPartners.id });
  if (!upd.length) throw invalid("invalid_or_expired_token");
  log("partner accepted", { userId: p.userId, partnerId: p.id, linked: linked ? 1 : 0 });
  return { ownerDisplayName: owner.displayName, linkedAccount: linked };
}

export async function revokePartner(userId: string): Promise<void> {
  const del = await db.delete(pennyvaultPartners).where(eq(pennyvaultPartners.userId, userId)).returning({ id: pennyvaultPartners.id });
  if (!del.length) throw notFound();
}

export async function leavePartner(userId: string, id: string): Promise<void> {
  const del = await db
    .delete(pennyvaultPartners)
    .where(and(eq(pennyvaultPartners.id, id), eq(pennyvaultPartners.partnerUserId, userId), eq(pennyvaultPartners.status, "active")))
    .returning({ id: pennyvaultPartners.id });
  if (!del.length) throw notFound();
}

/** The unsubscribe link: a partner row (pending or active) or a PENDING friend invite. */
export async function unsubscribe(t: UnsubTarget): Promise<boolean> {
  if (t.kind === "partner") return (await db.delete(pennyvaultPartners).where(eq(pennyvaultPartners.id, t.id)).returning({ id: pennyvaultPartners.id })).length > 0;
  return (await db.delete(pennyvaultFriends).where(and(eq(pennyvaultFriends.id, t.id), eq(pennyvaultFriends.status, "invited"))).returning({ id: pennyvaultFriends.id })).length > 0;
}

/**
 * Tells the ACTIVE partner about one event: email (with unsubscribe link) + push
 * when linked and opted in. `rules_paused` at most once per owner-local day.
 * Never throws; never carries an amount.
 */
export async function notifyPartner(ownerId: string, event: PartnerEvent, now: Date = new Date()): Promise<boolean> {
  try {
    const [p] = await db
      .select()
      .from(pennyvaultPartners)
      .where(and(eq(pennyvaultPartners.userId, ownerId), eq(pennyvaultPartners.status, "active")))
      .limit(1);
    if (!p) return false;
    const owner = (await userBits([ownerId])).get(ownerId);
    if (!owner) return false;
    if (event === "rules_paused") {
      const day = todayFor(owner, now);
      const claimed = await db
        .update(pennyvaultPartners)
        .set({ lastPausedNotice: day })
        .where(and(eq(pennyvaultPartners.id, p.id), sql`${pennyvaultPartners.lastPausedNotice} IS DISTINCT FROM ${day}`))
        .returning({ id: pennyvaultPartners.id });
      if (!claimed.length) return false;
    }
    const res = await sendMail([partnerEventMail(p.email, owner.displayName, event, unsubUrlFor({ kind: "partner", id: p.id }))], mailLog(ownerId));
    let pushed = 0;
    if (p.partnerUserId) {
      const partner = (await userBits([p.partnerUserId])).get(p.partnerUserId);
      if (partner?.pennyvaultPush) pushed = (await pushToUser(partner.id, { title: "PennyVault", body: partnerPushBody(owner.displayName, event), url: PENNYVAULT_HOME, tag: "pennyvault-partner" }, now)).sent;
    }
    log("partner notified", { userId: ownerId, partnerId: p.id, event, delivered: res.delivered, pushed });
    return true;
  } catch (err) {
    log("partner notify failed", { userId: ownerId, error: String(err).slice(0, 200) });
    return false;
  }
}

/** Batch 4A hook: a Maybuy goal marked "bought" before its decide-by date. */
export const notifyPartnerMaybuyBought = (ownerId: string) => notifyPartner(ownerId, "maybuy_bought_early");

/** Claims un-notified fresh breaks (< 48 h) and tells the partner once. */
export async function notifyNewBreaks(userId: string, now: Date = new Date()): Promise<number> {
  const claimed = await db
    .update(pennyvaultStreakBreaks)
    .set({ partnerNotifiedAt: now })
    .where(
      and(
        eq(pennyvaultStreakBreaks.userId, userId),
        isNull(pennyvaultStreakBreaks.partnerNotifiedAt),
        isNull(pennyvaultStreakBreaks.repairedAt),
        gt(pennyvaultStreakBreaks.brokenAt, new Date(now.getTime() - 48 * 3_600_000)),
      ),
    )
    .returning({ id: pennyvaultStreakBreaks.id });
  if (!claimed.length) return 0;
  return (await notifyPartner(userId, "streak_broken", now)) ? claimed.length : 0;
}

/** Worker sweep: users with an active partner get their breaks recorded + told without opening the app. */
export async function sweepPartnerStreaks(now: Date = new Date()): Promise<number> {
  const rows = await db
    .selectDistinct({ userId: pennyvaultPartners.userId })
    .from(pennyvaultPartners)
    .innerJoin(users, eq(users.id, pennyvaultPartners.userId))
    .where(and(eq(pennyvaultPartners.status, "active"), isNull(users.deletedAt)))
    .limit(5000);
  let told = 0;
  for (const r of rows) {
    try {
      await loadPennyStreaks(r.userId, now);
      told += await notifyNewBreaks(r.userId, now);
    } catch (err) {
      log("partner sweep failed", { userId: r.userId, error: String(err).slice(0, 200) });
    }
  }
  return told;
}

// ---------------------------------------------------------------- friends

type FriendRow = typeof pennyvaultFriends.$inferSelect;

async function friendSlots(userId: string, now: Date) {
  const rows = await db
    .select({ inviterId: pennyvaultFriends.inviterId, friendId: pennyvaultFriends.friendId, status: pennyvaultFriends.status, expiresAt: pennyvaultFriends.expiresAt, invitedEmail: pennyvaultFriends.invitedEmail })
    .from(pennyvaultFriends)
    .where(or(eq(pennyvaultFriends.inviterId, userId), and(eq(pennyvaultFriends.friendId, userId), eq(pennyvaultFriends.status, "active"))));
  const pendingSent = rows.filter((r) => r.status === "invited" && r.inviterId === userId && r.expiresAt && r.expiresAt > now);
  const active = rows.filter((r) => r.status === "active");
  return { pendingSent, active };
}

export async function listFriends(userId: string, now: Date = new Date()) {
  const u = await me(userId);
  const rows = await db
    .select()
    .from(pennyvaultFriends)
    .where(or(eq(pennyvaultFriends.inviterId, userId), and(eq(pennyvaultFriends.friendId, userId), eq(pennyvaultFriends.status, "active"))))
    .orderBy(asc(pennyvaultFriends.createdAt));
  const active = rows.filter((r) => r.status === "active" && r.friendId);
  const otherIds = active.map((r) => (r.inviterId === userId ? r.friendId! : r.inviterId));
  const people = await userBits(otherIds);
  const myToday = todayFor(u, now);
  const from = addDays(myToday, -FRIEND_STREAK_WINDOW_DAYS - 1);
  const mine = await activityDays(userId, from);
  const items = [];
  for (const r of active) {
    const other = people.get(r.inviterId === userId ? r.friendId! : r.inviterId);
    if (!other) continue;
    const since = todayFor(u, r.acceptedAt ?? r.createdAt);
    const theirs = await activityDays(other.id, from);
    // ONLY these fields leave: display name, dates and day counts.
    items.push({ id: r.id, displayName: other.displayName, since, streak: friendStreak(mine, theirs, since, myToday, todayFor(other, now)) });
  }
  const invites = rows
    .filter((r) => r.status === "invited" && r.inviterId === userId && r.expiresAt && r.expiresAt > now)
    .map((r) => ({ id: r.id, email: r.invitedEmail, createdAt: r.createdAt.toISOString() }));
  return { max: 5, items, invites };
}

export async function inviteFriend(userId: string, email: string, now: Date = new Date()) {
  const u = await me(userId);
  const to = normalizeEmail(email);
  if (to === normalizeEmail(u.email)) throw invalid("cannot_invite_self");
  // Expired invites free their slot.
  await db.delete(pennyvaultFriends).where(and(eq(pennyvaultFriends.inviterId, userId), eq(pennyvaultFriends.status, "invited"), lt(pennyvaultFriends.expiresAt, now)));
  const { pendingSent, active } = await friendSlots(userId, now);
  if (pendingSent.some((r) => r.invitedEmail === to)) throw new DomainError("CONFLICT", "already_invited");
  if (active.length) {
    const people = await userBits(active.map((r) => (r.inviterId === userId ? r.friendId! : r.inviterId)));
    if ([...people.values()].some((p) => normalizeEmail(p.email) === to)) throw new DomainError("CONFLICT", "already_invited");
  }
  if (!hasFriendSlot(pendingSent.length, active.length)) throw invalid("too_many_friends");
  if (!takeInviteBudget(userId, now.getTime())) throw new DomainError("RATE_LIMITED", "invite_limit_reached");
  const token = randomToken(32);
  const [row] = await db
    .insert(pennyvaultFriends)
    .values({ inviterId: userId, invitedEmail: to, status: "invited", tokenHash: sha256Hex(token), expiresAt: new Date(now.getTime() + INVITE_TTL_MS), createdAt: now })
    .returning();
  const res = await sendMail([friendInviteMail(to, u.displayName, token, unsubUrlFor({ kind: "friend", id: row.id }))], mailLog(userId));
  log("friend invited", { userId, friendRowId: row.id, delivered: res.delivered });
  return { id: row.id, email: to, joinUrl: `${FRIEND_JOIN_URL}?t=${encodeURIComponent(token)}` };
}

async function pendingFriendByToken(token: string, now: Date): Promise<FriendRow | null> {
  const [r] = await db
    .select()
    .from(pennyvaultFriends)
    .where(and(eq(pennyvaultFriends.tokenHash, sha256Hex(token)), eq(pennyvaultFriends.status, "invited"), gt(pennyvaultFriends.expiresAt, now)))
    .limit(1);
  return r ?? null;
}

export async function previewFriend(userId: string, token: string, now: Date = new Date()) {
  const r = await pendingFriendByToken(token, now);
  if (!r) throw notFound();
  const people = await userBits([userId, r.inviterId]);
  const viewer = people.get(userId);
  const inviter = people.get(r.inviterId);
  if (!viewer || !inviter || normalizeEmail(viewer.email) !== r.invitedEmail) throw notFound();
  return { inviterDisplayName: inviter.displayName };
}

export async function acceptFriend(userId: string, token: string, now: Date = new Date()) {
  const r = await pendingFriendByToken(token, now);
  if (!r) throw invalid("invalid_or_expired_token");
  const viewer = await me(userId);
  if (normalizeEmail(viewer.email) !== r.invitedEmail) throw conflict("wrong_account");
  const { pendingSent, active } = await friendSlots(userId, now);
  const pair = active.some((a) => (a.inviterId === r.inviterId && a.friendId === userId) || (a.inviterId === userId && a.friendId === r.inviterId));
  if (pair) throw conflict("already_friends");
  if (!hasFriendSlot(pendingSent.length, active.length)) throw invalid("too_many_friends");
  const upd = await db
    .update(pennyvaultFriends)
    .set({ friendId: userId, status: "active", tokenHash: null, acceptedAt: now })
    .where(and(eq(pennyvaultFriends.id, r.id), eq(pennyvaultFriends.status, "invited")))
    .returning({ id: pennyvaultFriends.id });
  if (!upd.length) throw invalid("invalid_or_expired_token");
  log("friend accepted", { userId, friendRowId: r.id });
  return listFriends(userId, now);
}

export async function removeFriend(userId: string, id: string): Promise<void> {
  const del = await db
    .delete(pennyvaultFriends)
    .where(and(eq(pennyvaultFriends.id, id), or(eq(pennyvaultFriends.inviterId, userId), and(eq(pennyvaultFriends.friendId, userId), eq(pennyvaultFriends.status, "active")))))
    .returning({ id: pennyvaultFriends.id });
  if (!del.length) throw notFound();
}

// ---------------------------------------------------------------- last active

/** POST /pennyvault/active: writes at most once per ACTIVE_WRITE_GAP_MS. Returns whether it wrote. */
export async function touchActive(userId: string, now: Date = new Date()): Promise<boolean> {
  const cutoff = new Date(now.getTime() - ACTIVE_WRITE_GAP_MS);
  const upd = await db
    .update(users)
    .set({ lastActiveAt: now })
    .where(and(eq(users.id, userId), or(isNull(users.lastActiveAt), lt(users.lastActiveAt, cutoff))))
    .returning({ id: users.id });
  return upd.length > 0;
}

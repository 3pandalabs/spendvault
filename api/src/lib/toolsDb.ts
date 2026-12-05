// DB side of the 0003 features: card dues, savings goals, receipt reminder
// inputs, refund watches, user splits. Imports db; the pure modules
// (insights/cards, goals, refunds, receipts/returns, prices) never import this.
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db, type DbOrTx } from "../db/index.js";
import {
  accounts,
  detectedMoveDecisions,
  goalContributions,
  receiptItems,
  receipts,
  refundWatches,
  savingRuleLogs,
  savingRules,
  savingsGoals,
  streakFreezes,
  transactionSplits,
  transactions,
  users,
  weatherDays,
} from "../db/schema.js";
import { WEATHER_CONDITIONS, type WeatherCondition, type WeatherDay } from "./insights/weather.js";
import { detectMoves, type DetectedMove, type GoalAccountInput } from "./insights/detectedMoves.js";
import { cardDues, type CardDue, type CardStatementInput } from "./insights/cards.js";
import { GOAL_TEMPLATES, goalProgress, weeklyPace, type GoalTemplate } from "./insights/goals.js";
import { detectRecurring } from "./insights/recurring.js";
import {
  CANCELLED_LOOKBACK_DAYS,
  computeSavingRules,
  findSubscription,
  freezeTarget,
  noSpendDaysIn,
  noSpendStreak,
  ruleHits,
  rulesNeedFrom,
  STREAK_WINDOW_DAYS,
  type HabitLog,
  type RuleCadence,
  type SavingRuleInput,
  type SavingRuleKind,
  type SettledContribution,
} from "./insights/savingRules.js";
import { accountLabel, loadTxns } from "./insights/load.js";
import { resolveRefunds, refundStatus, type RefundWatchInput } from "./insights/refunds.js";
import { addDays, monthOf, round2, usable } from "./insights/util.js";
import { num, toDbAmount, toNum } from "./money.js";
import type { ReturnAlertReceipt } from "./receipts/returns.js";

// ---------------------------------------------------------------- cards

/** Each credit card's latest parsed statement (by period end, then processing time). */
export async function loadCardStatements(userId: string): Promise<CardStatementInput[]> {
  const rows = await db.execute<{
    account_id: string;
    document_id: string;
    period_end: string | null;
    closing_balance: string | null;
    statement_total: string | null;
    minimum_due: string | null;
    due_date: string | null;
    credit_limit: string | null;
  }>(sql`
    SELECT DISTINCT ON (d.account_id) d.account_id, d.id AS document_id, d.period_end::text, d.closing_balance::text,
           d.statement_total::text, d.minimum_due::text, d.due_date::text, d.credit_limit::text
    FROM documents d JOIN accounts a ON a.id = d.account_id
    WHERE d.user_id = ${userId} AND a.user_id = ${userId} AND a.kind = 'credit_card'
      AND d.kind = 'statement' AND d.status = 'parsed'
    ORDER BY d.account_id, d.period_end DESC NULLS LAST, d.processed_at DESC NULLS LAST`);
  if (!rows.rows.length) return [];
  const accts = await db.select().from(accounts).where(and(eq(accounts.userId, userId), inArray(accounts.id, rows.rows.map((r) => r.account_id))));
  const byId = new Map(accts.map((a) => [a.id, a]));
  // An older statement may carry the credit limit when the latest one didn't print it.
  const limits = await db.execute<{ account_id: string; credit_limit: string }>(sql`
    SELECT DISTINCT ON (account_id) account_id, credit_limit::text FROM documents
    WHERE user_id = ${userId} AND credit_limit IS NOT NULL AND status = 'parsed'
    ORDER BY account_id, period_end DESC NULLS LAST`);
  const limitOf = new Map(limits.rows.map((r) => [r.account_id, r.credit_limit]));
  return rows.rows.flatMap((r) => {
    const a = byId.get(r.account_id);
    if (!a) return [];
    return [
      {
        accountId: a.id,
        label: accountLabel(a),
        currency: a.currency,
        documentId: r.document_id,
        periodEnd: r.period_end,
        statementBalance: toNum(r.closing_balance ?? r.statement_total),
        minimumDue: toNum(r.minimum_due),
        dueDate: r.due_date,
        creditLimit: toNum(r.credit_limit ?? limitOf.get(a.id) ?? null),
      },
    ];
  });
}

export async function loadCardDues(userId: string, today: string): Promise<CardDue[]> {
  const cards = await loadCardStatements(userId);
  if (!cards.length) return [];
  const since = cards.map((c) => c.periodEnd ?? addDays(today, -60)).sort()[0];
  const currencies = [...new Set(cards.map((c) => c.currency))];
  const txns = (await Promise.all(currencies.map((cur) => loadTxns(userId, cur, since)))).flat();
  return cardDues(cards, txns, today);
}

// ---------------------------------------------------------------- goals

/** Contribution sources that count against "owed" (0011 settle, 0014 confirmed detected move). */
export const SETTLED_SOURCES = ["rules", "detected"] as const;
const contributionSource = (s: string | null) => ((SETTLED_SOURCES as readonly string[]).includes(s ?? "") ? (s as (typeof SETTLED_SOURCES)[number]) : null);

/** 0014 Goal.account (null when the goal has none). */
export function goalAccountView(g: typeof savingsGoals.$inferSelect) {
  if (!g.accountLabel) return null;
  return {
    label: g.accountLabel,
    institutionKey: g.accountInstitution ?? null,
    url: g.accountUrl ?? null,
    linkedAccountId: g.accountLinkedAccountId ?? null,
    since: g.accountSince ?? g.createdAt.toISOString().slice(0, 10),
  };
}

export async function loadGoals(userId: string, today: string) {
  const [goals, contribs] = await Promise.all([
    db.select().from(savingsGoals).where(eq(savingsGoals.userId, userId)).orderBy(asc(savingsGoals.createdAt)),
    db
      .select({ c: goalContributions, contributorName: users.displayName })
      .from(goalContributions)
      .leftJoin(users, eq(users.id, goalContributions.contributorId))
      .where(eq(goalContributions.userId, userId))
      .orderBy(desc(goalContributions.contributedOn), desc(goalContributions.createdAt))
      .then((rows) => rows.map((r) => ({ ...r.c, contributorName: r.contributorName }))),
  ]);
  // 0015: a household member's contribution names them; "Former member" once their account is gone.
  const contributorOf = (c: { source: string | null; contributorId: string | null; contributorName: string | null }) =>
    c.source === "member" ? { userId: c.contributorId, displayName: c.contributorId ? (c.contributorName ?? "Former member") : "Former member" } : null;
  const sourceOf = (s: string | null) => contributionSource(s) ?? (s === "member" ? ("member" as const) : null);
  return goals.map((g) => {
    const mine = contribs.filter((c) => c.goalId === g.id);
    const list = mine.map((c) => ({ amount: num(c.amount), contributedOn: c.contributedOn }));
    const input = { targetAmount: num(g.targetAmount), targetDate: g.targetDate, contributions: list };
    return {
      id: g.id,
      name: g.name,
      emoji: g.emoji ?? null,
      template: (GOAL_TEMPLATES as readonly string[]).includes(g.template ?? "") ? (g.template as GoalTemplate) : null,
      targetAmount: num(g.targetAmount),
      targetDate: g.targetDate,
      currency: g.currency,
      shared: g.shared,
      createdAt: g.createdAt.toISOString(),
      ...weeklyPace(input, today),
      progress: goalProgress(input, today),
      account: goalAccountView(g),
      contributions: mine.slice(0, 50).map((c) => ({
        id: c.id,
        amount: num(c.amount),
        contributedOn: c.contributedOn,
        note: c.note,
        source: sourceOf(c.source),
        contributor: contributorOf(c),
        createdAt: c.createdAt.toISOString(),
      })),
    };
  });
}

// ---------------------------------------------------------------- saving rules (0011)

async function savingRuleInputs(exec: DbOrTx, userId: string) {
  const rows = await exec.select().from(savingRules).where(eq(savingRules.userId, userId)).orderBy(asc(savingRules.createdAt));
  const inputs: SavingRuleInput[] = rows.map((r) => ({
    id: r.id,
    goalId: r.goalId,
    kind: r.kind as SavingRuleKind,
    match: r.match,
    category: r.category,
    minAmount: toNum(r.minAmount),
    amount: num(r.amount),
    active: r.active,
    startsOn: r.startsOn,
    cadence: (r.cadence as RuleCadence | null) ?? null,
    roundTo: r.roundTo ?? null,
    reverse: r.reverse,
    baseline: toNum(r.baseline),
    maxPerDay: r.kind === "habit" ? (r.maxPerDay ?? 1) : null,
    condition: r.kind === "weather" && (WEATHER_CONDITIONS as readonly string[]).includes(r.condition ?? "") ? (r.condition as WeatherCondition) : null,
    threshold: r.kind === "weather" ? toNum(r.threshold) : null,
  }));
  return { rows, inputs };
}

/**
 * 0016: recorded weather days at the caller's CURRENT place (users.weather_lat/lon),
 * from the earliest weather rule's start. [] without a weather rule or a place.
 */
async function userWeatherDays(exec: DbOrTx, userId: string, inputs: readonly SavingRuleInput[]): Promise<WeatherDay[]> {
  const since = inputs.filter((r) => r.kind === "weather").map((r) => r.startsOn).sort()[0];
  if (!since) return [];
  const [u] = await exec.select({ lat: users.weatherLat, lon: users.weatherLon }).from(users).where(eq(users.id, userId)).limit(1);
  if (!u || u.lat === null || u.lon === null) return [];
  const rows = await exec
    .select()
    .from(weatherDays)
    .where(and(eq(weatherDays.lat2, u.lat), eq(weatherDays.lon2, u.lon), sql`${weatherDays.date} >= ${since}::date`))
    .orderBy(asc(weatherDays.date));
  return rows.map((d) => ({ date: d.date, precipMm: toNum(d.precipMm), snowMm: toNum(d.snowMm), tmaxC: toNum(d.tmaxC), tminC: toNum(d.tminC), conditions: d.conditions ?? null }));
}

/** 0014: the caller's habit logs (every rule). */
async function habitLogs(exec: DbOrTx, userId: string): Promise<HabitLog[]> {
  return exec
    .select({ id: savingRuleLogs.id, ruleId: savingRuleLogs.ruleId, loggedOn: savingRuleLogs.loggedOn })
    .from(savingRuleLogs)
    .where(eq(savingRuleLogs.userId, userId))
    .orderBy(asc(savingRuleLogs.loggedOn), asc(savingRuleLogs.createdAt));
}

// ---------------------------------------------------------------- streak freezes (0013)

/** Mondays of the caller's frozen weeks in the streak window (newest first) and whether this month's freeze is left. */
async function streakFreezeState(exec: DbOrTx, userId: string, today: string) {
  const rows = await exec
    .select({ month: streakFreezes.month, weekStart: streakFreezes.weekStart, source: streakFreezes.source, streak: streakFreezes.streak, day: streakFreezes.day })
    .from(streakFreezes)
    .where(eq(streakFreezes.userId, userId));
  const windowStart = addDays(today, -STREAK_WINDOW_DAYS - 6);
  // Monthly (0013) + earned (0023) freezes cover a whole week; repairs (0023) are per streak.
  const weekRows = rows.filter((r) => r.source !== "repair");
  const frozenWeeks = [...new Set(weekRows.map((r) => r.weekStart).filter((w) => w >= windowStart))].sort().reverse();
  const frozenDays = rows.filter((r) => r.source === "repair" && r.streak === "daily" && r.day).map((r) => r.day!);
  const freezesLeft: 0 | 1 = rows.some((r) => r.source === "monthly" && r.month === monthOf(today)) ? 0 : 1;
  return { frozenWeeks, frozenDays, freezesLeft };
}

/**
 * POST /saving-rules/streak/freeze: uses this month's freeze on the most recent
 * missed week (else the current week). The unique (user, month) index makes a
 * double tap record one freeze. Returns the error code, or null on success.
 */
export async function useStreakFreeze(userId: string, currency: string, today: string): Promise<"no_freezes_left" | "already_frozen" | null> {
  const state = await streakFreezeState(db, userId, today);
  if (!state.freezesLeft) return "no_freezes_left";
  const txns = await loadTxns(userId, currency, addDays(today, -STREAK_WINDOW_DAYS), today);
  const week = freezeTarget(txns, currency, today, state.frozenWeeks);
  if (!week) return "already_frozen";
  const ins = await db.insert(streakFreezes).values({ userId, month: monthOf(today), weekStart: week }).onConflictDoNothing().returning({ id: streakFreezes.id });
  return ins.length ? null : "no_freezes_left";
}

/**
 * 0015: the no-spend streak (same as GET /saving-rules) plus the rows it was
 * built from (the push "streak at risk" check needs today's rows). Scoped to the caller.
 */
export async function loadStreakState(userId: string, currency: string, today: string) {
  const [txns, freezes] = await Promise.all([loadTxns(userId, currency, addDays(today, -STREAK_WINDOW_DAYS), today), streakFreezeState(db, userId, today)]);
  return { streak: noSpendStreak(txns, currency, today, freezes.frozenWeeks, freezes.frozenDays), txns };
}

/** 0015 friend challenges: discretionary-free days in [from, to] (streak definition). Scoped to the caller. */
export async function loadNoSpendDays(userId: string, currency: string, today: string, from: string, to: string): Promise<number> {
  const [txns, freezes] = await Promise.all([loadTxns(userId, currency, from, today), streakFreezeState(db, userId, today)]);
  return noSpendDaysIn(txns, currency, today, from, to, freezes.frozenWeeks);
}

/** cancelled_subscription: the detected subscription for `match` (from 400 days back), or null. */
export async function detectSubscriptionFor(userId: string, currency: string, today: string, match: string) {
  const txns = await loadTxns(userId, currency, addDays(today, -CANCELLED_LOOKBACK_DAYS), today);
  return findSubscription(match, detectRecurring(usable(txns, currency), currency, today));
}

async function settledContributions(exec: DbOrTx, userId: string): Promise<SettledContribution[]> {
  const rows = await exec
    .select({ goalId: goalContributions.goalId, amount: goalContributions.amount, contributedOn: goalContributions.contributedOn })
    .from(goalContributions)
    .where(and(eq(goalContributions.userId, userId), inArray(goalContributions.source, [...SETTLED_SOURCES])));
  return rows.map((c) => ({ goalId: c.goalId, amount: num(c.amount), contributedOn: c.contributedOn }));
}

/** Rows the rules + streak need: base currency, from the earliest date any rule needs (or 90 days back) to today. */
async function savingRuleTxns(userId: string, currency: string, today: string, inputs: readonly SavingRuleInput[]) {
  return loadTxns(userId, currency, rulesNeedFrom(inputs, today), today);
}

/** GET /saving-rules body: rules with stats, owed per goal, no-spend streak (+ freezes). Scoped to the caller. */
export async function loadSavingRules(userId: string, currency: string, today: string) {
  const [{ rows, inputs }, settled, freezes, logs] = await Promise.all([savingRuleInputs(db, userId), settledContributions(db, userId), streakFreezeState(db, userId, today), habitLogs(db, userId)]);
  const [txns, weather] = await Promise.all([savingRuleTxns(userId, currency, today, inputs), userWeatherDays(db, userId, inputs)]);
  const out = computeSavingRules(inputs, txns, settled, currency, today, freezes.frozenWeeks, logs, weather);
  return {
    currency,
    rules: inputs.map((r, i) => ({ ...r, createdAt: rows[i].createdAt.toISOString(), stats: out.stats.get(r.id)! })),
    owedByGoal: out.owedByGoal,
    // 0023: a daily repair's missed day counts as discretionary-free too (same shape).
    streak: { ...(freezes.frozenDays.length ? noSpendStreak(txns, currency, today, freezes.frozenWeeks, freezes.frozenDays) : out.streak), freezesLeft: freezes.freezesLeft, frozenWeeks: freezes.frozenWeeks },
  };
}

/** GET /saving-rules/hits: every hit dated in [from, to]. Scoped to the caller. */
export async function loadSavingRuleHits(userId: string, currency: string, today: string, from: string, to: string) {
  const { inputs } = await savingRuleInputs(db, userId);
  const end = to < today ? to : today;
  if (!inputs.length || from > end) return { currency, from, to, items: [] };
  // Same rows as the stats: spend_less baselines and subscription detection look before `from`.
  const [txns, logs, weather] = await Promise.all([savingRuleTxns(userId, currency, today, inputs), habitLogs(db, userId), userWeatherDays(db, userId, inputs)]);
  return { currency, from, to, items: ruleHits(inputs, txns, currency, today, logs, weather).filter((h) => h.postedOn >= from && h.postedOn <= end) };
}

/** This week's (Monday..today) total across the rules: the PennyVault nudge amount. */
export async function savingRulesWeekTotal(userId: string, currency: string, today: string): Promise<number> {
  const { inputs } = await savingRuleInputs(db, userId);
  if (!inputs.length) return 0;
  const r = await loadSavingRules(userId, currency, today);
  return round2(r.rules.reduce((s, x) => s + x.stats.earnedThisWeek, 0));
}

/** Total owed across goals (weekly/monthly digest line). */
export async function savingRulesOwedTotal(userId: string, currency: string, today: string): Promise<number> {
  const { inputs } = await savingRuleInputs(db, userId);
  if (!inputs.length) return 0;
  const r = await loadSavingRules(userId, currency, today);
  return round2(r.owedByGoal.reduce((s, g) => s + g.owed, 0));
}

/**
 * "I moved it": records the goal's owed amount as a contribution marked
 * source = 'rules'. The goal row is locked so a double tap can't record it
 * twice. Returns null when the goal isn't the caller's, 0 when nothing is owed.
 */
export async function settleSavingRules(userId: string, goalId: string, currency: string, today: string): Promise<number | null> {
  const { inputs } = await savingRuleInputs(db, userId);
  const txns = await savingRuleTxns(userId, currency, today, inputs);
  return db.transaction(async (tx) => {
    const [g] = await tx
      .select({ id: savingsGoals.id })
      .from(savingsGoals)
      .where(and(eq(savingsGoals.id, goalId), eq(savingsGoals.userId, userId)))
      .for("update");
    if (!g) return null;
    const fresh = await savingRuleInputs(tx, userId);
    const [settled, logs, weather] = [await settledContributions(tx, userId), await habitLogs(tx, userId), await userWeatherDays(tx, userId, fresh.inputs)];
    const owed = computeSavingRules(fresh.inputs, txns, settled, currency, today, [], logs, weather).owedByGoal.find((x) => x.goalId === goalId)?.owed ?? 0;
    if (owed <= 0) return 0;
    await tx.insert(goalContributions).values({ goalId, userId, amount: toDbAmount(owed), contributedOn: today, note: "From saving rules", source: "rules" });
    return owed;
  });
}

// ---------------------------------------------------------------- habit logs (0014)

export type HabitLogResult = { log: { id: string; ruleId: string; date: string; createdAt: string } } | { error: "not_found" | "not_habit" | "invalid_date" | "daily_cap" };

/**
 * POST /saving-rules/:id/log: one "I did it" tap. The rule row is locked so two
 * taps can't both pass the per-day cap. `date` null → today.
 */
export async function addHabitLog(userId: string, ruleId: string, date: string | null, today: string): Promise<HabitLogResult> {
  return db.transaction(async (tx) => {
    const [r] = await tx
      .select({ id: savingRules.id, kind: savingRules.kind, startsOn: savingRules.startsOn, maxPerDay: savingRules.maxPerDay })
      .from(savingRules)
      .where(and(eq(savingRules.id, ruleId), eq(savingRules.userId, userId)))
      .for("update");
    if (!r) return { error: "not_found" as const };
    if (r.kind !== "habit") return { error: "not_habit" as const };
    const day = date ?? today;
    if (day > today || day < r.startsOn) return { error: "invalid_date" as const };
    const [c] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(savingRuleLogs)
      .where(and(eq(savingRuleLogs.ruleId, r.id), eq(savingRuleLogs.userId, userId), eq(savingRuleLogs.loggedOn, day)));
    if ((c?.n ?? 0) >= (r.maxPerDay ?? 1)) return { error: "daily_cap" as const };
    const [l] = await tx.insert(savingRuleLogs).values({ ruleId: r.id, userId, loggedOn: day }).returning();
    return { log: { id: l.id, ruleId: l.ruleId, date: l.loggedOn, createdAt: l.createdAt.toISOString() } };
  });
}

/** DELETE /saving-rules/:id/log/:logId. false = not the caller's log (or not that rule's). */
export async function deleteHabitLog(userId: string, ruleId: string, logId: string): Promise<boolean> {
  const del = await db
    .delete(savingRuleLogs)
    .where(and(eq(savingRuleLogs.id, logId), eq(savingRuleLogs.ruleId, ruleId), eq(savingRuleLogs.userId, userId)))
    .returning({ id: savingRuleLogs.id });
  return del.length > 0;
}

// ---------------------------------------------------------------- detected moves (0014)

/**
 * Undecided detected-move candidates for the caller (read-only). Inputs: goals
 * with an account, the caller's bank accounts, posted base-currency rows from the
 * earliest account `since`, and earlier decisions (their rows are never reused).
 */
export async function loadDetectedMoves(userId: string, currency: string, today: string): Promise<DetectedMove[]> {
  const goals = await db.select().from(savingsGoals).where(eq(savingsGoals.userId, userId)).orderBy(asc(savingsGoals.createdAt), asc(savingsGoals.id));
  const withAccount = goals.flatMap((g) => {
    const a = goalAccountView(g);
    return a ? [{ goalId: g.id, ...a }] : [];
  });
  if (!withAccount.length) return [];
  const linkedIds = [...new Set(withAccount.map((a) => a.linkedAccountId).filter((x): x is string => Boolean(x)))];
  const [banks, decisions, own] = await Promise.all([
    db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.userId, userId), eq(accounts.kind, "bank"))),
    db.select({ moveId: detectedMoveDecisions.moveId, transactionIds: detectedMoveDecisions.transactionIds }).from(detectedMoveDecisions).where(eq(detectedMoveDecisions.userId, userId)),
    linkedIds.length
      ? db
          .selectDistinct({ accountId: transactions.accountId })
          .from(transactions)
          .where(and(eq(transactions.userId, userId), eq(transactions.pending, false), isNull(transactions.supersededBy), inArray(transactions.accountId, linkedIds)))
      : Promise.resolve([] as Array<{ accountId: string | null }>),
  ]);
  const hasTxns = new Set(own.map((r) => r.accountId));
  const inputs: GoalAccountInput[] = withAccount.map((a) => ({
    goalId: a.goalId,
    label: a.label,
    institutionKey: a.institutionKey,
    linkedAccountId: a.linkedAccountId,
    since: a.since,
    hasOwnTxns: a.linkedAccountId !== null && hasTxns.has(a.linkedAccountId),
  }));
  const from = inputs.map((g) => g.since).sort()[0];
  if (from > today) return [];
  const txns = await loadTxns(userId, currency, from, today);
  return detectMoves(
    inputs,
    txns,
    currency,
    today,
    new Set(banks.map((b) => b.id)),
    new Set(decisions.flatMap((d) => d.transactionIds)),
    new Set(decisions.map((d) => d.moveId)),
  );
}

/**
 * Confirm or dismiss one candidate. Confirm records a `detected` contribution of the
 * move's amount on its date with the goal row locked (like settle). The unique
 * (user, move) index means a double tap decides once.
 */
export async function decideDetectedMove(
  userId: string,
  moveId: string,
  decision: "confirmed" | "dismissed",
  currency: string,
  today: string,
): Promise<"not_found" | "already_decided" | null> {
  const [prior] = await db
    .select({ id: detectedMoveDecisions.id })
    .from(detectedMoveDecisions)
    .where(and(eq(detectedMoveDecisions.userId, userId), eq(detectedMoveDecisions.moveId, moveId)))
    .limit(1);
  if (prior) return "already_decided";
  const move = (await loadDetectedMoves(userId, currency, today)).find((m) => m.moveId === moveId);
  if (!move) return "not_found";
  return db.transaction(async (tx) => {
    const [g] = await tx
      .select({ id: savingsGoals.id })
      .from(savingsGoals)
      .where(and(eq(savingsGoals.id, move.goalId), eq(savingsGoals.userId, userId)))
      .for("update");
    if (!g) return "not_found" as const;
    const claimed = await tx
      .insert(detectedMoveDecisions)
      .values({ userId, goalId: g.id, moveId, decision, amount: toDbAmount(move.amount), transactionIds: move.transactionIds })
      .onConflictDoNothing()
      .returning({ id: detectedMoveDecisions.id });
    if (!claimed.length) return "already_decided" as const;
    if (decision === "confirmed") {
      const [c] = await tx
        .insert(goalContributions)
        .values({ goalId: g.id, userId, amount: toDbAmount(move.amount), contributedOn: move.date, note: "Detected move", source: "detected" })
        .returning({ id: goalContributions.id });
      await tx.update(detectedMoveDecisions).set({ contributionId: c.id }).where(eq(detectedMoveDecisions.id, claimed[0].id));
    }
    return null;
  });
}

// ---------------------------------------------------------------- receipts (reminders)

export async function loadReturnAlertReceipts(userId: string, since: string): Promise<ReturnAlertReceipt[]> {
  const rows = await db
    .select({ r: receipts })
    .from(receipts)
    .where(and(eq(receipts.userId, userId), isNull(receipts.duplicateOf), sql`(${receipts.purchasedOn} >= ${since}::date OR ${receipts.warrantyUntil} >= ${since}::date)`))
    .limit(1000);
  if (!rows.length) return [];
  const ids = rows.map((x) => x.r.id);
  const [items, returned] = await Promise.all([
    db.select({ receiptId: receiptItems.receiptId, category: receiptItems.category }).from(receiptItems).where(and(eq(receiptItems.userId, userId), inArray(receiptItems.receiptId, ids))),
    db.select({ receiptId: refundWatches.receiptId, transactionId: refundWatches.transactionId }).from(refundWatches).where(eq(refundWatches.userId, userId)),
  ]);
  const cats = new Map<string, string[]>();
  for (const i of items) cats.set(i.receiptId, [...(cats.get(i.receiptId) ?? []), i.category]);
  const returnedReceipts = new Set(returned.map((w) => w.receiptId).filter(Boolean));
  const returnedTxns = new Set(returned.map((w) => w.transactionId).filter(Boolean));
  return rows.map(({ r }) => ({
    id: r.id,
    merchant: r.merchant,
    purchasedOn: r.purchasedOn,
    returnDays: r.returnDays,
    total: toNum(r.total),
    currency: r.currency,
    warrantyUntil: r.warrantyUntil,
    returned: returnedReceipts.has(r.id) || (r.transactionId !== null && returnedTxns.has(r.transactionId)),
    itemCategories: cats.get(r.id) ?? [],
  }));
}

// ---------------------------------------------------------------- refunds

type WatchRow = typeof refundWatches.$inferSelect;

export const watchInput = (w: WatchRow): RefundWatchInput => ({
  id: w.id,
  merchant: w.merchant,
  amount: num(w.amount),
  currency: w.currency,
  returnedOn: w.returnedOn,
  refundTransactionId: w.refundTransactionId,
  transactionId: w.transactionId,
});

/** Link open watches to matching credits (persisted). Returns all of the user's watches, fresh. */
export async function syncRefundWatches(userId: string): Promise<WatchRow[]> {
  const all = await db.select().from(refundWatches).where(eq(refundWatches.userId, userId)).orderBy(desc(refundWatches.createdAt));
  const open = all.filter((w) => !w.refundTransactionId && !w.resolvedAt);
  if (!open.length) return all;
  const since = addDays(open.map((w) => w.returnedOn).sort()[0], -2);
  const currencies = [...new Set(open.map((w) => w.currency))];
  const txns = (await Promise.all(currencies.map((c) => loadTxns(userId, c, since)))).flat();
  const hits = resolveRefunds(all.map(watchInput), txns);
  for (const [watchId, t] of hits) {
    await db
      .update(refundWatches)
      .set({ refundTransactionId: t.id, resolvedAt: new Date() })
      .where(and(eq(refundWatches.id, watchId), eq(refundWatches.userId, userId), isNull(refundWatches.refundTransactionId)));
  }
  return hits.size ? db.select().from(refundWatches).where(eq(refundWatches.userId, userId)).orderBy(desc(refundWatches.createdAt)) : all;
}

export function refundWatchView(w: WatchRow, today: string, refund?: { postedOn: string; amount: number } | null) {
  return {
    id: w.id,
    transactionId: w.transactionId,
    receiptId: w.receiptId,
    merchant: w.merchant,
    amount: num(w.amount),
    currency: w.currency,
    returnedOn: w.returnedOn,
    status: w.resolvedAt && !w.refundTransactionId ? ("closed" as const) : refundStatus(w, today),
    refundTransactionId: w.refundTransactionId,
    refundedOn: refund?.postedOn ?? null,
    refundAmount: refund?.amount ?? null,
    createdAt: w.createdAt.toISOString(),
  };
}

export async function refundWatchViews(userId: string, rows: WatchRow[], today: string) {
  const ids = rows.map((w) => w.refundTransactionId).filter((x): x is string => Boolean(x));
  const credits = ids.length
    ? await db.select({ id: transactions.id, postedOn: transactions.postedOn, amount: transactions.amount }).from(transactions).where(and(eq(transactions.userId, userId), inArray(transactions.id, ids)))
    : [];
  const byId = new Map(credits.map((c) => [c.id, { postedOn: c.postedOn, amount: num(c.amount) }]));
  return rows.map((w) => refundWatchView(w, today, w.refundTransactionId ? byId.get(w.refundTransactionId) : null));
}

// ---------------------------------------------------------------- splits

export async function loadUserSplits(userIds: readonly string[], txnIds?: readonly string[]): Promise<Map<string, Array<{ category: string; amount: number }>>> {
  if (!userIds.length) return new Map();
  const rows = await db
    .select({ transactionId: transactionSplits.transactionId, category: transactionSplits.category, amount: transactionSplits.amount })
    .from(transactionSplits)
    .where(and(inArray(transactionSplits.userId, [...userIds]), txnIds ? inArray(transactionSplits.transactionId, [...txnIds]) : undefined))
    .orderBy(asc(transactionSplits.transactionId), asc(transactionSplits.position));
  const out = new Map<string, Array<{ category: string; amount: number }>>();
  for (const r of rows) out.set(r.transactionId, [...(out.get(r.transactionId) ?? []), { category: r.category, amount: num(r.amount) }]);
  return out;
}

/** The user row bits most routes need ("today" in their zone). */
export async function userBasicsRow(userId: string) {
  const [u] = await db
    .select({ baseCurrency: users.baseCurrency, monthlyBudget: users.monthlyBudget, timezone: users.timezone })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  return u ?? null;
}

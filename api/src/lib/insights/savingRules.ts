// Saving rules (0011 + 0013, PennyVault): turn the user's own spending into a
// tally owed to their savings goals. Pure (no env/db). SpendVault never moves
// money: "owed" is what the rules earned minus what the user already said they
// moved ("settled" contributions, source = "rules" or, 0014, a confirmed
// detected move, source = "detected").
//
// Transaction kinds (one hit per matching transaction):
//   per_purchase: every spend debit (isSpendDebit: not NON_SPEND) whose merchant
//     contains `match` (case-insensitive) and/or whose category = `category`
//     (both set → both must match), amount ≥ minAmount when set → `amount` per hit.
//   percent_of_purchase: per_purchase matching → `amount` % of the purchase.
//   round_up: every spend debit → the gap up to the next multiple of `roundTo`.
//   payday: every income credit (incomeTxns: attributed refunds excluded)
//     ≥ minAmount (default 200) → `amount` percent of it, rounded to cents.
//   refund: refund/cashback credits ≥ minAmount → `amount` % of it.
// Synthetic kinds (no transaction; hitId = `${ruleId}:${date}`):
//   schedule: `amount` on startsOn and every week / 2 weeks / month after.
//   challenge_52: week n earns n × step (or (53 − n) × step reversed), 52 weeks.
//   challenge_365 (0017): day n earns n × step (or (366 − n) × step reversed), 365 days.
//   spend_less: per completed week/month, max(0, baseline − matched spend).
//   cancelled_subscription: a detected subscription's monthly amount, once a
//     month after its expected charge didn't come.
//   habit (0014): `amount` per "I did it" log (logs passed in; hitId = `${ruleId}:${logId}`).
//   weather (0016): `amount` per recorded weather day at the user's place that meets
//     `condition` (rain/snow/temp_above/temp_below, threshold °F), dated before today
//     (days passed in, like logs; the day test is insights/weather.ts `weatherDayHits`).
// Limits per base currency: RULE_LIMITS (one table; INR scaled, round-up 10/50/100).
// Only rows in `currency` (the user's base currency), not superseded, posted
// on/after the rule's startsOn and on/before today count.
//
// No-spend streak: a day is "discretionary-free" when it has no spend debit in
// a discretionary category = not essential (CATEGORIES[*].essential) and not an
// automatic bill (subscriptions, fees_charges). Groceries, rent, utilities,
// fuel etc. never break a streak. A frozen week (streak freeze, 0013) counts
// as discretionary-free.

import { detectRecurring, type Recurring } from "./recurring.js";
import { weatherDayHits, type WeatherCondition, type WeatherDay } from "./weather.js";
import {
  addDays,
  addMonths,
  daysBetween,
  daysInMonth,
  incomeTxns,
  isEssential,
  isSpendDebit,
  merchantKey,
  monthEnd,
  monthOf,
  monthStart,
  round2,
  spendEntries,
  usable,
  type Txn,
} from "./util.js";

export const SAVING_RULE_KINDS = [
  "per_purchase",
  "payday",
  "schedule",
  "round_up",
  "challenge_52",
  "percent_of_purchase",
  "spend_less",
  "cancelled_subscription",
  "refund",
  "habit",
  "weather",
  "challenge_365",
] as const;
export type SavingRuleKind = (typeof SAVING_RULE_KINDS)[number];
/** Kinds whose hits are transactions; the rest are synthetic (transactionId null). */
export const TXN_RULE_KINDS: ReadonlySet<SavingRuleKind> = new Set(["per_purchase", "payday", "percent_of_purchase", "round_up", "refund"]);
export type RuleCadence = "week" | "biweek" | "month";
export const SCHEDULE_CADENCES: readonly RuleCadence[] = ["week", "biweek", "month"];
export const SPEND_LESS_CADENCES: readonly RuleCadence[] = ["week", "month"];

/**
 * Money limits per base currency: the ONE place they live (ROUTES.md "Saving rules" table).
 * Any currency without its own row uses USD's. Percent limits below are currency-free.
 */
export type RuleLimits = {
  perPurchaseMax: number;
  scheduleMax: number;
  subscriptionMax: number;
  challengeStepMax: number;
  challenge365StepMax: number;
  challenge365DefaultStep: number;
  habitMax: number;
  weatherMax: number;
  baselineMax: number;
  paydayDefaultMin: number;
  roundTo: readonly number[];
  /** 0024 safety settings + payday split (user-entered numbers only). */
  weeklyCapMax: number;
  floorMax: number;
  splitAmountMax: number;
};
export const RULE_LIMITS: Readonly<Record<"USD" | "INR", RuleLimits>> = {
  USD: { perPurchaseMax: 10_000, scheduleMax: 10_000, subscriptionMax: 10_000, challengeStepMax: 100, challenge365StepMax: 1, challenge365DefaultStep: 0.01, habitMax: 100, weatherMax: 100, baselineMax: 1_000_000, paydayDefaultMin: 200, roundTo: [1, 2, 5], weeklyCapMax: 100_000, floorMax: 1_000_000, splitAmountMax: 1_000_000 },
  INR: { perPurchaseMax: 500_000, scheduleMax: 500_000, subscriptionMax: 500_000, challengeStepMax: 5_000, challenge365StepMax: 50, challenge365DefaultStep: 1, habitMax: 5_000, weatherMax: 5_000, baselineMax: 50_000_000, paydayDefaultMin: 10_000, roundTo: [10, 50, 100], weeklyCapMax: 5_000_000, floorMax: 50_000_000, splitAmountMax: 50_000_000 },
};
export const ruleLimits = (currency: string | null | undefined): RuleLimits => (currency === "INR" ? RULE_LIMITS.INR : RULE_LIMITS.USD);

/** USD values, kept for older imports; new code reads ruleLimits(currency). */
export const ROUND_TO = RULE_LIMITS.USD.roundTo;
export const PAYDAY_DEFAULT_MIN = RULE_LIMITS.USD.paydayDefaultMin;

export const MAX_SAVING_RULES = 10;
/** 0024 round_up multiplier (integer). */
export const MULTIPLIER_MIN = 1;
export const MULTIPLIER_MAX = 10;
/** 0024: pause ranges kept per rule / user (oldest dropped). */
export const MAX_PAUSE_RANGES = 50;
export const PAYDAY_MAX_PCT = 50;
export const PERCENT_PURCHASE_MIN = 0.1;
export const PERCENT_PURCHASE_MAX = 50;
export const REFUND_MAX_PCT = 100;
export const CHALLENGE_WEEKS = 52;
export const CHALLENGE_DAYS = 365;
/** habit: "I did it" logs per rule per date (rule field max_per_day). */
export const HABIT_MAX_PER_DAY = 10;
export const HABIT_DEFAULT_PER_DAY = 1;
/** An expected subscription charge this many days late (with no charge) means it stopped. */
export const CANCELLED_GRACE_DAYS = 7;
/** History before startsOn the detectors need. */
export const CANCELLED_LOOKBACK_DAYS = 400;
export const SPEND_LESS_LOOKBACK_DAYS = 130;
/** Spend categories that are automatic bills, not choices: never break a streak. */
export const STREAK_IGNORED = new Set(["subscriptions", "fees_charges"]);
export const STREAK_WINDOW_DAYS = 90;

export type SavingRuleInput = {
  id: string;
  goalId: string;
  kind: SavingRuleKind;
  match: string | null;
  category: string | null;
  minAmount: number | null;
  amount: number;
  active: boolean;
  startsOn: string;
  // 0013 (optional so older callers/tests keep working; null/false when unused)
  cadence?: RuleCadence | null;
  roundTo?: number | null;
  reverse?: boolean;
  baseline?: number | null;
  // 0014 (habit only)
  maxPerDay?: number | null;
  // 0016 (weather only)
  condition?: WeatherCondition | null;
  threshold?: number | null;
  // 0024 (round_up only; null/undefined = 1)
  multiplier?: number | null;
  // 0024: days the rule was paused (inclusive; `to` null = still paused). An inactive rule
  // without an open range counts as paused since startsOn.
  pausedRanges?: readonly PauseRange[];
};

/** 0024: a paused stretch, both ends inclusive (user dates); `to` null = still paused. */
export type PauseRange = { from: string; to: string | null };

/** 0024: is `date` inside one of the ranges? */
export function isPausedOn(ranges: readonly PauseRange[], date: string): boolean {
  return ranges.some((r) => r.from <= date && (r.to === null || date <= r.to));
}

/** 0024: the ranges a rule is paused in (an inactive rule with no open range = paused since startsOn). */
export function rulePauseRanges(rule: SavingRuleInput): PauseRange[] {
  const ranges = [...(rule.pausedRanges ?? [])];
  if (rule.active === false && !ranges.some((r) => r.to === null)) ranges.push({ from: rule.startsOn, to: null });
  return ranges;
}

/** 0024: the open range's start, or null when not paused. */
export const pausedSince = (ranges: readonly PauseRange[]): string | null => ranges.find((r) => r.to === null)?.from ?? null;

/**
 * 0024: pause (open a range from today) or resume (close it yesterday; a range that
 * would end before it starts, i.e. paused and resumed the same day, is dropped).
 * No change when already in that state. Keeps the newest MAX_PAUSE_RANGES.
 */
export function togglePause(ranges: readonly PauseRange[], paused: boolean, today: string): PauseRange[] {
  const open = ranges.find((r) => r.to === null);
  if (paused) return open ? [...ranges] : [...ranges, { from: today, to: null }].slice(-MAX_PAUSE_RANGES);
  if (!open) return [...ranges];
  const to = addDays(today, -1);
  return ranges.flatMap((r) => (r !== open ? [r] : to < r.from ? [] : [{ from: r.from, to }]));
}

/** 0014: one "I did it" tap on a habit rule (saving_rule_logs). */
export type HabitLog = { id: string; ruleId: string; loggedOn: string };

export type RuleStats = { hitsThisWeek: number; earnedThisWeek: number; hits: number; earned: number };

export type SettledContribution = { goalId: string; amount: number; contributedOn: string };

export type SavingRulesResult = {
  stats: Map<string, RuleStats>;
  owedByGoal: Array<{ goalId: string; owed: number }>;
  streak: Streak;
};

export type Streak = { current: number; best90: number; through: string | null };

/**
 * One hit counting toward one rule (GET /saving-rules/hits; the stats are built from these).
 * Transaction hits: hitId = `${transactionId}:${ruleId}`. Synthetic hits: transactionId,
 * merchant and txnAmount are null and hitId = `${ruleId}:${postedOn}`.
 */
export type RuleHit = {
  hitId: string;
  kind: SavingRuleKind;
  transactionId: string | null;
  ruleId: string;
  goalId: string;
  amount: number;
  postedOn: string;
  merchant: string | null;
  txnAmount: number | null;
};

/** Monday of `today`'s week. */
export function weekStart(today: string): string {
  const w = new Date(`${today}T00:00:00Z`).getUTCDay();
  return addDays(today, -((w + 6) % 7));
}

/** The earliest transaction date the rules need (for the DB loader). */
export function rulesNeedFrom(rules: readonly SavingRuleInput[], today: string): string {
  const starts = rules.map((r) =>
    r.kind === "cancelled_subscription" ? addDays(r.startsOn, -CANCELLED_LOOKBACK_DAYS) : r.kind === "spend_less" ? addDays(r.startsOn, -SPEND_LESS_LOOKBACK_DAYS) : r.startsOn,
  );
  return [addDays(today, -STREAK_WINDOW_DAYS), ...starts].sort()[0];
}

// ---------------------------------------------------------------- transaction matching

/** per_purchase-style match: spend debit, merchant contains `match` and/or category, (optionally) ≥ minAmount. */
function matchesPurchase(rule: SavingRuleInput, t: Txn, withMin = true): boolean {
  if (!isSpendDebit(t)) return false;
  if (!rule.match && !rule.category) return false;
  if (rule.match && !t.merchant.toLowerCase().includes(rule.match.trim().toLowerCase())) return false;
  if (rule.category && t.category !== rule.category) return false;
  if (withMin && rule.minAmount != null && t.amount < rule.minAmount) return false;
  return true;
}

const REFUND_WORDS = /refund|reversal|\breturn|cash\s*back|cashback/i;

/**
 * A credit that gives money back: an attributed refund (merchant has spend debits) or one whose
 * text says so. The generic "Income/refund" merchant bucket (salary lands there too) isn't evidence.
 */
export function isRefundCredit(t: Txn, attributedRefunds: ReadonlySet<string>): boolean {
  if (t.direction !== "credit" || t.category !== "income") return false;
  if (attributedRefunds.has(t.id)) return true;
  const merchant = merchantKey(t.merchant) === "income/refund" ? "" : t.merchant;
  return REFUND_WORDS.test(`${merchant} ${t.descriptionRaw}`);
}

/** Cents to the next multiple of `roundTo` dollars (0 for an exact multiple). */
export function roundUpGap(amount: number, roundTo: number): number {
  const cents = Math.round(amount * 100);
  const step = Math.round(roundTo * 100);
  if (step <= 0) return 0;
  const rem = cents % step;
  return rem === 0 ? 0 : (step - rem) / 100;
}

/** Does a transaction count for a rule (date window aside)? Returns what it earns, or null. */
export function ruleEarns(rule: SavingRuleInput, t: Txn, isIncome: boolean, isRefund = false, paydayDefaultMin = PAYDAY_DEFAULT_MIN): number | null {
  const positive = (n: number) => (n > 0 ? n : null);
  switch (rule.kind) {
    case "per_purchase":
      return matchesPurchase(rule, t) ? rule.amount : null;
    case "percent_of_purchase":
      return matchesPurchase(rule, t) ? positive(round2((t.amount * rule.amount) / 100)) : null;
    case "round_up":
      return isSpendDebit(t) && rule.roundTo ? positive(round2(roundUpGap(t.amount, rule.roundTo) * (rule.multiplier ?? 1))) : null;
    case "payday":
      if (!isIncome) return null;
      if (t.amount < (rule.minAmount ?? paydayDefaultMin)) return null;
      return round2((t.amount * rule.amount) / 100);
    case "refund":
      if (!isRefund) return null;
      if (rule.minAmount != null && t.amount < rule.minAmount) return null;
      return positive(round2((t.amount * rule.amount) / 100));
    default:
      return null;
  }
}

// ---------------------------------------------------------------- synthetic hits

/** `start`'s day of the month, k months later, clamped to that month's last day. */
function sameDayMonthsLater(start: string, k: number): string {
  const m = addMonths(monthOf(start), k);
  const day = Math.min(+start.slice(8, 10), daysInMonth(m));
  return `${m}-${String(day).padStart(2, "0")}`;
}

/** schedule: startsOn, then every cadence step, up to today. */
export function scheduleDates(startsOn: string, cadence: RuleCadence, today: string): string[] {
  const out: string[] = [];
  for (let k = 0; k < 5000; k++) {
    const d = cadence === "month" ? sameDayMonthsLater(startsOn, k) : addDays(startsOn, k * (cadence === "week" ? 7 : 14));
    if (d > today) break;
    out.push(d);
  }
  return out;
}

/** challenge_52: [date, amount] per week reached so far. */
export function challengeWeeks(startsOn: string, step: number, reverse: boolean, today: string): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (let n = 1; n <= CHALLENGE_WEEKS; n++) {
    const d = addDays(startsOn, 7 * (n - 1));
    if (d > today) break;
    out.push([d, round2((reverse ? CHALLENGE_WEEKS + 1 - n : n) * step)]);
  }
  return out;
}

/** challenge_365 (0017): [date, amount] per day reached so far (day n = startsOn + n − 1 earns n × step, or (366 − n) × step reversed). */
export function challengeDays(startsOn: string, step: number, reverse: boolean, today: string): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (let n = 1; n <= CHALLENGE_DAYS; n++) {
    const d = addDays(startsOn, n - 1);
    if (d > today) break;
    out.push([d, round2((reverse ? CHALLENGE_DAYS + 1 - n : n) * step)]);
  }
  return out;
}

type Period = { start: string; end: string };
const periodOf = (d: string, cadence: RuleCadence): Period => {
  if (cadence === "month") return { start: monthStart(monthOf(d)), end: monthEnd(monthOf(d)) };
  const s = weekStart(d);
  return { start: s, end: addDays(s, 6) };
};
const shiftPeriod = (p: Period, cadence: RuleCadence, n: number): Period =>
  cadence === "month" ? periodOf(addMonths(monthOf(p.start), n) + "-01", cadence) : periodOf(addDays(p.start, 7 * n), cadence);

/**
 * spend_less: [period end, earned] per completed period starting on/after startsOn.
 * `rows` = usable base-currency rows (any dates). Baseline: the rule's, else the average
 * of the 3 full periods before startsOn (null when there's no row before startsOn).
 */
export function spendLessPeriods(rule: SavingRuleInput, rows: readonly Txn[], today: string): Array<[string, number]> {
  const cadence: RuleCadence = rule.cadence === "month" ? "month" : "week";
  const spent = (p: Period) => rows.filter((t) => t.postedOn >= p.start && t.postedOn <= p.end && matchesPurchase(rule, t, false)).reduce((s, t) => s + t.amount, 0);
  let baseline = rule.baseline ?? null;
  const containing = periodOf(rule.startsOn, cadence);
  if (baseline === null) {
    if (!rows.some((t) => t.postedOn < rule.startsOn)) return [];
    baseline = [1, 2, 3].reduce((s, i) => s + spent(shiftPeriod(containing, cadence, -i)), 0) / 3;
  }
  const out: Array<[string, number]> = [];
  let p = containing.start < rule.startsOn ? shiftPeriod(containing, cadence, 1) : containing;
  for (let i = 0; i < 2000 && p.end < today; i++, p = shiftPeriod(p, cadence, 1)) {
    const earned = round2(Math.max(0, baseline - spent(p)));
    if (earned > 0) out.push([p.end, earned]);
  }
  return out;
}

/** The detected recurring charge a cancelled_subscription rule points at (exact merchant first, else contains). */
export function findSubscription(match: string, recurring: readonly Recurring[]): Recurring | null {
  const k = merchantKey(match);
  if (!k) return null;
  return recurring.find((r) => r.merchantKey === k) ?? [...recurring].filter((r) => r.merchantKey.includes(k)).sort((a, b) => b.monthlyAmount - a.monthlyAmount)[0] ?? null;
}

/** cancelled_subscription: the dates it earns (expected charge that never came, then monthly). */
export function cancelledSubscriptionDates(rule: SavingRuleInput, recurring: readonly Recurring[], today: string): string[] {
  const r = rule.match ? findSubscription(rule.match, recurring) : null;
  if (!r) return [];
  const out: string[] = [];
  for (let k = 0; k < 1000; k++) {
    const d = sameDayMonthsLater(r.nextExpectedOn, k);
    if (addDays(d, CANCELLED_GRACE_DAYS) > today) break;
    if (d >= rule.startsOn) out.push(d);
  }
  return out;
}

// ---------------------------------------------------------------- hits

/**
 * Every hit: (transaction, rule) pairs that earn something, plus synthetic hits for
 * schedule / challenge / spend_less / cancelled subscriptions. Base currency, dated
 * on/after the rule's start and not after today. The single source of rule matching:
 * the stats and owed amounts are sums of these, and PennyVault reads them (no copy of
 * the logic). Newest first, then transaction/hit id, then rule order.
 * `logs` = the habit rules' "I did it" logs (0014; loaded by the caller, any rule's).
 * `weather` = recorded days at the user's weather place (0016; no row = no hit).
 * `globalPaused` = 0024 "pause all rules" ranges. A hit dated on a day its rule (or
 * every rule) was paused earns nothing and is dropped here, so every caller agrees.
 */
export function ruleHits(
  rules: readonly SavingRuleInput[],
  txns: readonly Txn[],
  currency: string,
  today: string,
  logs: readonly HabitLog[] = [],
  weather: readonly WeatherDay[] = [],
  globalPaused: readonly PauseRange[] = [],
): RuleHit[] {
  const rows = usable(txns, currency).filter((t) => t.postedOn <= today);
  const income = new Set(incomeTxns(rows).map((t) => t.id));
  const needsRefunds = rules.some((r) => r.kind === "refund");
  const attributed = needsRefunds ? new Set(spendEntries(rows).filter((e) => e.amount < 0).map((e) => e.txn.id)) : new Set<string>();
  const paydayMin = ruleLimits(currency).paydayDefaultMin;
  let recurring: Recurring[] | null = null;
  const out: RuleHit[] = [];
  const synth = (r: SavingRuleInput, postedOn: string, amount: number, hitId = `${r.id}:${postedOn}`) => {
    if (postedOn < r.startsOn || postedOn > today || !(amount > 0)) return;
    out.push({ hitId, kind: r.kind, transactionId: null, ruleId: r.id, goalId: r.goalId, amount: round2(amount), postedOn, merchant: null, txnAmount: null });
  };
  for (const r of rules) {
    if (TXN_RULE_KINDS.has(r.kind)) {
      for (const t of rows) {
        if (t.postedOn < r.startsOn) continue;
        const e = ruleEarns(r, t, income.has(t.id), needsRefunds && isRefundCredit(t, attributed), paydayMin);
        if (e === null) continue;
        out.push({ hitId: `${t.id}:${r.id}`, kind: r.kind, transactionId: t.id, ruleId: r.id, goalId: r.goalId, amount: e, postedOn: t.postedOn, merchant: t.merchant, txnAmount: t.amount });
      }
    } else if (r.kind === "schedule") {
      if (r.cadence) for (const d of scheduleDates(r.startsOn, r.cadence, today)) synth(r, d, r.amount);
    } else if (r.kind === "challenge_52") {
      for (const [d, a] of challengeWeeks(r.startsOn, r.amount, Boolean(r.reverse), today)) synth(r, d, a);
    } else if (r.kind === "challenge_365") {
      for (const [d, a] of challengeDays(r.startsOn, r.amount, Boolean(r.reverse), today)) synth(r, d, a);
    } else if (r.kind === "spend_less") {
      for (const [d, a] of spendLessPeriods(r, rows, today)) synth(r, d, a);
    } else if (r.kind === "cancelled_subscription") {
      recurring ??= detectRecurring(rows, currency, today);
      for (const d of cancelledSubscriptionDates(r, recurring, today)) synth(r, d, r.amount);
    } else if (r.kind === "habit") {
      for (const l of logs) if (l.ruleId === r.id) synth(r, l.loggedOn, r.amount, `${r.id}:${l.id}`);
    } else if (r.kind === "weather") {
      if (!r.condition) continue;
      const seen = new Set<string>();
      for (const d of weather) {
        // ≤ today − 1: a day is complete (and recorded) only after it ends.
        if (d.date >= today || seen.has(d.date) || !weatherDayHits(r.condition, r.threshold ?? null, d)) continue;
        seen.add(d.date);
        synth(r, d.date, r.amount);
      }
    }
  }
  const order = new Map(rules.map((r, i) => [r.id, i]));
  const paused = new Map(rules.map((r) => [r.id, [...rulePauseRanges(r), ...globalPaused]]));
  return out.filter((h) => !isPausedOn(paused.get(h.ruleId)!, h.postedOn)).sort(
    (a, b) =>
      b.postedOn.localeCompare(a.postedOn) || (a.transactionId ?? a.hitId).localeCompare(b.transactionId ?? b.hitId) || order.get(a.ruleId)! - order.get(b.ruleId)!,
  );
}

export function computeSavingRules(
  rules: readonly SavingRuleInput[],
  txns: readonly Txn[],
  settled: readonly SettledContribution[],
  currency: string,
  today: string,
  frozenWeeks: readonly string[] = [],
  logs: readonly HabitLog[] = [],
  weather: readonly WeatherDay[] = [],
  globalPaused: readonly PauseRange[] = [],
): SavingRulesResult {
  const monday = weekStart(today);
  const stats = new Map<string, RuleStats>();
  for (const r of rules) stats.set(r.id, { hitsThisWeek: 0, earnedThisWeek: 0, hits: 0, earned: 0 });
  for (const h of ruleHits(rules, txns, currency, today, logs, weather, globalPaused)) {
    const s = stats.get(h.ruleId)!;
    s.hits += 1;
    s.earned += h.amount;
    if (h.postedOn >= monday) {
      s.hitsThisWeek += 1;
      s.earnedThisWeek += h.amount;
    }
  }
  for (const [id, s] of stats) stats.set(id, { ...s, earned: round2(s.earned), earnedThisWeek: round2(s.earnedThisWeek) });

  const goalIds = [...new Set(rules.map((r) => r.goalId))];
  const owedByGoal = goalIds.map((goalId) => {
    const mine = rules.filter((r) => r.goalId === goalId);
    const since = mine.map((r) => r.startsOn).sort()[0];
    const earned = mine.reduce((s, r) => s + (stats.get(r.id)?.earned ?? 0), 0);
    const paid = settled.filter((c) => c.goalId === goalId && c.contributedOn >= since).reduce((s, c) => s + c.amount, 0);
    return { goalId, owed: round2(Math.max(0, earned - paid)) };
  });

  return { stats, owedByGoal, streak: noSpendStreak(txns, currency, today, frozenWeeks) };
}

// ---------------------------------------------------------------- safety (0024)

export type CappedOwed = { goalId: string; owed: number; capped: number };
export type WeeklyCapResult = { owedByGoal: CappedOwed[]; capped: number; movedThisWeek: number; capLeft: number | null };

/**
 * 0024 weekly move cap. movedThisWeek = Σ settled (rules + detected) contributions dated
 * Monday..today, every goal; capLeft = max(0, cap − movedThisWeek). Goals take from capLeft
 * in order: owed = min(owed, what's left), capped = the rest. Nothing is dropped: the capped
 * part stays in the tally (earned − moved) and is owed again once there is room.
 * cap null (or ≤ 0) = no cap: owed unchanged, capped 0, capLeft null.
 */
export function applyWeeklyCap(
  owedByGoal: ReadonlyArray<{ goalId: string; owed: number }>,
  settled: readonly SettledContribution[],
  cap: number | null,
  today: string,
): WeeklyCapResult {
  const monday = weekStart(today);
  const movedThisWeek = round2(settled.filter((c) => c.contributedOn >= monday && c.contributedOn <= today).reduce((s, c) => s + c.amount, 0));
  if (cap === null || !(cap > 0)) return { owedByGoal: owedByGoal.map((o) => ({ goalId: o.goalId, owed: o.owed, capped: 0 })), capped: 0, movedThisWeek, capLeft: null };
  const capLeft = round2(Math.max(0, cap - movedThisWeek));
  let room = capLeft;
  const out = owedByGoal.map((o) => {
    const owed = round2(Math.min(o.owed, room));
    room = round2(room - owed);
    return { goalId: o.goalId, owed, capped: round2(o.owed - owed) };
  });
  return { owedByGoal: out, capped: round2(out.reduce((s, o) => s + o.capped, 0)), movedThisWeek, capLeft };
}

export type SkippedReason = "paused" | "low_balance";

/**
 * 0024: why reminders (nudge email, pushes) skip the user right now. Paused wins.
 * low_balance needs a floor, a floor account and a stored balance below the floor.
 */
export function skippedReason(s: { rulesPaused: boolean; lowBalanceFloor: number | null; floorAccountId: string | null; floorBalance: number | null }): SkippedReason | null {
  if (s.rulesPaused) return "paused";
  if (s.lowBalanceFloor !== null && s.floorAccountId !== null && s.floorBalance !== null && s.floorBalance < s.lowBalanceFloor) return "low_balance";
  return null;
}

// ---------------------------------------------------------------- streak

/** A spend debit the user chose (not essential, not an automatic bill). */
export const isDiscretionary = (t: Txn) => isSpendDebit(t) && !isEssential(t.category) && !STREAK_IGNORED.has(t.category);

/**
 * Consecutive discretionary-free days ending at min(yesterday, newest
 * transaction date), so a statement that hasn't arrived yet doesn't count as
 * days of not spending. Days before the first transaction in the window don't
 * count either. best90 = the longest such run in the last 90 days. Days in a
 * frozen week (`frozenWeeks` = Mondays) count as discretionary-free.
 */
export function noSpendStreak(txns: readonly Txn[], currency: string, today: string, frozenWeeks: readonly string[] = [], frozenDays: readonly string[] = []): Streak {
  const { current, best90, through } = dailyStreakDetail(txns, currency, today, { frozenWeeks, frozenDays });
  return { current, best90, through };
}

export type DailyStreakOpts = { frozenWeeks?: readonly string[]; frozenDays?: readonly string[]; weekendsOff?: boolean };
/** The most recent spend day that ended a run (`previousLength` counted days before it). */
export type DailyBreak = { day: string; previousLength: number };

const isWeekend = (d: string) => {
  const w = new Date(`${d}T00:00:00Z`).getUTCDay();
  return w === 0 || w === 6;
};

/**
 * 0023: `noSpendStreak` plus PennyVault options. `frozenDays` (daily repairs)
 * count as discretionary-free like frozen weeks; `weekendsOff` skips Saturdays
 * and Sundays (spend on them never breaks the run, and they add no days).
 * `lastBreak` = the latest spend day that ended a run of ≥ 1 counted day.
 */
export function dailyStreakDetail(txns: readonly Txn[], currency: string, today: string, opts: DailyStreakOpts = {}): Streak & { lastBreak: DailyBreak | null } {
  const yesterday = addDays(today, -1);
  const windowStart = addDays(today, -STREAK_WINDOW_DAYS);
  const rows = usable(txns, currency).filter((t) => t.postedOn >= windowStart && t.postedOn <= yesterday);
  if (!rows.length) return { current: 0, best90: 0, through: null, lastBreak: null };
  const frozen = new Set(opts.frozenWeeks ?? []);
  const frozenDay = new Set(opts.frozenDays ?? []);
  const first = rows.reduce((m, t) => (t.postedOn < m ? t.postedOn : m), rows[0].postedOn);
  const through = rows.reduce((m, t) => (t.postedOn > m ? t.postedOn : m), rows[0].postedOn);
  const spendDays = new Set(
    rows
      .filter(isDiscretionary)
      .map((t) => t.postedOn)
      .filter((d) => !frozen.has(weekStart(d)) && !frozenDay.has(d)),
  );
  let best = 0;
  let run = 0;
  let lastBreak: DailyBreak | null = null;
  const n = daysBetween(first, through);
  for (let i = 0; i <= n; i++) {
    const d = addDays(first, i);
    if (opts.weekendsOff && isWeekend(d)) continue;
    if (spendDays.has(d)) {
      if (run > 0) lastBreak = { day: d, previousLength: run };
      run = 0;
    } else run += 1;
    best = Math.max(best, run);
  }
  return { current: run, best90: best, through, lastBreak };
}

/**
 * 0015 friend challenges: days in [from, min(to, through)] with no discretionary
 * spend debit, where through = min(yesterday, newest transaction date) exactly as
 * in `noSpendStreak` (unposted days don't count). Frozen weeks count as spend-free.
 */
export function noSpendDaysIn(txns: readonly Txn[], currency: string, today: string, from: string, to: string, frozenWeeks: readonly string[] = []): number {
  const yesterday = addDays(today, -1);
  const rows = usable(txns, currency).filter((t) => t.postedOn <= yesterday);
  if (!rows.length) return 0;
  const through = rows.reduce((m, t) => (t.postedOn > m ? t.postedOn : m), rows[0].postedOn);
  const end = to < through ? to : through;
  if (end < from) return 0;
  const frozen = new Set(frozenWeeks);
  const spendDays = new Set(rows.filter(isDiscretionary).map((t) => t.postedOn).filter((d) => !frozen.has(weekStart(d))));
  let days = 0;
  for (let i = 0, n = daysBetween(from, end); i <= n; i++) if (!spendDays.has(addDays(from, i))) days++;
  return days;
}

/**
 * The week (its Monday) a streak freeze should cover: the most recent week in the
 * streak window (up to yesterday) with a discretionary spend day that isn't frozen
 * yet, else the current week. null = that week is already frozen.
 */
export function freezeTarget(txns: readonly Txn[], currency: string, today: string, frozenWeeks: readonly string[]): string | null {
  const frozen = new Set(frozenWeeks);
  const yesterday = addDays(today, -1);
  const windowStart = addDays(today, -STREAK_WINDOW_DAYS);
  const missed = usable(txns, currency)
    .filter((t) => t.postedOn >= windowStart && t.postedOn <= yesterday && isDiscretionary(t))
    .map((t) => weekStart(t.postedOn))
    .filter((w) => !frozen.has(w))
    .sort();
  if (missed.length) return missed[missed.length - 1];
  const current = weekStart(today);
  return frozen.has(current) ? null : current;
}

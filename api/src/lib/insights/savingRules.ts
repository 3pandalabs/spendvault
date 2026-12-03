// Saving rules (0011, PennyVault stage 1): turn the user's own spending into a
// tally owed to their savings goals. Pure (no env/db). SpendVault never moves
// money: "owed" is what the rules earned minus what the user already said they
// moved ("settled" contributions, source = "rules").
//
//   per_purchase: every spend debit (isSpendDebit: not NON_SPEND) whose merchant
//     contains `match` (case-insensitive) and/or whose category = `category`
//     (both set → both must match), amount ≥ minAmount when set → `amount` per hit.
//   payday: every income credit (incomeTxns: attributed refunds excluded)
//     ≥ minAmount (default 200) → `amount` percent of it, rounded to cents.
//   Only rows in `currency` (the user's base currency), not superseded, posted
//   on/after the rule's startsOn and on/before today count.
//
// No-spend streak: a day is "discretionary-free" when it has no spend debit in
// a discretionary category = not essential (CATEGORIES[*].essential) and not an
// automatic bill (subscriptions, fees_charges). Groceries, rent, utilities,
// fuel etc. never break a streak.

import { addDays, daysBetween, incomeTxns, isEssential, isSpendDebit, round2, usable, type Txn } from "./util.js";

export type SavingRuleKind = "per_purchase" | "payday";

export const MAX_SAVING_RULES = 10;
export const PAYDAY_DEFAULT_MIN = 200;
export const PAYDAY_MAX_PCT = 50;
export const PER_PURCHASE_MAX = 10_000;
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
};

export type RuleStats = { hitsThisWeek: number; earnedThisWeek: number; hits: number; earned: number };

export type SettledContribution = { goalId: string; amount: number; contributedOn: string };

export type SavingRulesResult = {
  stats: Map<string, RuleStats>;
  owedByGoal: Array<{ goalId: string; owed: number }>;
  streak: Streak;
};

export type Streak = { current: number; best90: number; through: string | null };

/** One transaction counting toward one rule (GET /saving-rules/hits; the stats are built from these). */
export type RuleHit = { transactionId: string; ruleId: string; goalId: string; amount: number; postedOn: string; merchant: string; txnAmount: number };

/** Monday of `today`'s week. */
export function weekStart(today: string): string {
  const w = new Date(`${today}T00:00:00Z`).getUTCDay();
  return addDays(today, -((w + 6) % 7));
}

/** Does a transaction count for a rule (date window aside)? Returns what it earns, or null. */
export function ruleEarns(rule: SavingRuleInput, t: Txn, isIncome: boolean): number | null {
  if (rule.kind === "per_purchase") {
    if (!isSpendDebit(t)) return null;
    if (!rule.match && !rule.category) return null;
    if (rule.match && !t.merchant.toLowerCase().includes(rule.match.trim().toLowerCase())) return null;
    if (rule.category && t.category !== rule.category) return null;
    if (rule.minAmount != null && t.amount < rule.minAmount) return null;
    return rule.amount;
  }
  if (!isIncome) return null;
  if (t.amount < (rule.minAmount ?? PAYDAY_DEFAULT_MIN)) return null;
  return round2((t.amount * rule.amount) / 100);
}

/**
 * Every (transaction, rule) pair that earns something: base currency, posted on/after
 * the rule's start and not after today. The single source of rule matching: the stats
 * and owed amounts are sums of these, and PennyVault reads them (no copy of the logic).
 * Newest first, then rule order.
 */
export function ruleHits(rules: readonly SavingRuleInput[], txns: readonly Txn[], currency: string, today: string): RuleHit[] {
  const rows = usable(txns, currency).filter((t) => t.postedOn <= today);
  const income = new Set(incomeTxns(rows).map((t) => t.id));
  const out: RuleHit[] = [];
  for (const r of rules) {
    for (const t of rows) {
      if (t.postedOn < r.startsOn) continue;
      const e = ruleEarns(r, t, income.has(t.id));
      if (e === null) continue;
      out.push({ transactionId: t.id, ruleId: r.id, goalId: r.goalId, amount: e, postedOn: t.postedOn, merchant: t.merchant, txnAmount: t.amount });
    }
  }
  const order = new Map(rules.map((r, i) => [r.id, i]));
  return out.sort((a, b) => b.postedOn.localeCompare(a.postedOn) || a.transactionId.localeCompare(b.transactionId) || order.get(a.ruleId)! - order.get(b.ruleId)!);
}

export function computeSavingRules(
  rules: readonly SavingRuleInput[],
  txns: readonly Txn[],
  settled: readonly SettledContribution[],
  currency: string,
  today: string,
): SavingRulesResult {
  const monday = weekStart(today);
  const stats = new Map<string, RuleStats>();
  for (const r of rules) stats.set(r.id, { hitsThisWeek: 0, earnedThisWeek: 0, hits: 0, earned: 0 });
  for (const h of ruleHits(rules, txns, currency, today)) {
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

  return { stats, owedByGoal, streak: noSpendStreak(txns, currency, today) };
}

/** A spend debit the user chose (not essential, not an automatic bill). */
export const isDiscretionary = (t: Txn) => isSpendDebit(t) && !isEssential(t.category) && !STREAK_IGNORED.has(t.category);

/**
 * Consecutive discretionary-free days ending at min(yesterday, newest
 * transaction date), so a statement that hasn't arrived yet doesn't count as
 * days of not spending. Days before the first transaction in the window don't
 * count either. best90 = the longest such run in the last 90 days.
 */
export function noSpendStreak(txns: readonly Txn[], currency: string, today: string): Streak {
  const yesterday = addDays(today, -1);
  const windowStart = addDays(today, -STREAK_WINDOW_DAYS);
  const rows = usable(txns, currency).filter((t) => t.postedOn >= windowStart && t.postedOn <= yesterday);
  if (!rows.length) return { current: 0, best90: 0, through: null };
  const first = rows.reduce((m, t) => (t.postedOn < m ? t.postedOn : m), rows[0].postedOn);
  const through = rows.reduce((m, t) => (t.postedOn > m ? t.postedOn : m), rows[0].postedOn);
  const spendDays = new Set(rows.filter(isDiscretionary).map((t) => t.postedOn));
  let best = 0;
  let run = 0;
  const n = daysBetween(first, through);
  for (let i = 0; i <= n; i++) {
    const d = addDays(first, i);
    run = spendDays.has(d) ? 0 : run + 1;
    best = Math.max(best, run);
  }
  return { current: run, best90: best, through };
}

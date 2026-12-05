// 0024 payday split (PennyVault batch 4A). Pure (no env/db).
// The user's own plan for sharing a paycheck between goals: every number is theirs
// (a percent or an amount per line). SpendVault never moves money or suggests amounts.
// lastPayday reuses the income detection the `payday` rule uses (incomeTxns: attributed
// refunds excluded; base currency, usable rows).

import { PAYDAY_LOOKBACK_DAYS } from "./period.js";
import { ruleLimits } from "./savingRules.js";
import { addDays, incomeTxns, round2, usable, type Txn } from "./util.js";

export type PaydaySplitLine = { goalId: string; pct: number | null; amount: number | null };
export type LastPayday = { date: string; amount: number; transactionId: string };

export const MAX_SPLIT_LINES = 20;
export const SPLIT_PCT_MIN = 0.01;
export const SPLIT_PCT_MAX = 100;

/** Validation: one of pct/amount per line, ranges, Σ pct ≤ 100, goals unique. Unknown goals are the caller's 404. */
export function checkSplit(lines: readonly PaydaySplitLine[], currency: string): string | null {
  if (lines.length > MAX_SPLIT_LINES) return "too_many_lines";
  const max = ruleLimits(currency).splitAmountMax;
  const seen = new Set<string>();
  let pct = 0;
  for (const l of lines) {
    if ((l.pct === null) === (l.amount === null)) return "invalid_split_line";
    if (l.pct !== null && !(l.pct >= SPLIT_PCT_MIN && l.pct <= SPLIT_PCT_MAX)) return "invalid_split_line";
    if (l.amount !== null && !(l.amount >= 0.01 && l.amount <= max)) return "invalid_split_line";
    if (seen.has(l.goalId)) return "duplicate_goal";
    seen.add(l.goalId);
    pct += l.pct ?? 0;
  }
  return round2(pct) > 100 ? "split_over_100" : null;
}

/** The stored JSON → lines (anything malformed dropped). */
export function parseSplit(raw: unknown): PaydaySplitLine[] {
  if (!Array.isArray(raw)) return [];
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return raw.flatMap((x) => (x && typeof x === "object" && typeof (x as { goalId?: unknown }).goalId === "string" ? [{ goalId: (x as { goalId: string }).goalId, pct: num((x as { pct?: unknown }).pct), amount: num((x as { amount?: unknown }).amount) }] : []));
}

/**
 * The latest income credit ≥ min in the last PAYDAY_LOOKBACK_DAYS (62) days up to today;
 * ties on the date → the larger amount. min null → the currency's payday minimum.
 */
export function lastPayday(txns: readonly Txn[], currency: string, today: string, min: number | null = null): LastPayday | null {
  const floor = min ?? ruleLimits(currency).paydayDefaultMin;
  const from = addDays(today, -PAYDAY_LOOKBACK_DAYS);
  const best = incomeTxns(usable(txns, currency))
    .filter((t) => t.postedOn >= from && t.postedOn <= today && t.amount >= floor)
    .sort((a, b) => b.postedOn.localeCompare(a.postedOn) || b.amount - a.amount || a.id.localeCompare(b.id))[0];
  return best ? { date: best.postedOn, amount: round2(best.amount), transactionId: best.id } : null;
}

/** Each line with plannedAmount = its amount, or pct % of the payday (null without one). */
export function splitPlan(lines: readonly PaydaySplitLine[], payday: LastPayday | null) {
  return lines.map((l) => ({ ...l, plannedAmount: l.amount !== null ? l.amount : payday && l.pct !== null ? round2((payday.amount * l.pct) / 100) : null }));
}

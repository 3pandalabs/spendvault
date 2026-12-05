// PennyVault streak math (0023): weekly saving streak, break detection, the 48 h
// repair window, milestone tiers and earned freezes. Pure (no env/db).
// The weekly bar is the user's OWN number; nothing here is shown to anyone else.
import { addDays, daysBetween, round2 } from "../insights/util.js";
import { weekStart, type DailyBreak } from "../insights/savingRules.js";

export type StreakKind = "daily" | "weekly";
export const STREAK_KINDS = ["daily", "weekly"] as const;

export const REPAIR_WINDOW_MS = 48 * 3_600_000;
/** A run shorter than this breaking isn't a "break" (no repair window, no partner email). */
export const BREAK_MIN_LENGTH: Record<StreakKind, number> = { daily: 3, weekly: 2 };
/** A daily break is only recorded while it is this fresh (late statements don't open old windows). */
export const DAILY_BREAK_MAX_AGE_DAYS = 2;
export const WEEKLY_WINDOW_WEEKS = 104;

export const EARNED_FREEZES_MAX = 3;
export const MILESTONE_TIERS: Record<StreakKind, readonly number[]> = { daily: [7, 14, 30, 60, 90], weekly: [4, 8, 13, 26, 52] };
export const tierId = (kind: StreakKind, length: number) => `${kind}_${length}`;

/** One own contribution: its date (contributed_on) and signed amount. */
export type DatedAmount = { date: string; amount: number };

export type WeeklyStreak = {
  barSet: boolean;
  current: number;
  best: number;
  thisWeek: string;
  thisWeekMet: boolean;
  thisWeekPercent: number;
  /** The last complete week missed the bar and ended a run (repair candidate). */
  lastBreak: { week: string; previousLength: number } | null;
};

/** Σ amount per week (Monday key). */
export function weekTotals(rows: readonly DatedAmount[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) m.set(weekStart(r.date), round2((m.get(weekStart(r.date)) ?? 0) + r.amount));
  return m;
}

/**
 * Weekly saving streak: week counts when its total ≥ bar, or it is frozen.
 * `current` = run ending at the last complete week, +1 if this week already
 * counts. Weeks before the first contribution's week don't count.
 */
export function weeklyStreak(rows: readonly DatedAmount[], bar: number | null, today: string, frozenWeeks: Iterable<string> = []): WeeklyStreak {
  const thisWeek = weekStart(today);
  const empty: WeeklyStreak = { barSet: bar !== null, current: 0, best: 0, thisWeek, thisWeekMet: false, thisWeekPercent: 0, lastBreak: null };
  if (bar === null || !(bar > 0)) return { ...empty, barSet: false };
  const totals = weekTotals(rows.filter((r) => r.date <= today));
  const frozen = new Set(frozenWeeks);
  const met = (w: string) => frozen.has(w) || (totals.get(w) ?? 0) >= bar - 1e-9;
  const thisTotal = totals.get(thisWeek) ?? 0;
  const thisWeekMet = met(thisWeek);
  const thisWeekPercent = Math.max(0, Math.min(100, Math.floor((100 * thisTotal) / bar + 1e-9)));
  const firstData = [...totals.keys()].sort()[0];
  const windowStart = addDays(thisWeek, -7 * WEEKLY_WINDOW_WEEKS);
  const start = firstData && firstData > windowStart ? firstData : windowStart;
  if (!firstData) return { ...empty, thisWeekMet, thisWeekPercent };
  let run = 0;
  let best = 0;
  let lastBreak: WeeklyStreak["lastBreak"] = null;
  const lastComplete = addDays(thisWeek, -7);
  for (let w = start; w <= lastComplete; w = addDays(w, 7)) {
    if (met(w)) run += 1;
    else {
      lastBreak = run > 0 ? { week: w, previousLength: run } : lastBreak;
      run = 0;
    }
    best = Math.max(best, run);
  }
  const current = run + (thisWeekMet ? 1 : 0);
  best = Math.max(best, current);
  // Only a miss in the LAST complete week is a fresh break.
  const fresh = lastBreak && lastBreak.week === lastComplete ? lastBreak : null;
  return { barSet: true, current, best, thisWeek, thisWeekMet, thisWeekPercent, lastBreak: fresh };
}

/** The break to record now, or null (too short, or too old to open a window). */
export function freshBreak(kind: StreakKind, b: DailyBreak | { week: string; previousLength: number } | null, today: string): { missed: string; previousLength: number } | null {
  if (!b || b.previousLength < BREAK_MIN_LENGTH[kind]) return null;
  if ("day" in b) return daysBetween(b.day, today) <= DAILY_BREAK_MAX_AGE_DAYS ? { missed: b.day, previousLength: b.previousLength } : null;
  return { missed: b.week, previousLength: b.previousLength };
}

/** Window state for a recorded break at `now`. */
export function repairWindow(brokenAt: Date, now: Date): { open: boolean; expiresAt: Date } {
  const expiresAt = new Date(brokenAt.getTime() + REPAIR_WINDOW_MS);
  return { open: now.getTime() < expiresAt.getTime(), expiresAt };
}

/**
 * Has the missed condition been met AFTER the break (server rows by created_at)?
 * daily: any positive own contribution or habit log since; weekly: own
 * contributions since sum to ≥ the bar.
 */
export function repairConditionMet(kind: StreakKind, since: { contributions: readonly number[]; habitLogs: number }, bar: number | null): boolean {
  if (kind === "daily") return since.habitLogs > 0 || since.contributions.some((a) => a > 0);
  if (bar === null || !(bar > 0)) return false;
  return since.contributions.reduce((s, a) => s + a, 0) >= bar - 1e-9;
}

/** Tiers reached by a streak of `current` (ids). */
export function tiersReached(kind: StreakKind, current: number): string[] {
  return MILESTONE_TIERS[kind].filter((t) => current >= t).map((t) => tierId(kind, t));
}

/** Earned freezes still held: granted − used, never below 0. */
export const earnedLeft = (granted: number, used: number) => Math.max(0, Math.min(EARNED_FREEZES_MAX, granted - used));

/**
 * For new tiers in order: each grants a freeze while fewer than the cap are
 * held (a tier reached at the cap grants nothing). Returns grant flags.
 */
export function grantNewTiers(newTiers: readonly string[], held: number): Array<{ tier: string; granted: boolean }> {
  let h = held;
  return newTiers.map((tier) => {
    const granted = h < EARNED_FREEZES_MAX;
    if (granted) h += 1;
    return { tier, granted };
  });
}

/** Weekly freeze target: the latest complete missed, unfrozen week since the first data; else this week (null = already frozen). */
export function weeklyFreezeTarget(rows: readonly DatedAmount[], bar: number | null, today: string, frozenWeeks: Iterable<string>): string | null {
  const frozen = new Set(frozenWeeks);
  const thisWeek = weekStart(today);
  if (bar !== null && bar > 0) {
    const totals = weekTotals(rows.filter((r) => r.date <= today));
    const first = [...totals.keys()].sort()[0];
    const windowStart = addDays(thisWeek, -7 * WEEKLY_WINDOW_WEEKS);
    if (first) {
      for (let w = addDays(thisWeek, -7); w >= first && w >= windowStart; w = addDays(w, -7)) {
        if (!frozen.has(w) && (totals.get(w) ?? 0) < bar - 1e-9) return w;
      }
    }
  }
  return frozen.has(thisWeek) ? null : thisWeek;
}

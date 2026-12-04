// Budget month (0017): when the user's "month" starts. Pure (no env/db).
//
// A period with start day d (1..28) runs from day d of month M to day d − 1 of
// month M + 1 and is keyed M (the month it starts in). That span is exactly
// daysInMonth(M) long, so shifting every date back by d − 1 days maps the
// period onto calendar month M one-to-one. The month-based analytics
// (dashboard.ts, budgets.ts, periodDigest.ts) therefore run unchanged on
// shifted dates; callers shift in (`shiftTxns`, `shiftDate`) and shift any
// date they return back out (`unshiftDate`). d = 1 is the calendar month and
// shifts nothing.

import { ruleLimits } from "./savingRules.js";
import { addDays, dayLabel, incomeTxns, monthEnd, monthLabel, monthOf, monthStart, usable, type Txn } from "./util.js";

export type MonthStart = { kind: "calendar" } | { kind: "day"; day: number } | { kind: "payday" };
export type PeriodBasis = "calendar" | "day" | "payday" | "payday_not_found";
export type PeriodBasisInfo = { startDay: number; basis: PeriodBasis; paydayOn: string | null };
export type Period = PeriodBasisInfo & { month: string; start: string; end: string; label: string };

export const CALENDAR: MonthStart = { kind: "calendar" };
export const MAX_START_DAY = 28;
/** Payday = the latest qualifying income credit within this many days. */
export const PAYDAY_LOOKBACK_DAYS = 62;

const clampDay = (d: number) => Math.min(MAX_START_DAY, Math.max(1, Math.trunc(d)));

/** The stored columns → the setting (anything unknown → calendar). */
export function monthStartOf(kind: string | null | undefined, day: number | null | undefined): MonthStart {
  if (kind === "payday") return { kind: "payday" };
  if (kind === "day" && day && day >= 1 && day <= MAX_START_DAY) return { kind: "day", day: Math.trunc(day) };
  return CALENDAR;
}

/**
 * Dates of income credits that look like pay: `incomeTxns` (attributed refunds
 * excluded) ≥ the currency's payday minimum, within PAYDAY_LOOKBACK_DAYS up to
 * `today`, oldest first.
 */
export function paydayDates(txns: readonly Txn[], currency: string, today: string): string[] {
  const min = ruleLimits(currency).paydayDefaultMin;
  const from = addDays(today, -PAYDAY_LOOKBACK_DAYS);
  return incomeTxns(usable(txns, currency))
    .filter((t) => t.amount >= min && t.postedOn >= from && t.postedOn <= today)
    .map((t) => t.postedOn)
    .sort();
}

/** The setting + candidate payday dates → the start day in use. `payday` uses the latest date (29–31 → 28). */
export function resolveMonthStart(ms: MonthStart, incomeDates: readonly string[] = []): PeriodBasisInfo {
  if (ms.kind === "day") return { startDay: clampDay(ms.day), basis: "day", paydayOn: null };
  if (ms.kind === "payday") {
    const latest = [...incomeDates].sort().at(-1);
    if (!latest) return { startDay: 1, basis: "payday_not_found", paydayOn: null };
    return { startDay: clampDay(+latest.slice(8, 10)), basis: "payday", paydayOn: latest };
  }
  return { startDay: 1, basis: "calendar", paydayOn: null };
}

const shiftOf = (startDay: number) => clampDay(startDay) - 1;

/** Real date → the shifted date whose calendar month is the period key. */
export const shiftDate = (d: string, startDay: number) => (startDay <= 1 ? d : addDays(d, -shiftOf(startDay)));
/** Shifted date → real date. */
export const unshiftDate = (d: string, startDay: number) => (startDay <= 1 ? d : addDays(d, shiftOf(startDay)));

/** Rows with `postedOn` shifted (same objects when startDay is 1). */
export function shiftTxns<T extends { postedOn: string }>(txns: readonly T[], startDay: number): T[] {
  if (startDay <= 1) return txns as T[];
  return txns.map((t) => ({ ...t, postedOn: shiftDate(t.postedOn, startDay) }));
}

/** The period key (YYYY-MM) a real date falls in. */
export const periodKeyOf = (d: string, startDay: number) => monthOf(shiftDate(d, startDay));

/** First and last real date of the period keyed `month`. */
export function periodBounds(month: string, startDay: number): { start: string; end: string } {
  return { start: unshiftDate(monthStart(month), startDay), end: unshiftDate(monthEnd(month), startDay) };
}

/** "December 2026", or "25 Nov – 24 Dec 2026" (year on the start too when it differs). */
export function periodLabel(month: string, startDay: number): string {
  if (startDay <= 1) return monthLabel(month);
  const { start, end } = periodBounds(month, startDay);
  return `${dayLabel(start, start.slice(0, 4) !== end.slice(0, 4))} – ${dayLabel(end)}`;
}

/**
 * Tag for keys that must survive small payday moves (monthly digest claim,
 * over-budget dedupe): none for calendar months, `p` for payday (the payday can
 * move a day or two between months; the key must not), `d<day>` for a set day.
 */
export const periodTag = (info: { startDay: number; basis: string }): string | null =>
  info.startDay <= 1 ? null : info.basis === "payday" ? "p" : `d${info.startDay}`;

/** The full Period for a key under a resolved start. */
export function periodOfKey(month: string, info: PeriodBasisInfo): Period {
  const { start, end } = periodBounds(month, info.startDay);
  return { ...info, month, start, end, label: periodLabel(month, info.startDay) };
}

/** The period `date` falls in, for a setting and the candidate payday dates (paydayDates). */
export function periodFor(date: string, monthStart: MonthStart, incomeDates: readonly string[] = []): Period {
  const info = resolveMonthStart(monthStart, incomeDates);
  return periodOfKey(periodKeyOf(date, info.startDay), info);
}

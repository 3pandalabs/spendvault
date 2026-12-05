// 0024 goal kinds (PennyVault batch 4A). Pure (no env/db).
//   standard: the 0003 goal.
//   maybuy: an item the user is thinking about (plain text) + their own decide-by date and decision.
//   bill: a fund for a repeating bill. Due dates step from an anchor (the first due date);
//     "I paid it" closes the current cycle (its due date is paid) and progress restarts.
// SpendVault never moves money and never suggests amounts: every number here is the user's.

import { addDays, addMonths, daysInMonth, monthOf } from "./util.js";

export const GOAL_KINDS = ["standard", "maybuy", "bill"] as const;
export type GoalKind = (typeof GOAL_KINDS)[number];
export const MAYBUY_DECISIONS = ["bought", "passed", "waiting"] as const;
export type MaybuyDecision = (typeof MAYBUY_DECISIONS)[number];
export const BILL_EVERY = ["month", "quarter", "year", "days"] as const;
export type BillEvery = (typeof BILL_EVERY)[number];
export type Recurrence = { every: BillEvery; days: number | null };

export const ITEM_MAX = 120;
export const RECURRENCE_DAYS_MAX = 366;
export const DUE_DAY_MAX = 31;
/** Paid cycles returned per goal (newest first). */
export const CYCLES_SHOWN = 24;

export const goalKindOf = (k: string | null | undefined): GoalKind => ((GOAL_KINDS as readonly string[]).includes(k ?? "") ? (k as GoalKind) : "standard");

const MONTH_STEP: Record<Exclude<BillEvery, "days">, number> = { month: 1, quarter: 3, year: 12 };

/** `day` of month `ym` (YYYY-MM), clamped to the month's last day. */
function dayIn(ym: string, day: number): string {
  return `${ym}-${String(Math.min(day, daysInMonth(ym))).padStart(2, "0")}`;
}

/** Validation for a bill's recurrence + dueDay. Returns an error code or null. */
export function checkRecurrence(r: Recurrence | null, dueDay: number | null, hasFirstDue: boolean): string | null {
  if (!r) return "recurrence_required";
  if (!(BILL_EVERY as readonly string[]).includes(r.every)) return "invalid_recurrence";
  if (r.every === "days") {
    if (r.days === null || !Number.isInteger(r.days) || r.days < 1 || r.days > RECURRENCE_DAYS_MAX) return "invalid_recurrence";
    return null;
  }
  if (dueDay === null) return hasFirstDue ? null : "due_day_required";
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > DUE_DAY_MAX) return "invalid_due_day";
  return null;
}

/**
 * The first due date (anchor): `firstDueOn` when given; else (month|quarter|year) the first
 * date ≥ today whose day is dueDay (clamped); else (days) today + days.
 */
export function billAnchor(r: Recurrence, dueDay: number | null, today: string, firstDueOn: string | null = null): string {
  if (firstDueOn) return firstDueOn;
  if (r.every === "days") return addDays(today, r.days ?? 1);
  const day = dueDay ?? +today.slice(8, 10);
  const thisMonth = dayIn(monthOf(today), day);
  return thisMonth >= today ? thisMonth : dayIn(addMonths(monthOf(today), 1), day);
}

/** Due date number k (0 = the anchor). */
export function dueDateAt(anchor: string, r: Recurrence, dueDay: number | null, k: number): string {
  if (r.every === "days") return addDays(anchor, k * (r.days ?? 1));
  return dayIn(addMonths(monthOf(anchor), k * MONTH_STEP[r.every]), dueDay ?? +anchor.slice(8, 10));
}

/** The anchor while nothing was paid, else the first due date after `paidThrough` (the newest paid cycle's dueOn). */
export function nextDueOn(anchor: string, r: Recurrence, dueDay: number | null, paidThrough: string | null): string {
  if (!paidThrough || paidThrough < anchor) return anchor;
  for (let k = 0; k < 20_000; k++) {
    const d = dueDateAt(anchor, r, dueDay, k);
    if (d > paidThrough) return d;
  }
  return anchor;
}

/** Contributions in the current cycle: created on/after cycleStartedAt (all when null). */
export function inCycle<T extends { createdAt: Date }>(contribs: readonly T[], cycleStartedAt: Date | null): T[] {
  return cycleStartedAt ? contribs.filter((c) => c.createdAt.getTime() >= cycleStartedAt.getTime()) : [...contribs];
}

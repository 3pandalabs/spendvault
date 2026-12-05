// Card batch 2 (0026): statement closing dates + "pay by" note, utilization against the
// user's threshold (per card + overall), interest estimates, and their alerts. Pure.
//
// Everything here is a fact or an estimate, never advice: the copy says "about",
// "estimate" and "check your card's terms".

import { classifyFee, isFee } from "./fees.js";
import { paymentsSince } from "./cards.js";
import type { AlertCandidate } from "./spikes.js";
import { addDays, addMonths, dayLabel, daysBetween, daysInMonth, formatMoney, median, monthOf, round2, type Txn } from "./util.js";

/** A linked balance older than this many days is not "live" any more: the statement is used. */
export const LINKED_FRESH_DAYS = 7;
/** `card_closing_soon` fires when the expected closing date is this many days away (or fewer, ≥ 1). */
export const CLOSING_SOON_DAYS = 4;
/** The "pay by" note is this many days before the closing date. */
export const PAY_BEFORE_CLOSING_DAYS = 2;
/** Default utilization alert threshold (percent); users.card_util_threshold. */
export const DEFAULT_UTIL_THRESHOLD = 30;
/** Gaps between statements in this range (days) are a monthly cycle: same day next month. */
const MONTHLY_GAP = [26, 35] as const;
const MAX_HISTORY = 12;

export type CardStatementPoint = { periodEnd: string; statementBalance: number | null; creditLimit: number | null };

export type CardCycleInput = {
  accountId: string;
  label: string;
  currency: string;
  /** Parsed statements of this card (any order; null period ends dropped by the loader). */
  statements: readonly CardStatementPoint[];
  dueDate: string | null;
  /** Latest statement balance + the latest printed limit (older statements included). */
  statementBalance: number | null;
  creditLimit: number | null;
  /** accounts.balance, PROVIDER sign (card debt < 0), and when the bank calculated it (ISO). */
  linkedBalance: number | null;
  linkedAsOf: string | null;
  userApr: number | null;
  statementApr: number | null;
};

export type CardClosing = {
  lastClosingDate: string | null;
  nextClosingDate: string | null;
  daysUntilClosing: number | null;
  cycleDays: number | null;
  estimated: boolean;
  payByDate: string | null;
  currentBalance: number | null;
  currentBalanceSource: "linked" | "estimate" | null;
};

export type CardUtilization = {
  balance: number | null;
  limit: number | null;
  ratio: number | null;
  source: "linked" | "statement" | null;
  asOf: string | null;
  overThreshold: boolean;
  statementsOver: number;
  limitIncreaseHint: boolean;
};

export type CardInterest = {
  apr: number | null;
  aprSource: "user" | "statement" | null;
  statementApr: number | null;
  statementBalance: number | null;
  carriedBalance: number | null;
  estMonthlyInterest: number | null;
  fullPayAvoidsMonthly: number | null;
};

export type CardOverview = {
  accountId: string;
  label: string;
  currency: string;
  dueDate: string | null;
  daysUntilDue: number | null;
  closing: CardClosing;
  utilization: CardUtilization;
  interest: CardInterest;
};

export type OverallUtilization = { currency: string; balance: number; limit: number; ratio: number | null; overThreshold: boolean; cards: number };

const ratioOf = (balance: number | null, limit: number | null) =>
  balance !== null && limit !== null && limit > 0 ? Math.round((Math.max(0, balance) / limit) * 1000) / 1000 : null;

/** ratio (0..n) strictly above threshold (percent). null threshold = off. */
export const isOver = (ratio: number | null, threshold: number | null) => threshold !== null && ratio !== null && ratio * 100 > threshold + 1e-9;

/** Day `day` of month `month` (YYYY-MM), clamped to the month's last day. */
function dayInMonth(month: string, day: number): string {
  return `${month}-${String(Math.min(day, daysInMonth(month))).padStart(2, "0")}`;
}

/**
 * Next statement closing date from past period ends. A median gap of 26–35 days
 * (or a single statement) = monthly on the last closing's day of month; else
 * last + median gap. Rolled forward by whole cycles until ≥ today (a missing
 * statement), which marks it `estimated`.
 */
export function predictClosing(periodEnds: readonly string[], today: string) {
  const ends = [...new Set(periodEnds)].sort().slice(-MAX_HISTORY);
  if (!ends.length) return { lastClosingDate: null, nextClosingDate: null, daysUntilClosing: null, cycleDays: null, estimated: true, payByDate: null };
  const last = ends[ends.length - 1];
  const gaps = ends.slice(1).map((d, i) => daysBetween(ends[i], d));
  const cycleDays = gaps.length ? Math.round(median(gaps)) : null;
  const monthly = cycleDays === null || (cycleDays >= MONTHLY_GAP[0] && cycleDays <= MONTHLY_GAP[1]);
  const anchor = Number(last.slice(8, 10));
  const step = (k: number) => (monthly ? dayInMonth(addMonths(monthOf(last), k), anchor) : addDays(last, (cycleDays ?? 30) * k));
  let k = 1;
  let next = step(k);
  while (next < today && k < 36) next = step(++k);
  const estimated = ends.length < 2 || k > 1;
  return {
    lastClosingDate: last,
    nextClosingDate: next,
    daysUntilClosing: daysBetween(today, next),
    cycleDays,
    estimated,
    payByDate: addDays(next, -PAY_BEFORE_CLOSING_DAYS),
  };
}

/** Linked balance as an amount owed (provider sign flipped), when ≤ LINKED_FRESH_DAYS old. */
export function freshLinkedOwed(linkedBalance: number | null, linkedAsOf: string | null, today: string): number | null {
  if (linkedBalance === null || !linkedAsOf) return null;
  if (daysBetween(linkedAsOf.slice(0, 10), today) > LINKED_FRESH_DAYS) return null;
  return round2(-linkedBalance);
}

/** Statement balance + charges − credits on the card after the statement closed (posted, not superseded). */
export function runningBalance(statementBalance: number | null, txns: readonly Txn[], accountId: string, since: string | null): number | null {
  if (statementBalance === null || since === null) return null;
  let bal = statementBalance;
  for (const t of txns) {
    if (t.accountId !== accountId || t.supersededBy || t.postedOn <= since) continue;
    bal += t.direction === "debit" ? t.amount : -t.amount;
  }
  return round2(bal);
}

/** Card accounts with a late fee in the 365 days up to today. */
export function lateFeeAccounts(txns: readonly Txn[], today: string): Set<string> {
  const out = new Set<string>();
  for (const t of txns) {
    if (!t.accountId || t.supersededBy || !isFee(t) || daysBetween(t.postedOn, today) > 365) continue;
    if (classifyFee(t.descriptionRaw) === "late_fee") out.add(t.accountId);
  }
  return out;
}

/** How many of the latest statements in a row were above the threshold (limit carried from older statements). */
export function statementsOverThreshold(statements: readonly CardStatementPoint[], fallbackLimit: number | null, threshold: number | null): number {
  if (threshold === null) return 0;
  const asc = [...statements].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  let limit: number | null = null;
  const ratios: Array<number | null> = [];
  for (const s of asc) {
    if (s.creditLimit !== null && s.creditLimit > 0) limit = s.creditLimit;
    ratios.push(ratioOf(s.statementBalance, limit ?? fallbackLimit));
  }
  let n = 0;
  for (let i = ratios.length - 1; i >= 0; i--) {
    if (!isOver(ratios[i], threshold)) break;
    n++;
  }
  return n;
}

export function cardOverview(c: CardCycleInput, txns: readonly Txn[], today: string, threshold: number | null, lateFees: ReadonlySet<string>): CardOverview {
  const ends = c.statements.map((s) => s.periodEnd);
  const p = predictClosing(ends, today);
  const linked = freshLinkedOwed(c.linkedBalance, c.linkedAsOf, today);
  const running = runningBalance(c.statementBalance, txns, c.accountId, p.lastClosingDate);
  const currentBalance = linked ?? running;

  const utilBalance = linked ?? c.statementBalance;
  const ratio = ratioOf(utilBalance, c.creditLimit);
  const statementsOver = statementsOverThreshold(c.statements, c.creditLimit, threshold);

  const apr = c.userApr ?? c.statementApr;
  const paid = paymentsSince(txns, c.accountId, p.lastClosingDate);
  const sb = c.statementBalance;
  const carried = sb === null ? null : round2(Math.max(0, sb - paid));
  const monthly = (bal: number | null) => (apr === null || bal === null ? null : round2((Math.max(0, bal) * apr) / 1200));

  return {
    accountId: c.accountId,
    label: c.label,
    currency: c.currency,
    dueDate: c.dueDate,
    daysUntilDue: c.dueDate ? daysBetween(today, c.dueDate) : null,
    closing: { ...p, currentBalance, currentBalanceSource: linked !== null ? "linked" : running !== null ? "estimate" : null },
    utilization: {
      balance: utilBalance,
      limit: c.creditLimit,
      ratio,
      source: linked !== null ? "linked" : c.statementBalance !== null ? "statement" : null,
      asOf: linked !== null ? c.linkedAsOf : p.lastClosingDate,
      overThreshold: isOver(ratio, threshold),
      statementsOver,
      limitIncreaseHint: statementsOver >= 2 && !lateFees.has(c.accountId),
    },
    interest: {
      apr,
      aprSource: c.userApr !== null ? "user" : c.statementApr !== null ? "statement" : null,
      statementApr: c.statementApr,
      statementBalance: sb,
      carriedBalance: carried,
      estMonthlyInterest: monthly(carried),
      fullPayAvoidsMonthly: sb !== null && sb > 0 ? monthly(sb) : null,
    },
  };
}

/** All base-currency cards with both a balance and a limit. */
export function overallUtilization(items: readonly CardOverview[], currency: string, threshold: number | null): OverallUtilization {
  const used = items.filter((i) => i.currency === currency && i.utilization.balance !== null && i.utilization.limit !== null && i.utilization.limit > 0);
  const balance = round2(used.reduce((s, i) => s + Math.max(0, i.utilization.balance!), 0));
  const limit = round2(used.reduce((s, i) => s + i.utilization.limit!, 0));
  const ratio = limit > 0 ? Math.round((balance / limit) * 1000) / 1000 : null;
  return { currency, balance, limit, ratio, overThreshold: isOver(ratio, threshold), cards: used.length };
}

const pct = (r: number) => Math.round(r * 100);

/** `card_closing_soon` + `card_utilization_high` candidates. threshold null → none. */
export function cardCycleAlerts(items: readonly CardOverview[], overall: OverallUtilization, today: string, threshold: number | null): AlertCandidate[] {
  if (threshold === null) return [];
  const out: AlertCandidate[] = [];
  const month = monthOf(today);
  for (const c of items) {
    const fmt = (n: number) => formatMoney(n, c.currency);
    const { closing, utilization: u } = c;
    // ---- closing soon with a high balance
    const curRatio = ratioOf(closing.currentBalance, u.limit);
    if (
      closing.nextClosingDate &&
      closing.payByDate &&
      closing.daysUntilClosing !== null &&
      closing.daysUntilClosing >= 1 &&
      closing.daysUntilClosing <= CLOSING_SOON_DAYS &&
      isOver(curRatio, threshold)
    ) {
      const when = closing.daysUntilClosing === 1 ? "tomorrow" : `in ${closing.daysUntilClosing} days`;
      out.push({
        kind: "card_closing_soon",
        dedupeKey: `card_closing_soon:${c.accountId}:${closing.nextClosingDate}`,
        title: `${c.label} statement likely closes ${when}`,
        body:
          `Based on past statements, your ${c.label} statement is expected to close on about ${dayLabel(closing.nextClosingDate)}. ` +
          `The balance is about ${fmt(closing.currentBalance!)}, about ${pct(curRatio!)}% of the ${fmt(u.limit!)} limit. ` +
          `Paying part of it by ${dayLabel(closing.payByDate)} means a lower balance is likely to be reported. This is information, not advice; check your card's terms.`,
        amount: closing.currentBalance!,
        baseline: u.limit!,
        periodStart: closing.nextClosingDate,
        data: { accountId: c.accountId, closingDate: closing.nextClosingDate, payByDate: closing.payByDate },
      });
    }
    // ---- utilization above the threshold, once per card per month
    if (u.overThreshold && u.ratio !== null && u.balance !== null && u.limit !== null) {
      const source = u.source === "linked" ? "linked balance" : "latest statement";
      out.push({
        kind: "card_utilization_high",
        dedupeKey: `card_utilization_high:${c.accountId}:${month}`,
        title: `${c.label} is at about ${pct(u.ratio)}% of its limit`,
        body:
          `${fmt(u.balance)} of a ${fmt(u.limit)} limit (${source}), above your ${threshold}% alert level.` +
          (u.limitIncreaseHint
            ? ` It was above ${threshold}% on the last ${u.statementsOver} statements; you could ask your issuer about a credit limit increase.`
            : ""),
        amount: u.balance,
        baseline: u.limit,
        periodStart: `${month}-01`,
        data: { accountId: c.accountId, ratio: u.ratio, threshold },
      });
    }
  }
  if (overall.cards >= 2 && overall.overThreshold && overall.ratio !== null) {
    const fmt = (n: number) => formatMoney(n, overall.currency);
    out.push({
      kind: "card_utilization_high",
      dedupeKey: `card_utilization_high:overall:${month}`,
      title: `Your cards are at about ${pct(overall.ratio)}% of their total limit`,
      body: `${fmt(overall.balance)} across ${overall.cards} cards with ${fmt(overall.limit)} in total limits, above your ${threshold}% alert level.`,
      amount: overall.balance,
      baseline: overall.limit,
      periodStart: `${month}-01`,
      data: { ratio: overall.ratio, threshold },
    });
  }
  return out;
}

// Card batch 2 (0026): sign-up bonus tracker. The user types in the target, the window
// and a plain-text description; progress comes from that card's transactions. Pure.
//
// Eligible spend = purchases (debits) on the card from startDate to min(deadline, today),
// minus refunds of purchases. Card payments, income, transfers, fees, cash and lines
// that read cash advance / balance transfer never count. The issuer's own count decides.

import type { AlertCandidate } from "./spikes.js";
import { dayLabel, daysBetween, formatMoney, round2, type Txn } from "./util.js";

/** Alert when the deadline is this many days away (or fewer) and the target isn't reached. */
export const BONUS_ALERT_DAYS = 7;

const NEVER_ELIGIBLE = new Set(["card_payment", "income", "transfers", "investments", "fees_charges", "cash"]);
const NOT_PURCHASE = /cash\s*advance|balance\s*transfer|convenience\s*check/i;
const PAYMENT_WORDING = /payment|thank you|autopay/i;

export type CardBonusInput = {
  id: string;
  accountId: string;
  label: string;
  currency: string;
  description: string;
  spendTarget: number;
  startDate: string;
  deadline: string;
};

export type CardBonusStatus = "reached" | "on_track" | "behind" | "missed";

export type CardBonusView = CardBonusInput & {
  spent: number;
  remaining: number;
  percent: number;
  daysLeft: number;
  status: CardBonusStatus;
  perDayNeeded: number | null;
};

/** Purchase (+1), refund of a purchase (−1) or neither (0). */
export function bonusSign(t: Txn): 1 | -1 | 0 {
  if (t.supersededBy || NEVER_ELIGIBLE.has(t.category) || NOT_PURCHASE.test(t.descriptionRaw)) return 0;
  if (t.direction === "debit") return 1;
  return PAYMENT_WORDING.test(t.descriptionRaw) ? 0 : -1;
}

export function bonusSpent(b: Pick<CardBonusInput, "accountId" | "currency" | "startDate" | "deadline">, txns: readonly Txn[], today: string): number {
  const end = b.deadline < today ? b.deadline : today;
  let s = 0;
  for (const t of txns) {
    if (t.accountId !== b.accountId || t.currency !== b.currency || t.postedOn < b.startDate || t.postedOn > end) continue;
    s += bonusSign(t) * t.amount;
  }
  return round2(Math.max(0, s));
}

export function bonusProgress(b: CardBonusInput, txns: readonly Txn[], today: string): CardBonusView {
  const spent = bonusSpent(b, txns, today);
  const remaining = round2(Math.max(0, b.spendTarget - spent));
  const percent = b.spendTarget > 0 ? Math.min(100, Math.floor((spent / b.spendTarget) * 100)) : 0;
  const daysLeft = Math.max(0, daysBetween(today, b.deadline));
  let status: CardBonusStatus;
  if (remaining <= 0) status = "reached";
  else if (today > b.deadline) status = "missed";
  else {
    const window = daysBetween(b.startDate, b.deadline) + 1;
    const elapsed = Math.min(window, Math.max(0, daysBetween(b.startDate, today) + 1));
    status = spent >= (b.spendTarget * elapsed) / window - 0.005 ? "on_track" : "behind";
  }
  const perDayNeeded = status === "on_track" || status === "behind" ? round2(remaining / (daysLeft + 1)) : null;
  return { ...b, spent, remaining, percent, daysLeft, status, perDayNeeded };
}

/** `card_bonus_deadline`: deadline 0–7 days away, target not reached. */
export function bonusAlerts(views: readonly CardBonusView[], today: string): AlertCandidate[] {
  const out: AlertCandidate[] = [];
  for (const v of views) {
    if (v.status === "reached" || v.status === "missed" || today > v.deadline || v.daysLeft > BONUS_ALERT_DAYS) continue;
    const fmt = (n: number) => formatMoney(n, v.currency);
    out.push({
      kind: "card_bonus_deadline",
      dedupeKey: `card_bonus_deadline:${v.id}:${v.deadline}`,
      title: `About ${fmt(v.remaining)} more on ${v.label} by ${dayLabel(v.deadline)}`,
      body:
        `Your sign-up bonus tracker ("${v.description}") shows about ${fmt(v.spent)} of ${fmt(v.spendTarget)} in eligible spend so far. ` +
        `This is our estimate from your transactions; the issuer's own count may differ, so check your card's terms.`,
      amount: v.remaining,
      baseline: v.spendTarget,
      periodStart: v.deadline,
      data: { accountId: v.accountId, bonusId: v.id, deadline: v.deadline },
    });
  }
  return out;
}

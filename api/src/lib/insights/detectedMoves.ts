// Detected moves (0014, PennyVault "I moved it" auto-confirm). Pure (no env/db).
// READ-ONLY detection: this only lists candidates. Nothing is recorded until the
// user confirms one, and SpendVault never initiates or moves money.
//
// For each goal with an account, over posted, non-superseded, base-currency rows
// dated on/after the account's `since` and not after today:
//   (a) pair: a debit on one of the user's bank accounts (never the goal account)
//       + a credit on the goal account's linkedAccountId, same amount ±0.01,
//       dated within ±3 days. Debits oldest first; each takes the closest-dated
//       unused credit (ties → lower id).
//   (b) mention: only when the goal account has no transactions of its own: a
//       `transfers` debit (not on the goal account) whose merchant/description
//       contains the account label, institution key or institution name (≥ 3 chars).
// A row already used by a decided move or an earlier candidate is never reused.
// The caller passes `pending = false` rows only (loadTxns does).

import { createHash } from "node:crypto";
import { institutionName } from "../institutions.js";
import { daysBetween, round2, usable, type Txn } from "./util.js";

export const MOVE_AMOUNT_TOLERANCE = 0.01;
export const MOVE_MAX_DAYS = 3;
/** Shorter label/institution words would match too much text. */
export const MENTION_MIN_CHARS = 3;

export type GoalAccountInput = {
  goalId: string;
  label: string;
  institutionKey: string | null;
  linkedAccountId: string | null;
  /** YYYY-MM-DD: when the account was set / its linked account changed. */
  since: string;
  /** Does the linked account have any posted transactions at all? (false without one) */
  hasOwnTxns: boolean;
};

export type DetectedMove = {
  moveId: string;
  goalId: string;
  amount: number;
  date: string;
  fromAccountId: string;
  toAccountId: string | null;
  transactionIds: string[];
};

/** Stable id: first 24 hex chars of sha256(`goalId|sorted txn ids`). */
export function moveIdOf(goalId: string, transactionIds: readonly string[]): string {
  return createHash("sha256")
    .update(`${goalId}|${[...transactionIds].sort().join(",")}`)
    .digest("hex")
    .slice(0, 24);
}

/** Lowercase search terms for (b): label, institution key and name, each ≥ MENTION_MIN_CHARS. */
export function mentionTerms(a: Pick<GoalAccountInput, "label" | "institutionKey">): string[] {
  const terms = [a.label, a.institutionKey, institutionName(a.institutionKey)]
    .map((s) => (s ?? "").trim().toLowerCase())
    .filter((s) => s.length >= MENTION_MIN_CHARS);
  return [...new Set(terms)];
}

/**
 * Candidates (decided ones and rows they used left out), newest first.
 * `bankAccountIds` = the user's accounts with kind 'bank'; `usedTxnIds` = rows in
 * any decided (confirmed or dismissed) move; `decidedMoveIds` = those moves' ids.
 */
export function detectMoves(
  goals: readonly GoalAccountInput[],
  txns: readonly Txn[],
  currency: string,
  today: string,
  bankAccountIds: ReadonlySet<string>,
  usedTxnIds: ReadonlySet<string> = new Set(),
  decidedMoveIds: ReadonlySet<string> = new Set(),
): DetectedMove[] {
  const rows = usable(txns, currency).filter((t) => t.postedOn <= today);
  const used = new Set(usedTxnIds);
  const out: DetectedMove[] = [];
  const push = (goalId: string, debit: Txn, credit: Txn | null) => {
    const ids = credit ? [debit.id, credit.id] : [debit.id];
    const moveId = moveIdOf(goalId, ids);
    for (const id of ids) used.add(id);
    if (decidedMoveIds.has(moveId)) return;
    out.push({ moveId, goalId, amount: round2(debit.amount), date: debit.postedOn, fromAccountId: debit.accountId!, toAccountId: credit?.accountId ?? null, transactionIds: ids });
  };

  for (const g of goals) {
    const inWindow = rows.filter((t) => t.postedOn >= g.since);
    // (a) pairs
    if (g.linkedAccountId) {
      const credits = inWindow.filter((t) => t.direction === "credit" && t.accountId === g.linkedAccountId);
      const debits = inWindow
        .filter((t) => t.direction === "debit" && t.accountId !== null && t.accountId !== g.linkedAccountId && bankAccountIds.has(t.accountId))
        .sort((a, b) => a.postedOn.localeCompare(b.postedOn) || a.id.localeCompare(b.id));
      for (const d of debits) {
        if (used.has(d.id)) continue;
        const match = credits
          .filter((c) => !used.has(c.id) && Math.abs(c.amount - d.amount) <= MOVE_AMOUNT_TOLERANCE + 1e-9 && Math.abs(daysBetween(d.postedOn, c.postedOn)) <= MOVE_MAX_DAYS)
          .sort((a, b) => Math.abs(daysBetween(d.postedOn, a.postedOn)) - Math.abs(daysBetween(d.postedOn, b.postedOn)) || a.id.localeCompare(b.id))[0];
        if (match) push(g.goalId, d, match);
      }
    }
    // (b) mentions
    if (!g.hasOwnTxns) {
      const terms = mentionTerms(g);
      if (!terms.length) continue;
      for (const t of inWindow) {
        if (used.has(t.id) || t.direction !== "debit" || t.category !== "transfers" || t.accountId === null || t.accountId === g.linkedAccountId) continue;
        const text = `${t.merchant} ${t.descriptionRaw}`.toLowerCase();
        if (terms.some((w) => text.includes(w))) push(g.goalId, t, null);
      }
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || a.moveId.localeCompare(b.moveId));
}

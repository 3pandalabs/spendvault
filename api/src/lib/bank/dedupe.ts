// Bank rows vs statement / alert / CSV rows. Pure module (no env/db).
//
// Decision (0008): for a linked account the BANK row wins. It carries the
// provider's own id, arrives within a day or two and is already posted, so:
//  - a new bank row supersedes the matching alert, statement and CSV row
//    (at most one of each kind) that are still live;
//  - a later statement / CSV / alert line matching a bank row is born
//    superseded (lib/ingest/process.ts);
//  - manual rows are never touched (BANK_COVERED_KINDS has no 'manual');
//  - statements still drive reconciliation (documents.* totals come from the
//    parsed file, not from live rows).
// Matching is the alert↔statement rule (ingest/alertMatch.ts): same user,
// amount and direction, posted ±ALERT_MATCH_DAYS, compatible card/account,
// similar merchant.
import { pickAlertMatch, type MatchCandidate, type MatchSide } from "../ingest/alertMatch.js";
import { BANK_COVERED_KINDS } from "../manualTxn.js";
import type { BankProviderName } from "./types.js";

export const BANK_KIND = "bank" as const;

/** Stable per-user key: re-syncing the same provider transaction maps to the same row. */
export const bankFingerprint = (provider: BankProviderName, providerTxnId: string) => `bank:${provider}:${providerTxnId}`;

/** Which live rows (one per covered kind) a new bank row supersedes. */
export function pickBankSupersedes(target: MatchSide, candidates: Array<MatchCandidate & { kind: string }>): string[] {
  const out: string[] = [];
  for (const kind of BANK_COVERED_KINDS) {
    const hit = pickAlertMatch(
      target,
      candidates.filter((c) => c.kind === kind),
    );
    if (hit) out.push(hit);
  }
  return out;
}

export type UserEdits = {
  category: string;
  categoryLocked: boolean;
  tags: string[];
  note: string | null;
  bizUse: string | null;
  bizPct: number | null;
  scheduleCLine: string | null;
};

/**
 * What a bank row inherits from the rows it supersedes, so a user's work
 * isn't lost when the bank copy takes over: a hand-set (locked) category, tags
 * (union), a note and business markers when the bank row has none yet.
 */
export function inheritEdits(bank: UserEdits, old: UserEdits[]): UserEdits {
  const out: UserEdits = { ...bank, tags: [...bank.tags] };
  for (const o of old) {
    if (o.categoryLocked && !out.categoryLocked) {
      out.category = o.category;
      out.categoryLocked = true;
    }
    for (const t of o.tags) if (!out.tags.includes(t)) out.tags.push(t);
    out.note ??= o.note;
    if (!out.bizUse && o.bizUse) {
      out.bizUse = o.bizUse;
      out.bizPct = o.bizPct;
    }
    out.scheduleCLine ??= o.scheduleCLine;
  }
  return out;
}

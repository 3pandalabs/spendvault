// Card batch 2 (0026): the /savings fee scan split by card (GET /cards/fees) and the
// "most of it was on <card>" line for the interest / foreign-transaction fee tips. Pure.

import { classifyFee, feeLabel, isFee, type FeeType } from "./fees.js";
import { daysBetween, formatMoney, round2, type Txn } from "./util.js";

export type CardFees = {
  accountId: string;
  label: string;
  total: number;
  byType: Array<{ type: FeeType; label: string; amount: number; count: number }>;
  notes: string[];
};

/** Fee debits (base currency, posted, not superseded) in the 365 days up to today. */
function feeRows(txns: readonly Txn[], currency: string, today: string): Txn[] {
  return txns.filter((t) => isFee(t) && !t.supersededBy && t.currency === currency && t.accountId && daysBetween(t.postedOn, today) <= 365 && t.postedOn <= today);
}

export function feesByCard(txns: readonly Txn[], cards: ReadonlyArray<{ accountId: string; label: string }>, currency: string, today: string): CardFees[] {
  const rows = feeRows(txns, currency, today);
  const fmt = (n: number) => formatMoney(n, currency);
  const out: CardFees[] = [];
  for (const card of cards) {
    const agg = new Map<FeeType, { amount: number; count: number }>();
    for (const t of rows) {
      if (t.accountId !== card.accountId) continue;
      const k = classifyFee(t.descriptionRaw);
      const a = agg.get(k) ?? { amount: 0, count: 0 };
      a.amount += t.amount;
      a.count += 1;
      agg.set(k, a);
    }
    if (!agg.size) continue;
    const byType = [...agg.entries()]
      .map(([type, a]) => ({ type, label: feeLabel(type, currency), amount: round2(a.amount), count: a.count }))
      .sort((a, b) => b.amount - a.amount);
    const notes: string[] = [];
    const fx = agg.get("forex");
    if (fx && fx.amount > 0)
      notes.push(
        currency === "INR"
          ? `This card charged forex markup of ${fmt(fx.amount)} in the last 12 months.`
          : `This card charged foreign transaction fees of ${fmt(fx.amount)} in the last 12 months.`,
      );
    const interest = agg.get("interest");
    if (interest && interest.amount > 0) notes.push(`This card charged ${fmt(interest.amount)} in interest in the last 12 months.`);
    out.push({ accountId: card.accountId, label: card.label, total: round2(byType.reduce((s, x) => s + x.amount, 0)), byType, notes });
  }
  return out.sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
}

/** The card that charged ≥ 50% of a fee type in the last 12 months, or null. */
export function topCardForFee(txns: readonly Txn[], type: FeeType, labels: ReadonlyMap<string, string>, currency: string, today: string): string | null {
  const per = new Map<string, number>();
  let total = 0;
  for (const t of feeRows(txns, currency, today)) {
    if (classifyFee(t.descriptionRaw) !== type) continue;
    total += t.amount;
    per.set(t.accountId!, (per.get(t.accountId!) ?? 0) + t.amount);
  }
  if (total <= 0) return null;
  const [id, amt] = [...per.entries()].sort((a, b) => b[1] - a[1])[0];
  return amt / total >= 0.5 ? (labels.get(id) ?? null) : null;
}

/** " Most of it was on <card>." for a fee tip, or "". */
export function feeTipCardLine(txns: readonly Txn[], type: FeeType, labels: ReadonlyMap<string, string> | undefined, currency: string, today: string): string {
  if (!labels) return "";
  const label = topCardForFee(txns, type, labels, currency, today);
  return label ? ` Most of it was on ${label}.` : "";
}

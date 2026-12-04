// Fixed vs variable spend (0017, GET /reports/fixed-variable + the monthly digest
// line). Pure.
//
// Rows = spend entries under the dashboard rules (util.spendEntries: spend debits,
// attributed refunds net against their merchant) dated in [from, to]. Fixed = the
// merchant is a detected recurring charge (recurring.ts over the rows up to `to`)
// or the entry is a card fee (`fees_charges`); variable = everything else. Every
// bucket is floored at 0. An estimate: a bill counts as fixed only once it repeats.

import { detectRecurring, mostCommon } from "./recurring.js";
import { categoryLabel, merchantKey, round2, spendEntries, usable, type Txn } from "./util.js";

export type FixedVariable = {
  fixed: { total: number; items: Array<{ merchant: string; amount: number; category: string }> };
  variable: { total: number; byCategory: Array<{ category: string; label: string; amount: number }> };
};

/**
 * Day-to-day categories stay variable even when a merchant repeats like clockwork
 * (a monthly big grocery shop is still a choice, not a bill).
 */
export const NEVER_FIXED: ReadonlySet<string> = new Set(["groceries", "dining", "food_delivery", "shopping", "fuel", "transport", "travel", "cash"]);

/**
 * `txns` should reach back far enough for recurring detection (the routes load
 * 400 days up to `to`). `today` caps what counts as "now" for detection.
 */
export function fixedVariableSplit(opts: { txns: readonly Txn[]; currency: string; from: string; to: string; today: string }): FixedVariable {
  const { currency, from, to } = opts;
  const rows = usable(opts.txns, currency).filter((t) => t.postedOn <= to);
  const asOf = opts.today < to ? opts.today : to;
  const recurring = new Set(
    detectRecurring(rows, currency, asOf)
      .filter((r) => !NEVER_FIXED.has(r.category))
      .map((r) => r.merchantKey),
  );
  const merchants = new Map<string, { merchant: string; amount: number; cats: string[] }>();
  const cats = new Map<string, number>();
  for (const e of spendEntries(rows)) {
    if (e.date < from || e.date > to) continue;
    const k = merchantKey(e.merchant);
    if (recurring.has(k) || e.category === "fees_charges") {
      const m = merchants.get(k) ?? { merchant: e.merchant, amount: 0, cats: [] };
      m.amount += e.amount;
      if (e.amount > 0) m.cats.push(e.category);
      merchants.set(k, m);
    } else {
      cats.set(e.category, (cats.get(e.category) ?? 0) + e.amount);
    }
  }
  const items = [...merchants.values()]
    .map((m) => ({ merchant: m.merchant, amount: round2(Math.max(0, m.amount)), category: m.cats.length ? mostCommon(m.cats) : "other" }))
    .filter((i) => i.amount > 0)
    .sort((a, b) => b.amount - a.amount || a.merchant.localeCompare(b.merchant));
  const byCategory = [...cats.entries()]
    .map(([category, v]) => ({ category, label: categoryLabel(category), amount: round2(Math.max(0, v)) }))
    .filter((c) => c.amount > 0)
    .sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category));
  return {
    fixed: { total: round2(items.reduce((s, i) => s + i.amount, 0)), items },
    variable: { total: round2(byCategory.reduce((s, c) => s + c.amount, 0)), byCategory },
  };
}

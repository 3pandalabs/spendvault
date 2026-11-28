// Business mode (0006): Business / Personal / Split markers, IRS Schedule C
// lines and the year summary. Pure module (no env/db) so vitest runs it bare.
//
// NOT tax advice. The default mapping is a starting point for a US sole
// proprietor / single-member LLC; the owner (and their accountant) decide.

import { CATEGORIES, type Category } from "../categories.js";
import { round2 } from "../money.js";

export const BIZ_USES = ["business", "personal", "split"] as const;
export type BizUse = (typeof BIZ_USES)[number];
export const isBizUse = (x: unknown): x is BizUse => typeof x === "string" && (BIZ_USES as readonly string[]).includes(x);

/** Schedule C (Form 1040) Part II expense lines we map to. `deductiblePct` < 100 = only that share counts. */
export const SCHEDULE_C_LINES = {
  advertising: { line: "8", label: "Advertising", deductiblePct: 100 },
  car_truck: { line: "9", label: "Car and truck expenses", deductiblePct: 100 },
  commissions: { line: "10", label: "Commissions and fees", deductiblePct: 100 },
  contract_labor: { line: "11", label: "Contract labor", deductiblePct: 100 },
  insurance: { line: "15", label: "Insurance (other than health)", deductiblePct: 100 },
  interest: { line: "16", label: "Interest", deductiblePct: 100 },
  legal_professional: { line: "17", label: "Legal and professional services", deductiblePct: 100 },
  office: { line: "18", label: "Office expense", deductiblePct: 100 },
  rent: { line: "20", label: "Rent or lease", deductiblePct: 100 },
  repairs: { line: "21", label: "Repairs and maintenance", deductiblePct: 100 },
  supplies: { line: "22", label: "Supplies", deductiblePct: 100 },
  taxes_licenses: { line: "23", label: "Taxes and licenses", deductiblePct: 100 },
  travel: { line: "24a", label: "Travel", deductiblePct: 100 },
  meals: { line: "24b", label: "Deductible meals (50%)", deductiblePct: 50 },
  utilities: { line: "25", label: "Utilities", deductiblePct: 100 },
  other: { line: "27a", label: "Other expenses", deductiblePct: 100 },
} as const;

export type ScheduleCLine = keyof typeof SCHEDULE_C_LINES;
export const SCHEDULE_C_KEYS = Object.keys(SCHEDULE_C_LINES) as ScheduleCLine[];
/** `none` = explicitly "not a Schedule C expense" (an override). */
export const NO_LINE = "none" as const;
export const isScheduleCLine = (x: unknown): x is ScheduleCLine => typeof x === "string" && x in SCHEDULE_C_LINES;
export const isLineOverride = (x: unknown): x is ScheduleCLine | typeof NO_LINE => x === NO_LINE || isScheduleCLine(x);

/**
 * Default SpendVault category → Schedule C line. null = not a Schedule C
 * expense by default (personal-only by nature, money moving between your own
 * accounts, or not deductible such as entertainment since 2018). Overridable
 * per transaction and per rule (e.g. a Zelle transfer to a helper → contract labor).
 */
export const DEFAULT_LINE_FOR_CATEGORY: Record<Category, ScheduleCLine | null> = {
  food_delivery: "meals",
  dining: "meals",
  groceries: "supplies",
  shopping: "supplies",
  fuel: "car_truck",
  transport: "travel",
  travel: "travel",
  utilities: "utilities",
  telecom: "utilities",
  subscriptions: "office",
  entertainment: null,
  health: null,
  education: "other",
  rent: "rent",
  insurance: "insurance",
  investments: null,
  emi_loans: null,
  fees_charges: "other",
  cash: null,
  transfers: null,
  card_payment: null,
  income: null,
  other: "other",
};

/** Categories that never count as business spend (paying the card bill would double count). */
export const NOT_BUSINESS_SPEND: ReadonlySet<string> = new Set(["card_payment", "income"]);

export type Marker = { use: BizUse | null; pct: number | null };

/** Business share 0..100 for a marker. Unmarked → null. Split without a valid pct → 50. */
export function businessPct(use: BizUse | null, pct: number | null | undefined): number | null {
  if (use === "business") return 100;
  if (use === "personal") return 0;
  if (use === "split") return pct !== null && pct !== undefined && pct >= 1 && pct <= 99 ? Math.round(pct) : 50;
  return null;
}

/**
 * The effective marker: the transaction's own (set by hand) wins, else a
 * matching business rule, else unmarked.
 */
export function effectiveMarker(own: Marker, rule: Marker | null): Marker & { byRule: boolean } {
  if (own.use) return { use: own.use, pct: businessPct(own.use, own.pct), byRule: false };
  if (rule?.use) return { use: rule.use, pct: businessPct(rule.use, rule.pct), byRule: true };
  return { use: null, pct: null, byRule: false };
}

/** Effective line: own override, else the rule's, else the category default. `none` → null. */
export function effectiveLine(category: string, own: string | null | undefined, rule: string | null | undefined): ScheduleCLine | null {
  const pick = own ?? rule ?? null;
  if (pick === NO_LINE) return null;
  if (isScheduleCLine(pick)) return pick;
  return DEFAULT_LINE_FOR_CATEGORY[category as Category] ?? null;
}

export const businessAmount = (amount: number, pct: number | null) => round2((amount * (pct ?? 0)) / 100);

export const lineLabel = (k: ScheduleCLine | null) => (k ? `Line ${SCHEDULE_C_LINES[k].line} ${SCHEDULE_C_LINES[k].label}` : "");

/** One transaction as the Schedule C math sees it (marker + line already resolved by the caller). */
export type BizTxn = {
  id: string;
  amount: number; // positive
  direction: "debit" | "credit";
  category: string;
  use: BizUse | null;
  pct: number | null;
  /** The resolved line for the whole transaction (own/rule override or category default). */
  line: ScheduleCLine | null;
  /** True when `line` came from an own/rule override (then category splits don't re-map it). */
  lineOverridden?: boolean;
  /** User category splits (lib/txnTools.ts); without an override each part maps by its own category. */
  parts?: ReadonlyArray<{ category: string; amount: number }>;
};

export type ScheduleCLineTotal = {
  key: ScheduleCLine;
  line: string;
  label: string;
  deductiblePct: number;
  amount: number; // business portion
  deductible: number; // amount × deductiblePct
  count: number;
};

export type ScheduleCSummary = {
  lines: ScheduleCLineTotal[]; // every line, in form order, zeros included
  totalExpenses: number;
  totalDeductible: number;
  grossReceipts: number; // business-marked income credits (Line 1, for reference)
  unmapped: { amount: number; count: number }; // business spend with no line (fix the mapping)
  transactionCount: number;
};

/**
 * Year summary over business-marked rows (business = 100%, split = its %).
 * Personal and unmarked rows are ignored. Debits add, refunds (non-income
 * credits) subtract from their line. Meals count 50%. Every per-row amount is
 * rounded to cents before summing so the CSV and the summary agree.
 */
export function scheduleCSummary(rows: readonly BizTxn[]): ScheduleCSummary {
  const acc = new Map<ScheduleCLine, { amount: number; count: number; ids: Set<string> }>();
  let grossReceipts = 0;
  let unmappedAmount = 0;
  let unmappedCount = 0;
  let txnCount = 0;
  for (const t of rows) {
    const pct = businessPct(t.use, t.pct);
    if (!pct) continue;
    if (t.direction === "credit" && t.category === "income") {
      grossReceipts = round2(grossReceipts + businessAmount(t.amount, pct));
      txnCount++;
      continue;
    }
    if (NOT_BUSINESS_SPEND.has(t.category) && !t.lineOverridden) continue;
    const sign = t.direction === "debit" ? 1 : -1;
    const pieces: Array<{ line: ScheduleCLine | null; amount: number }> =
      t.parts && t.parts.length && !t.lineOverridden
        ? t.parts.map((p) => ({ line: DEFAULT_LINE_FOR_CATEGORY[p.category as Category] ?? null, amount: p.amount }))
        : [{ line: t.line, amount: t.amount }];
    txnCount++;
    for (const p of pieces) {
      const amt = sign * businessAmount(p.amount, pct);
      if (!p.line) {
        unmappedAmount = round2(unmappedAmount + amt);
        unmappedCount++;
        continue;
      }
      const cur = acc.get(p.line) ?? { amount: 0, count: 0, ids: new Set<string>() };
      cur.amount = round2(cur.amount + amt);
      if (!cur.ids.has(t.id)) {
        cur.ids.add(t.id);
        cur.count++;
      }
      acc.set(p.line, cur);
    }
  }
  const lines = SCHEDULE_C_KEYS.map((key) => {
    const def = SCHEDULE_C_LINES[key];
    const a = acc.get(key);
    const amount = a?.amount ?? 0;
    return { key, line: def.line, label: def.label, deductiblePct: def.deductiblePct, amount, deductible: round2((amount * def.deductiblePct) / 100), count: a?.count ?? 0 };
  });
  return {
    lines,
    totalExpenses: round2(lines.reduce((s, l) => s + l.amount, 0)),
    totalDeductible: round2(lines.reduce((s, l) => s + l.deductible, 0)),
    grossReceipts,
    unmapped: { amount: unmappedAmount, count: unmappedCount },
    transactionCount: txnCount,
  };
}

/** Business vs personal split of a period's spend (dashboard / insights). */
export type BizSplitTotals = { business: number; personal: number; unmarked: number; businessCount: number; personalCount: number; unmarkedCount: number; businessIncome: number };

/**
 * `nonSpend` = categories that are not spend for personal/unmarked totals
 * (lib/categories NON_SPEND). Business spend only drops card payments and
 * income, so a business-marked transfer (paying a helper by Zelle) counts.
 */
export function businessSplitTotals(rows: readonly BizTxn[], nonSpend: ReadonlySet<string>): BizSplitTotals {
  const out: BizSplitTotals = { business: 0, personal: 0, unmarked: 0, businessCount: 0, personalCount: 0, unmarkedCount: 0, businessIncome: 0 };
  for (const t of rows) {
    const pct = businessPct(t.use, t.pct);
    if (t.direction === "credit") {
      if (t.category === "income" && pct) out.businessIncome = round2(out.businessIncome + businessAmount(t.amount, pct));
      continue;
    }
    if (pct === null) {
      if (nonSpend.has(t.category)) continue;
      out.unmarked = round2(out.unmarked + t.amount);
      out.unmarkedCount++;
      continue;
    }
    const biz = NOT_BUSINESS_SPEND.has(t.category) ? 0 : businessAmount(t.amount, pct);
    const personal = nonSpend.has(t.category) ? 0 : round2(t.amount - businessAmount(t.amount, pct));
    if (biz > 0) {
      out.business = round2(out.business + biz);
      out.businessCount++;
    }
    if (personal > 0) {
      out.personal = round2(out.personal + personal);
      out.personalCount++;
    }
  }
  return out;
}

export const categoryLabelOf = (c: string) => (c in CATEGORIES ? CATEGORIES[c as Category].label : c);

export const TAX_NOTE =
  "Not tax advice. This is a summary of what you marked as business, using a default mapping of categories to Schedule C lines. Confirm every line with your accountant or tax preparer before you file.";

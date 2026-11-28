import { describe, expect, it } from "vitest";
import { NON_SPEND } from "../../src/lib/categories.js";
import {
  businessAmount,
  businessPct,
  businessSplitTotals,
  DEFAULT_LINE_FOR_CATEGORY,
  effectiveLine,
  effectiveMarker,
  SCHEDULE_C_KEYS,
  SCHEDULE_C_LINES,
  scheduleCSummary,
  TAX_NOTE,
  type BizTxn,
} from "../../src/lib/business/scheduleC.js";
import { CATEGORY_KEYS } from "../../src/lib/categories.js";

let n = 0;
const t = (p: Partial<BizTxn>): BizTxn => ({
  id: `t${++n}`,
  amount: 100,
  direction: "debit",
  category: "other",
  use: "business",
  pct: null,
  line: DEFAULT_LINE_FOR_CATEGORY[(p.category ?? "other") as keyof typeof DEFAULT_LINE_FOR_CATEGORY] ?? null,
  ...p,
});
const lineOf = (s: ReturnType<typeof scheduleCSummary>, k: string) => s.lines.find((l) => l.key === k)!;

describe("markers", () => {
  it("business = 100, personal = 0, split = its pct, unmarked = null", () => {
    expect(businessPct("business", null)).toBe(100);
    expect(businessPct("personal", 40)).toBe(0);
    expect(businessPct("split", 60)).toBe(60);
    expect(businessPct("split", null)).toBe(50);
    expect(businessPct("split", 0)).toBe(50);
    expect(businessPct(null, 60)).toBeNull();
  });

  it("the transaction's own marker wins over a rule; a rule fills unmarked rows", () => {
    expect(effectiveMarker({ use: "personal", pct: null }, { use: "business", pct: null })).toEqual({ use: "personal", pct: 0, byRule: false });
    expect(effectiveMarker({ use: null, pct: null }, { use: "split", pct: 30 })).toEqual({ use: "split", pct: 30, byRule: true });
    expect(effectiveMarker({ use: null, pct: null }, null)).toEqual({ use: null, pct: null, byRule: false });
  });

  it("line: own override > rule > category default; 'none' excludes", () => {
    expect(effectiveLine("dining", null, null)).toBe("meals");
    expect(effectiveLine("dining", null, "supplies")).toBe("supplies");
    expect(effectiveLine("dining", "advertising", "supplies")).toBe("advertising");
    expect(effectiveLine("dining", "none", "supplies")).toBeNull();
    expect(effectiveLine("transfers", "contract_labor", null)).toBe("contract_labor");
    expect(effectiveLine("entertainment", null, null)).toBeNull();
  });

  it("every category has a default (possibly none) and every line has an IRS number", () => {
    for (const c of CATEGORY_KEYS) expect(c in DEFAULT_LINE_FOR_CATEGORY).toBe(true);
    expect(SCHEDULE_C_KEYS.map((k) => SCHEDULE_C_LINES[k].line)).toEqual(["8", "9", "10", "11", "15", "16", "17", "18", "20", "21", "22", "23", "24a", "24b", "25", "27a"]);
    expect(SCHEDULE_C_LINES.meals.deductiblePct).toBe(50);
    expect(TAX_NOTE).toMatch(/not tax advice/i);
    expect(TAX_NOTE).toMatch(/accountant/i);
  });
});

describe("Schedule C math", () => {
  it("counts the business share of splits and meals at 50%", () => {
    const s = scheduleCSummary([
      t({ category: "dining", amount: 80, line: "meals" }), // 80 → 40 deductible
      t({ category: "dining", amount: 50, use: "split", pct: 60, line: "meals" }), // 30 → 15 deductible
      t({ category: "fuel", amount: 45.55, use: "split", pct: 33, line: "car_truck" }), // 15.03
      t({ category: "shopping", amount: 200, line: "supplies" }),
    ]);
    expect(lineOf(s, "meals")).toMatchObject({ amount: 110, deductible: 55, count: 2, line: "24b" });
    expect(lineOf(s, "car_truck")).toMatchObject({ amount: 15.03, deductible: 15.03, count: 1 });
    expect(lineOf(s, "supplies").amount).toBe(200);
    expect(s.totalExpenses).toBe(325.03);
    expect(s.totalDeductible).toBe(270.03);
    expect(s.lines).toHaveLength(16);
  });

  it("ignores personal and unmarked rows", () => {
    const s = scheduleCSummary([t({ use: "personal", amount: 999 }), t({ use: null, amount: 999 }), t({ amount: 10, line: "other" })]);
    expect(s.totalExpenses).toBe(10);
    expect(s.transactionCount).toBe(1);
  });

  it("refunds subtract from their line; business income is gross receipts, not an expense", () => {
    const s = scheduleCSummary([
      t({ category: "shopping", amount: 120, line: "supplies" }),
      t({ category: "shopping", amount: 20, direction: "credit", line: "supplies" }),
      t({ category: "income", amount: 1500, direction: "credit", line: null }),
      t({ category: "income", amount: 500, direction: "credit", use: "split", pct: 50, line: null }),
    ]);
    expect(lineOf(s, "supplies").amount).toBe(100);
    expect(s.grossReceipts).toBe(1750);
    expect(s.totalExpenses).toBe(100);
  });

  it("card payments never count; a transfer only with a line override; unmapped business spend is reported", () => {
    const s = scheduleCSummary([
      t({ category: "card_payment", amount: 5000, line: null }),
      t({ category: "transfers", amount: 300, line: null }),
      t({ category: "transfers", amount: 400, line: "contract_labor", lineOverridden: true }),
      t({ category: "entertainment", amount: 60, line: null }),
    ]);
    expect(lineOf(s, "contract_labor").amount).toBe(400);
    expect(s.totalExpenses).toBe(400);
    expect(s.unmapped).toEqual({ amount: 360, count: 2 });
  });

  it("category splits map part by part unless the line is overridden", () => {
    const parts = [
      { category: "dining", amount: 40 },
      { category: "shopping", amount: 60 },
    ];
    const s = scheduleCSummary([t({ category: "shopping", amount: 100, use: "split", pct: 50, line: "supplies", parts })]);
    expect(lineOf(s, "meals")).toMatchObject({ amount: 20, deductible: 10 });
    expect(lineOf(s, "supplies").amount).toBe(30);
    const o = scheduleCSummary([t({ category: "shopping", amount: 100, line: "advertising", lineOverridden: true, parts })]);
    expect(lineOf(o, "advertising").amount).toBe(100);
    expect(lineOf(o, "meals").amount).toBe(0);
  });

  it("rounds per row to cents (33% of $10.01 three times = $9.90)", () => {
    expect(businessAmount(10.01, 33)).toBe(3.3);
    const s = scheduleCSummary([1, 2, 3].map(() => t({ amount: 10.01, use: "split", pct: 33, line: "office" })));
    expect(lineOf(s, "office").amount).toBe(9.9);
  });
});

describe("business vs personal totals", () => {
  it("splits each row and keeps NON_SPEND out of personal/unmarked", () => {
    const r = businessSplitTotals(
      [
        t({ amount: 100, category: "dining" }),
        t({ amount: 50, category: "fuel", use: "split", pct: 40 }),
        t({ amount: 30, category: "groceries", use: "personal" }),
        t({ amount: 25, category: "shopping", use: null }),
        t({ amount: 900, category: "card_payment", use: null }),
        t({ amount: 900, category: "card_payment", use: "business" }),
        t({ amount: 250, category: "transfers", use: "business" }),
        t({ amount: 2000, category: "income", direction: "credit", use: "business" }),
      ],
      NON_SPEND as ReadonlySet<string>,
    );
    expect(r).toEqual({ business: 370, personal: 60, unmarked: 25, businessCount: 3, personalCount: 2, unmarkedCount: 1, businessIncome: 2000 });
  });
});

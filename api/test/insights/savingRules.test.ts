import { describe, expect, it } from "vitest";
import { computeSavingRules, noSpendStreak, weekStart, type SavingRuleInput } from "../../src/lib/insights/savingRules.js";
import { buildPeriodDigest, lastCompletePeriod, summarizePeriod } from "../../src/lib/insights/periodDigest.js";
import { txn } from "./helpers.js";

const USD = "USD";
const u = (p: Parameters<typeof txn>[0]) => txn({ currency: USD, ...p });
const TODAY = "2026-12-02"; // a Wednesday; week = Nov 30 .. Dec 2

const rule = (p: Partial<SavingRuleInput>): SavingRuleInput => ({
  id: "r1",
  goalId: "g1",
  kind: "per_purchase",
  match: null,
  category: null,
  minAmount: null,
  amount: 3,
  active: true,
  startsOn: "2026-11-01",
  ...p,
});

describe("saving rules: per purchase", () => {
  const txns = [
    u({ postedOn: "2026-10-30", amount: 40, merchant: "DoorDash", category: "food_delivery" }), // before startsOn
    u({ postedOn: "2026-11-10", amount: 30, merchant: "DOORDASH*Burgers", category: "food_delivery" }),
    u({ postedOn: "2026-11-12", amount: 20, merchant: "DoorDash", category: "food_delivery" }), // under the minimum
    u({ postedOn: "2026-12-01", amount: 26, merchant: "doordash", category: "food_delivery" }), // this week
    u({ postedOn: "2026-12-01", amount: 50, merchant: "DoorDash", category: "food_delivery", direction: "credit" }), // a credit never counts
    u({ postedOn: "2026-12-01", amount: 90, merchant: "DoorDash", category: "transfers" }), // NON_SPEND
    u({ postedOn: "2026-12-01", amount: 99, merchant: "DoorDash", category: "food_delivery", currency: "INR" }), // other currency
    u({ postedOn: "2026-12-01", amount: 80, merchant: "DoorDash", category: "food_delivery", supersededBy: "x" }), // superseded
    u({ postedOn: "2026-12-03", amount: 80, merchant: "DoorDash", category: "food_delivery" }), // after today
    u({ postedOn: "2026-11-15", amount: 60, merchant: "Uber Eats", category: "food_delivery" }),
  ];

  it("merchant contains (case-insensitive), minimum, starts_on, base currency only", () => {
    const r = computeSavingRules([rule({ match: "doordash", minAmount: 25 })], txns, [], USD, TODAY);
    expect(r.stats.get("r1")).toEqual({ hits: 2, earned: 6, hitsThisWeek: 1, earnedThisWeek: 3 });
    expect(r.owedByGoal).toEqual([{ goalId: "g1", owed: 6 }]);
  });

  it("category only, and merchant + category together", () => {
    const byCat = computeSavingRules([rule({ category: "food_delivery", amount: 2 })], txns, [], USD, TODAY);
    expect(byCat.stats.get("r1")!.hits).toBe(4); // Nov 10, Nov 12, Nov 15, Dec 1
    expect(byCat.stats.get("r1")!.earned).toBe(8);
    const both = computeSavingRules([rule({ match: "uber", category: "food_delivery" })], txns, [], USD, TODAY);
    expect(both.stats.get("r1")!.hits).toBe(1);
    const wrongCat = computeSavingRules([rule({ match: "uber", category: "shopping" })], txns, [], USD, TODAY);
    expect(wrongCat.stats.get("r1")!.hits).toBe(0);
  });

  it("starts_on cuts off earlier rows", () => {
    const r = computeSavingRules([rule({ match: "doordash", startsOn: "2026-11-11" })], txns, [], USD, TODAY);
    expect(r.stats.get("r1")!.hits).toBe(2); // Nov 12 + Dec 1
  });

  it("a rule with neither merchant nor category earns nothing", () => {
    expect(computeSavingRules([rule({})], txns, [], USD, TODAY).stats.get("r1")!.hits).toBe(0);
  });
});

describe("saving rules: payday", () => {
  const txns = [
    u({ postedOn: "2026-11-14", amount: 2500, merchant: "ACME PAYROLL", category: "income", direction: "credit" }),
    u({ postedOn: "2026-11-20", amount: 150, merchant: "Venmo cashout", category: "income", direction: "credit" }), // under default 200
    u({ postedOn: "2026-11-28", amount: 2500.55, merchant: "ACME PAYROLL", category: "income", direction: "credit" }),
    // An attributed refund (merchant has spend debits) is not income.
    u({ postedOn: "2026-11-02", amount: 400, merchant: "Best Buy", category: "shopping" }),
    u({ postedOn: "2026-11-09", amount: 400, merchant: "Best Buy", category: "income", direction: "credit" }),
  ];
  it("takes a percent of each income credit over the minimum, rounded to cents", () => {
    const r = computeSavingRules([rule({ kind: "payday", amount: 10, minAmount: 200 })], txns, [], USD, TODAY);
    expect(r.stats.get("r1")).toEqual({ hits: 2, earned: 500.06, hitsThisWeek: 0, earnedThisWeek: 0 });
  });
  it("defaults the minimum to 200", () => {
    const r = computeSavingRules([rule({ kind: "payday", amount: 10, minAmount: null })], txns, [], USD, TODAY);
    expect(r.stats.get("r1")!.hits).toBe(2);
  });
});

describe("saving rules: owed", () => {
  const txns = [
    u({ postedOn: "2026-11-10", amount: 30, merchant: "DoorDash", category: "food_delivery" }),
    u({ postedOn: "2026-11-11", amount: 30, merchant: "DoorDash", category: "food_delivery" }),
    u({ postedOn: "2026-11-12", amount: 30, merchant: "Target", category: "shopping" }),
  ];
  const rules = [
    rule({ id: "a", goalId: "g1", match: "doordash", amount: 3 }),
    // Paused after its hit (0024: what it earned before the pause stays; paused days earn nothing).
    rule({ id: "b", goalId: "g1", category: "shopping", amount: 5, active: false, startsOn: "2026-11-05", pausedRanges: [{ from: "2026-11-15", to: null }] }),
    rule({ id: "c", goalId: "g2", match: "target", amount: 1 }),
  ];
  it("owed = earned by the goal's rules minus rule contributions since the earliest start, floored at 0", () => {
    const settled = [
      { goalId: "g1", amount: 4, contributedOn: "2026-11-20" },
      { goalId: "g1", amount: 100, contributedOn: "2026-10-01" }, // before any rule started: ignored
      { goalId: "g2", amount: 5, contributedOn: "2026-11-20" }, // more than earned
    ];
    const r = computeSavingRules(rules, txns, settled, USD, TODAY);
    expect(r.owedByGoal).toEqual([
      { goalId: "g1", owed: 7 }, // 3 + 3 + 5 (paused rules still count what they earned) − 4
      { goalId: "g2", owed: 0 },
    ]);
  });
});

describe("no-spend streak", () => {
  it("counts discretionary-free days up to yesterday; essentials and bills don't break it", () => {
    const txns = [
      u({ postedOn: "2026-11-20", amount: 10, merchant: "Coffee", category: "dining" }),
      u({ postedOn: "2026-11-24", amount: 30, merchant: "DoorDash", category: "food_delivery" }),
      u({ postedOn: "2026-11-25", amount: 90, merchant: "Kroger", category: "groceries" }), // essential
      u({ postedOn: "2026-11-27", amount: 15, merchant: "Netflix", category: "subscriptions" }), // automatic bill
      u({ postedOn: "2026-11-28", amount: 500, merchant: "Card payment", category: "card_payment" }), // NON_SPEND
      u({ postedOn: "2026-11-29", amount: 40, merchant: "Gas", category: "fuel" }), // essential
      u({ postedOn: "2026-11-30", amount: 70, merchant: "Shell", category: "fuel" }),
      u({ postedOn: "2026-11-30", amount: 70, merchant: "Amazon", category: "shopping", currency: "INR" }), // other currency
      u({ postedOn: TODAY, amount: 25, merchant: "Target", category: "shopping" }), // today doesn't count yet
    ];
    // Data through Nov 30 (yesterday = Dec 1 has no rows): Nov 25..30 = 6 days.
    expect(noSpendStreak(txns, USD, TODAY)).toEqual({ current: 6, best90: 6, through: "2026-11-30" });
  });

  it("best90 finds the longest run; a spend day resets current", () => {
    const txns = [
      u({ postedOn: "2026-10-01", amount: 10, merchant: "A", category: "shopping" }),
      u({ postedOn: "2026-10-13", amount: 10, merchant: "B", category: "shopping" }), // Oct 2..12 = 11 days
      u({ postedOn: "2026-11-29", amount: 10, merchant: "Kroger", category: "groceries" }),
      u({ postedOn: "2026-12-01", amount: 10, merchant: "C", category: "dining" }),
    ];
    expect(noSpendStreak(txns, USD, TODAY)).toEqual({ current: 0, best90: 48, through: "2026-12-01" }); // Oct 14..Nov 30
  });

  it("no data → no streak", () => {
    expect(noSpendStreak([], USD, TODAY)).toEqual({ current: 0, best90: 0, through: null });
  });

  it("week starts on Monday", () => {
    expect(weekStart("2026-12-02")).toBe("2026-11-30");
    expect(weekStart("2026-11-30")).toBe("2026-11-30");
    expect(weekStart("2026-12-06")).toBe("2026-11-30");
  });
});

describe("digest nudge", () => {
  const p = lastCompletePeriod("weekly", TODAY);
  const s = summarizePeriod([u({ postedOn: p.from, amount: 12, merchant: "Cafe", category: "dining" })], USD, p);
  const x = { newSubscriptions: [], upcomingDues: [], alertCount: 0 };
  const urls = { app: "https://sv.test/dashboard", settings: "https://sv.test/settings", goals: "https://sv.test/goals" };
  it("adds one line when rules are owed, none otherwise", () => {
    const m = buildPeriodDigest("a@example.com", "Ann", s, { ...x, rulesOwed: 9 }, urls);
    expect(m.text).toContain("You owe your goals $9 from your saving rules: https://sv.test/goals");
    expect(buildPeriodDigest("a@example.com", "Ann", s, x, urls).text).not.toContain("saving rules");
  });
});

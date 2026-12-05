// PennyVault batch 4A (0024), pure: pause ranges (paused rules earn nothing), round-up
// multiplier, weekly cap, skippedReason, goal kinds (bill due dates), payday split.
import { describe, expect, it } from "vitest";
import {
  applyWeeklyCap,
  computeSavingRules,
  isPausedOn,
  ruleHits,
  skippedReason,
  togglePause,
  type SavingRuleInput,
} from "../../src/lib/insights/savingRules.js";
import { billAnchor, checkRecurrence, dueDateAt, goalKindOf, inCycle, nextDueOn } from "../../src/lib/insights/goalKinds.js";
import { checkSplit, lastPayday, parseSplit, splitPlan } from "../../src/lib/insights/paydaySplit.js";
import { txn } from "./helpers.js";

const USD = "USD";
const u = (p: Parameters<typeof txn>[0]) => txn({ currency: USD, ...p });
const TODAY = "2026-12-02"; // Wednesday; week = Nov 30 .. Dec 2

const rule = (p: Partial<SavingRuleInput>): SavingRuleInput => ({
  id: "r1",
  goalId: "g1",
  kind: "per_purchase",
  match: "doordash",
  category: null,
  minAmount: null,
  amount: 2,
  active: true,
  startsOn: "2026-11-01",
  ...p,
});

const dd = (postedOn: string, amount = 10) => u({ postedOn, amount, merchant: "DoorDash", category: "food_delivery" });

describe("pause ranges", () => {
  it("togglePause opens from today, closes yesterday, drops a same-day pause, is idempotent", () => {
    const p = togglePause([], true, "2026-11-10");
    expect(p).toEqual([{ from: "2026-11-10", to: null }]);
    expect(togglePause(p, true, "2026-11-12")).toEqual(p);
    expect(togglePause(p, false, "2026-11-15")).toEqual([{ from: "2026-11-10", to: "2026-11-14" }]);
    expect(togglePause(p, false, "2026-11-10")).toEqual([]);
    expect(togglePause([], false, "2026-11-10")).toEqual([]);
    expect(isPausedOn([{ from: "2026-11-10", to: "2026-11-14" }], "2026-11-14")).toBe(true);
    expect(isPausedOn([{ from: "2026-11-10", to: "2026-11-14" }], "2026-11-15")).toBe(false);
  });

  const txns = [dd("2026-11-05"), dd("2026-11-12"), dd("2026-11-20"), dd("2026-12-01")];

  it("a paused rule earns nothing on paused days; what it earned before stays", () => {
    const paused = rule({ active: false, pausedRanges: [{ from: "2026-11-10", to: null }] });
    expect(ruleHits([paused], txns, USD, TODAY).map((h) => h.postedOn)).toEqual(["2026-11-05"]);
    const resumed = rule({ pausedRanges: [{ from: "2026-11-10", to: "2026-11-19" }] });
    expect(ruleHits([resumed], txns, USD, TODAY).map((h) => h.postedOn)).toEqual(["2026-12-01", "2026-11-20", "2026-11-05"]);
  });

  it("an inactive rule without a range counts as paused since it started", () => {
    expect(ruleHits([rule({ active: false })], txns, USD, TODAY)).toEqual([]);
    const r = computeSavingRules([rule({ active: false })], txns, [], USD, TODAY);
    expect(r.stats.get("r1")!.earned).toBe(0);
    expect(r.owedByGoal).toEqual([{ goalId: "g1", owed: 0 }]);
  });

  it("paused synthetic hits (schedule) are dropped too", () => {
    const s = rule({ kind: "schedule", match: null, cadence: "week", amount: 5, startsOn: "2026-11-02", pausedRanges: [{ from: "2026-11-09", to: "2026-11-22" }] });
    expect(ruleHits([s], [], USD, TODAY).map((h) => h.postedOn)).toEqual(["2026-11-30", "2026-11-23", "2026-11-02"]);
  });

  it("'pause all rules' ranges apply to every rule", () => {
    const r = computeSavingRules([rule({}), rule({ id: "r2", goalId: "g2", match: "door" })], txns, [], USD, TODAY, [], [], [], [{ from: "2026-11-15", to: null }]);
    expect(r.stats.get("r1")!.hits).toBe(2);
    expect(r.stats.get("r2")!.hits).toBe(2);
  });
});

describe("round-up multiplier", () => {
  it("multiplies the gap; default 1", () => {
    const base = rule({ kind: "round_up", match: null, amount: 0, roundTo: 1 });
    const t = [u({ postedOn: "2026-12-01", amount: 3.4, merchant: "Cafe", category: "dining" })];
    expect(ruleHits([base], t, USD, TODAY)[0].amount).toBe(0.6);
    expect(ruleHits([{ ...base, multiplier: 3 }], t, USD, TODAY)[0].amount).toBe(1.8);
    expect(ruleHits([{ ...base, multiplier: 10 }], t, USD, TODAY)[0].amount).toBe(6);
  });
});

describe("weekly cap", () => {
  const owed = [
    { goalId: "g1", owed: 30 },
    { goalId: "g2", owed: 15 },
  ];
  it("no cap: unchanged, capped 0, capLeft null", () => {
    expect(applyWeeklyCap(owed, [], null, TODAY)).toEqual({
      owedByGoal: [
        { goalId: "g1", owed: 30, capped: 0 },
        { goalId: "g2", owed: 15, capped: 0 },
      ],
      capped: 0,
      movedThisWeek: 0,
      capLeft: null,
    });
  });
  it("goals take from the cap in order; the rest is capped", () => {
    const r = applyWeeklyCap(owed, [], 40, TODAY);
    expect(r.owedByGoal).toEqual([
      { goalId: "g1", owed: 30, capped: 0 },
      { goalId: "g2", owed: 10, capped: 5 },
    ]);
    expect(r.capped).toBe(5);
    expect(r.capLeft).toBe(40);
  });
  it("moves this week (Mon..today, any goal) use up the cap; older moves don't", () => {
    const settled = [
      { goalId: "g9", amount: 25, contributedOn: "2026-11-30" },
      { goalId: "g1", amount: 100, contributedOn: "2026-11-29" }, // last week
    ];
    const r = applyWeeklyCap(owed, settled, 40, TODAY);
    expect(r.movedThisWeek).toBe(25);
    expect(r.capLeft).toBe(15);
    expect(r.owedByGoal).toEqual([
      { goalId: "g1", owed: 15, capped: 15 },
      { goalId: "g2", owed: 0, capped: 15 },
    ]);
    const full = applyWeeklyCap(owed, [{ goalId: "g1", amount: 50, contributedOn: TODAY }], 40, TODAY);
    expect(full.capLeft).toBe(0);
    expect(full.owedByGoal.every((o) => o.owed === 0)).toBe(true);
    expect(full.capped).toBe(45);
  });
});

describe("skippedReason", () => {
  const base = { rulesPaused: false, lowBalanceFloor: 500, floorAccountId: "a1", floorBalance: 400 };
  it("paused wins over low balance", () => {
    expect(skippedReason({ ...base, rulesPaused: true })).toBe("paused");
    expect(skippedReason(base)).toBe("low_balance");
  });
  it("needs a floor, an account and a stored balance below the floor", () => {
    expect(skippedReason({ ...base, floorBalance: 500 })).toBeNull();
    expect(skippedReason({ ...base, floorBalance: null })).toBeNull();
    expect(skippedReason({ ...base, floorAccountId: null })).toBeNull();
    expect(skippedReason({ ...base, lowBalanceFloor: null })).toBeNull();
  });
});

describe("goal kinds: bill due dates", () => {
  const month = { every: "month" as const, days: null };
  it("anchor = next date with dueDay (clamped), or firstDueOn, or today + days", () => {
    expect(billAnchor(month, 15, "2026-12-02")).toBe("2026-12-15");
    expect(billAnchor(month, 1, "2026-12-02")).toBe("2027-01-01");
    expect(billAnchor(month, 2, "2026-12-02")).toBe("2026-12-02");
    expect(billAnchor(month, 31, "2027-02-10")).toBe("2027-02-28");
    expect(billAnchor(month, 5, "2026-12-02", "2027-03-05")).toBe("2027-03-05");
    expect(billAnchor({ every: "days", days: 10 }, null, "2026-12-02")).toBe("2026-12-12");
  });
  it("later due dates step by month / quarter / year / days, keeping the due day", () => {
    expect(dueDateAt("2027-01-31", month, 31, 1)).toBe("2027-02-28");
    expect(dueDateAt("2027-01-31", month, 31, 2)).toBe("2027-03-31");
    expect(dueDateAt("2026-12-15", { every: "quarter", days: null }, 15, 1)).toBe("2027-03-15");
    expect(dueDateAt("2026-12-15", { every: "year", days: null }, 15, 1)).toBe("2027-12-15");
    expect(dueDateAt("2026-12-12", { every: "days", days: 10 }, null, 3)).toBe("2027-01-11");
  });
  it("nextDueOn = the anchor until paid, then the first due date after the paid one", () => {
    expect(nextDueOn("2026-12-15", month, 15, null)).toBe("2026-12-15");
    expect(nextDueOn("2026-12-15", month, 15, "2026-12-15")).toBe("2027-01-15");
    expect(nextDueOn("2026-12-15", month, 15, "2027-01-15")).toBe("2027-02-15");
    // A paid date from an older schedule (anchor recomputed later) still moves past it.
    expect(nextDueOn("2026-12-20", month, 20, "2026-12-22")).toBe("2027-01-20");
    expect(nextDueOn("2026-12-20", month, 20, "2026-11-30")).toBe("2026-12-20");
  });
  it("checkRecurrence", () => {
    expect(checkRecurrence(null, null, false)).toBe("recurrence_required");
    expect(checkRecurrence(month, null, false)).toBe("due_day_required");
    expect(checkRecurrence(month, null, true)).toBeNull();
    expect(checkRecurrence(month, 32, false)).toBe("invalid_due_day");
    expect(checkRecurrence({ every: "days", days: null }, null, false)).toBe("invalid_recurrence");
    expect(checkRecurrence({ every: "days", days: 367 }, null, false)).toBe("invalid_recurrence");
    expect(checkRecurrence({ every: "days", days: 14 }, null, false)).toBeNull();
  });
  it("current cycle = contributions created on/after the cycle start; unknown kinds are standard", () => {
    const at = (iso: string) => ({ createdAt: new Date(iso) });
    const c = [at("2026-11-01T00:00:00Z"), at("2026-12-01T10:00:00Z"), at("2026-12-02T00:00:00Z")];
    expect(inCycle(c, new Date("2026-12-01T10:00:00Z"))).toHaveLength(2);
    expect(inCycle(c, null)).toHaveLength(3);
    expect(goalKindOf(null)).toBe("standard");
    expect(goalKindOf("bill")).toBe("bill");
    expect(goalKindOf("weird")).toBe("standard");
  });
});

describe("payday split", () => {
  it("checkSplit: exactly one of pct/amount, ranges, Σ pct ≤ 100, unique goals, ≤ 20 lines", () => {
    const l = (goalId: string, pct: number | null, amount: number | null) => ({ goalId, pct, amount });
    expect(checkSplit([l("a", 60, null), l("b", 40, null), l("c", null, 25)], USD)).toBeNull();
    expect(checkSplit([l("a", 60, null), l("b", 40.01, null)], USD)).toBe("split_over_100");
    expect(checkSplit([l("a", 10, 5)], USD)).toBe("invalid_split_line");
    expect(checkSplit([l("a", null, null)], USD)).toBe("invalid_split_line");
    expect(checkSplit([l("a", 0, null)], USD)).toBe("invalid_split_line");
    expect(checkSplit([l("a", null, 1_000_001)], USD)).toBe("invalid_split_line");
    expect(checkSplit([l("a", null, 1_000_001)], "INR")).toBeNull();
    expect(checkSplit([l("a", 10, null), l("a", null, 5)], USD)).toBe("duplicate_goal");
    expect(checkSplit(Array.from({ length: 21 }, (_, i) => l(`g${i}`, null, 1)), USD)).toBe("too_many_lines");
    expect(checkSplit([], USD)).toBeNull();
  });
  it("parseSplit drops malformed stored lines", () => {
    expect(parseSplit([{ goalId: "a", pct: 10, amount: null }, { pct: 5 }, "x", null])).toEqual([{ goalId: "a", pct: 10, amount: null }]);
    expect(parseSplit(null)).toEqual([]);
  });
  it("lastPayday = latest income credit ≥ min in 62 days (payday rule detection), refunds excluded", () => {
    const pay = (postedOn: string, amount: number, merchant = "ACME PAYROLL", id?: string) => u({ ...(id ? { id } : {}), postedOn, amount, merchant, category: "income", direction: "credit" });
    const txns = [
      pay("2026-09-15", 3000), // > 62 days back
      pay("2026-11-14", 2500, "ACME PAYROLL", "p1"),
      pay("2026-11-28", 150), // under the $200 minimum
      u({ postedOn: "2026-11-20", amount: 60, merchant: "Target", category: "shopping" }),
      pay("2026-11-30", 400, "Target"), // a refund from a merchant the user spends at
    ];
    expect(lastPayday(txns, USD, TODAY)).toEqual({ date: "2026-11-14", amount: 2500, transactionId: "p1" });
    expect(lastPayday(txns, USD, TODAY, 100)?.date).toBe("2026-11-28");
    expect(lastPayday([], USD, TODAY)).toBeNull();
  });
  it("splitPlan: amount as is, pct of the payday, null without one", () => {
    const lines = [
      { goalId: "a", pct: 10, amount: null },
      { goalId: "b", pct: null, amount: 50 },
    ];
    expect(splitPlan(lines, { date: "2026-11-14", amount: 2500, transactionId: "p1" }).map((l) => l.plannedAmount)).toEqual([250, 50]);
    expect(splitPlan(lines, null).map((l) => l.plannedAmount)).toEqual([null, 50]);
  });
});

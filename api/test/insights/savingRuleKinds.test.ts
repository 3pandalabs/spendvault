// 0013 saving rule kinds, goal pace, streak freezes and the PennyVault nudge (pure).
import { describe, expect, it } from "vitest";
import {
  challengeWeeks,
  computeSavingRules,
  freezeTarget,
  noSpendStreak,
  roundUpGap,
  ruleHits,
  rulesNeedFrom,
  scheduleDates,
  type SavingRuleInput,
} from "../../src/lib/insights/savingRules.js";
import { weeklyPace } from "../../src/lib/insights/goals.js";
import { buildNudgeMail, makeNudgeOffToken, nudgeWeekDue, readNudgeOffToken } from "../../src/lib/insights/pennyNudge.js";
import { monthly, txn } from "./helpers.js";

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
  cadence: null,
  roundTo: null,
  reverse: false,
  baseline: null,
  ...p,
});

const stats = (r: SavingRuleInput, txns = [] as ReturnType<typeof u>[]) => computeSavingRules([r], txns, [], USD, TODAY).stats.get(r.id)!;

describe("schedule", () => {
  it("weekly / biweekly from startsOn up to today", () => {
    expect(scheduleDates("2026-11-01", "week", TODAY)).toEqual(["2026-11-01", "2026-11-08", "2026-11-15", "2026-11-22", "2026-11-29"]);
    expect(scheduleDates("2026-11-01", "biweek", TODAY)).toEqual(["2026-11-01", "2026-11-15", "2026-11-29"]);
    expect(stats(rule({ kind: "schedule", cadence: "week", amount: 5 }))).toEqual({ hits: 5, earned: 25, hitsThisWeek: 0, earnedThisWeek: 0 });
  });

  it("monthly keeps the day, clamped to the month's end", () => {
    expect(scheduleDates("2026-08-31", "month", TODAY)).toEqual(["2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30"]);
    expect(stats(rule({ kind: "schedule", cadence: "month", amount: 20, startsOn: "2026-08-31" }))).toEqual({ hits: 4, earned: 80, hitsThisWeek: 1, earnedThisWeek: 20 });
  });

  it("synthetic hits have no transaction and a stable hit id", () => {
    const hits = ruleHits([rule({ kind: "schedule", cadence: "biweek", amount: 5 })], [], USD, TODAY);
    expect(hits[0]).toEqual({ hitId: "r1:2026-11-29", kind: "schedule", transactionId: null, ruleId: "r1", goalId: "g1", amount: 5, postedOn: "2026-11-29", merchant: null, txnAmount: null });
  });

  it("nothing before startsOn or after today", () => {
    expect(scheduleDates("2026-12-03", "week", TODAY)).toEqual([]);
  });
});

describe("round_up", () => {
  it("rounds to 1, 2 or 5; exact multiples earn nothing", () => {
    expect(roundUpGap(3.4, 1)).toBe(0.6);
    expect(roundUpGap(3.4, 5)).toBe(1.6);
    expect(roundUpGap(7, 2)).toBe(1);
    expect(roundUpGap(10, 1)).toBe(0);
    expect(roundUpGap(10, 5)).toBe(0);
    expect(roundUpGap(0.29, 1)).toBe(0.71);
  });

  it("counts spend debits in the base currency only", () => {
    const txns = [
      u({ postedOn: "2026-11-10", amount: 3.4 }),
      u({ postedOn: "2026-11-11", amount: 10 }), // exact: no hit
      u({ postedOn: "2026-12-01", amount: 8.75 }),
      u({ postedOn: "2026-11-12", amount: 4.5, direction: "credit", category: "income" }),
      u({ postedOn: "2026-11-12", amount: 4.5, category: "transfers" }),
      u({ postedOn: "2026-11-12", amount: 4.5, currency: "INR" }),
    ];
    const r = rule({ kind: "round_up", roundTo: 1, amount: 0 });
    expect(stats(r, txns)).toEqual({ hits: 2, earned: 0.85, hitsThisWeek: 1, earnedThisWeek: 0.25 });
    const hits = ruleHits([r], txns, USD, TODAY);
    expect(hits.map((h) => [h.kind, h.amount, h.txnAmount, h.hitId === `${h.transactionId}:r1`])).toEqual([
      ["round_up", 0.25, 8.75, true],
      ["round_up", 0.6, 3.4, true],
    ]);
  });
});

describe("challenge_52", () => {
  it("week n earns n × step", () => {
    expect(challengeWeeks("2026-11-11", 1, false, TODAY)).toEqual([
      ["2026-11-11", 1],
      ["2026-11-18", 2],
      ["2026-11-25", 3],
      ["2026-12-02", 4],
    ]);
    expect(stats(rule({ kind: "challenge_52", amount: 1, startsOn: "2026-11-11" }))).toEqual({ hits: 4, earned: 10, hitsThisWeek: 1, earnedThisWeek: 4 });
  });

  it("reverse counts down from 52 × step", () => {
    expect(stats(rule({ kind: "challenge_52", amount: 2, reverse: true, startsOn: "2026-11-11" })).earned).toBe((52 + 51 + 50 + 49) * 2);
  });

  it("ends after 52 weeks", () => {
    const s = stats(rule({ kind: "challenge_52", amount: 1, startsOn: "2025-11-01" }));
    expect(s.hits).toBe(52);
    expect(s.earned).toBe((52 * 53) / 2);
  });
});

describe("percent_of_purchase", () => {
  const txns = [
    u({ postedOn: "2026-11-10", amount: 30, merchant: "DoorDash", category: "food_delivery" }),
    u({ postedOn: "2026-11-11", amount: 12.34, merchant: "DoorDash", category: "food_delivery" }),
    u({ postedOn: "2026-11-11", amount: 0.01, merchant: "DoorDash", category: "food_delivery" }), // rounds to 0
    u({ postedOn: "2026-11-12", amount: 50, merchant: "Target", category: "shopping" }),
    u({ postedOn: "2026-10-30", amount: 40, merchant: "DoorDash", category: "food_delivery" }), // before startsOn
  ];

  it("a percent of each matching purchase, rounded to cents", () => {
    expect(stats(rule({ kind: "percent_of_purchase", match: "doordash", amount: 10 }), txns)).toMatchObject({ hits: 2, earned: 4.23 });
    expect(stats(rule({ kind: "percent_of_purchase", category: "shopping", amount: 5, minAmount: 60 }), txns).hits).toBe(0);
  });
});

describe("spend_less", () => {
  // Weeks: Oct 26–Nov 1, Nov 2–8, Nov 9–15 before the start; Nov 16–22, Nov 23–29 complete; Nov 30– still open.
  const food = (postedOn: string, amount: number) => u({ postedOn, amount, merchant: "DoorDash", category: "food_delivery" });
  const txns = [
    food("2026-10-27", 60),
    food("2026-11-03", 30),
    u({ postedOn: "2026-11-10", amount: 99, merchant: "Target", category: "shopping" }), // not matched
    food("2026-11-18", 10),
    food("2026-11-24", 40),
    food("2026-11-30", 1), // open week
  ];
  const r = rule({ kind: "spend_less", category: "food_delivery", cadence: "week", amount: 0, startsOn: "2026-11-16" });

  it("baseline = average of the 3 weeks before; earns per completed week, dated its last day", () => {
    const hits = ruleHits([r], txns, USD, TODAY);
    expect(hits.map((h) => [h.postedOn, h.amount, h.transactionId, h.hitId])).toEqual([["2026-11-22", 20, null, "r1:2026-11-22"]]); // 30 − 10; Nov 23–29 spent 40 > 30
  });

  it("a user baseline wins", () => {
    expect(ruleHits([{ ...r, baseline: 50 }], txns, USD, TODAY).map((h) => [h.postedOn, h.amount])).toEqual([
      ["2026-11-29", 10],
      ["2026-11-22", 40],
    ]);
  });

  it("a mid-week start counts from the next full week", () => {
    expect(ruleHits([{ ...r, startsOn: "2026-11-17", baseline: 50 }], txns, USD, TODAY).map((h) => h.postedOn)).toEqual(["2026-11-29"]);
  });

  it("no history before the start → no automatic baseline → no hits", () => {
    expect(ruleHits([r], txns.filter((t) => t.postedOn >= "2026-11-16"), USD, TODAY)).toEqual([]);
  });

  it("monthly periods", () => {
    const m = rule({ kind: "spend_less", match: "doordash", cadence: "month", amount: 0, baseline: 100, startsOn: "2026-10-01" });
    // Oct: 60 → 40 back; Nov: 30 + 10 + 40 + 1 = 81 → 19 back; Dec is still open.
    expect(ruleHits([m], txns, USD, TODAY).map((h) => [h.postedOn, h.amount])).toEqual([
      ["2026-11-30", 19],
      ["2026-10-31", 40],
    ]);
  });
});

describe("cancelled_subscription", () => {
  const netflix = monthly("Netflix", "subscriptions", "2026-06", [15.49, 15.49, 15.49, 15.49], 5).map((t) => ({ ...t, currency: USD })); // Jun 5 .. Sep 5
  const r = rule({ kind: "cancelled_subscription", match: "netflix", amount: 15.49, startsOn: "2026-09-20" });

  it("the monthly amount, once a month after the expected charge didn't come", () => {
    const hits = ruleHits([r], netflix, USD, TODAY);
    expect(hits.map((h) => [h.postedOn, h.amount, h.transactionId, h.kind])).toEqual([
      ["2026-11-05", 15.49, null, "cancelled_subscription"],
      ["2026-10-05", 15.49, null, "cancelled_subscription"],
    ]);
  });

  it("only from startsOn; within the grace period nothing yet", () => {
    expect(ruleHits([{ ...r, startsOn: "2026-10-10" }], netflix, USD, TODAY).map((h) => h.postedOn)).toEqual(["2026-11-05"]);
    expect(ruleHits([r], netflix, USD, "2026-10-11")).toEqual([]);
  });

  it("a new charge means it didn't stop", () => {
    const again = [...netflix, u({ postedOn: "2026-11-05", amount: 15.49, merchant: "Netflix", category: "subscriptions" })];
    expect(ruleHits([r], again, USD, TODAY)).toEqual([]);
  });

  it("no detected subscription → no hits", () => {
    expect(ruleHits([{ ...r, match: "hulu" }], netflix, USD, TODAY)).toEqual([]);
  });

  it("the loader reaches 400 days back for detection", () => {
    expect(rulesNeedFrom([r], TODAY)).toBe("2025-08-16");
  });
});

describe("refund", () => {
  const txns = [
    u({ postedOn: "2026-11-05", amount: 40, merchant: "Amazon", category: "shopping" }),
    u({ postedOn: "2026-11-10", amount: 20, merchant: "Amazon", category: "income", direction: "credit" }), // attributed refund
    u({ postedOn: "2026-11-11", amount: 5, merchant: "Income/refund", descriptionRaw: "CASHBACK REWARD", category: "income", direction: "credit" }),
    u({ postedOn: "2026-11-12", amount: 3000, merchant: "Acme Payroll", descriptionRaw: "ACME PAYROLL", category: "income", direction: "credit" }), // salary
    u({ postedOn: "2026-11-13", amount: 2500, merchant: "Income/refund", descriptionRaw: "SALARY CREDIT NOV", category: "income", direction: "credit" }), // generic bucket name isn't a refund
  ];

  it("refund and cashback credits earn a percent", () => {
    expect(stats(rule({ kind: "refund", amount: 100 }), txns)).toMatchObject({ hits: 2, earned: 25 });
    expect(stats(rule({ kind: "refund", amount: 50, minAmount: 10 }), txns)).toMatchObject({ hits: 1, earned: 10 });
  });
});

describe("mixed rules: one source", () => {
  it("owed sums every kind; hits are newest first", () => {
    const rules = [rule({ id: "a", kind: "schedule", cadence: "week", amount: 5 }), rule({ id: "b", kind: "round_up", roundTo: 1, amount: 0 })];
    const txns = [u({ postedOn: "2026-11-29", amount: 2.5 })];
    const r = computeSavingRules(rules, txns, [{ goalId: "g1", amount: 10, contributedOn: "2026-11-20" }], USD, TODAY);
    expect(r.owedByGoal).toEqual([{ goalId: "g1", owed: 15.5 }]);
    const hits = ruleHits(rules, txns, USD, TODAY);
    expect(hits.slice(0, 2).map((h) => h.kind).sort()).toEqual(["round_up", "schedule"]);
    expect(new Set(hits.map((h) => h.hitId)).size).toBe(hits.length);
  });
});

describe("streak freeze", () => {
  // Discretionary spend on Nov 25 (week of Nov 23) breaks the streak.
  const txns = [
    u({ postedOn: "2026-11-15", amount: 10, category: "groceries" }),
    u({ postedOn: "2026-11-25", amount: 10, category: "dining" }),
    u({ postedOn: "2026-12-01", amount: 10, category: "groceries" }),
  ];

  it("a frozen week counts as discretionary-free", () => {
    expect(noSpendStreak(txns, USD, TODAY)).toEqual({ current: 6, best90: 10, through: "2026-12-01" });
    expect(noSpendStreak(txns, USD, TODAY, ["2026-11-23"])).toEqual({ current: 17, best90: 17, through: "2026-12-01" });
    expect(noSpendStreak(txns, USD, TODAY, ["2026-11-16"]).current).toBe(6); // the wrong week changes nothing
  });

  it("targets the most recent missed week, else the current week", () => {
    expect(freezeTarget(txns, USD, TODAY, [])).toBe("2026-11-23");
    expect(freezeTarget(txns, USD, TODAY, ["2026-11-23"])).toBe("2026-11-30");
    expect(freezeTarget(txns, USD, TODAY, ["2026-11-23", "2026-11-30"])).toBeNull();
  });
});

describe("goal weekly pace", () => {
  const goal = (targetAmount: number, targetDate: string | null, contributions: Array<{ amount: number; contributedOn: string }>) => ({ targetAmount, targetDate, contributions });

  it("perWeekNeeded = remaining / weeks left; onTrack from the last 8 weeks", () => {
    expect(weeklyPace(goal(1000, "2026-12-29", [{ amount: 200, contributedOn: "2026-11-01" }]), TODAY)).toEqual({ perWeekNeeded: 200, onTrack: false }); // 28 days = 4 weeks
    expect(weeklyPace(goal(2000, "2026-12-29", [{ amount: 1600, contributedOn: "2026-11-01" }]), TODAY)).toEqual({ perWeekNeeded: 100, onTrack: true });
    expect(weeklyPace(goal(2000, "2026-12-29", [{ amount: 1600, contributedOn: "2026-10-01" }]), TODAY)).toEqual({ perWeekNeeded: 100, onTrack: false }); // too old
    expect(weeklyPace(goal(100, "2026-12-02", []), TODAY)).toEqual({ perWeekNeeded: 100, onTrack: false }); // due today: 1 week
  });

  it("null without a date; done; overdue", () => {
    expect(weeklyPace(goal(1000, null, []), TODAY)).toEqual({ perWeekNeeded: null, onTrack: null });
    expect(weeklyPace(goal(100, "2027-01-01", [{ amount: 100, contributedOn: "2026-11-01" }]), TODAY)).toEqual({ perWeekNeeded: null, onTrack: true });
    expect(weeklyPace(goal(100, "2026-11-01", []), TODAY)).toEqual({ perWeekNeeded: null, onTrack: false });
  });
});

describe("PennyVault nudge", () => {
  const on = { pennyvaultNudge: true, lastPennyvaultNudge: null };

  it("due on Sunday from 5pm, once per week, opt-in only", () => {
    expect(nudgeWeekDue(on, "2026-12-06", 17)).toBe("2026-11-30");
    expect(nudgeWeekDue(on, "2026-12-06", 16)).toBeNull();
    expect(nudgeWeekDue(on, "2026-12-05", 20)).toBeNull();
    expect(nudgeWeekDue({ ...on, lastPennyvaultNudge: "2026-11-30" }, "2026-12-06", 20)).toBeNull();
    expect(nudgeWeekDue({ ...on, pennyvaultNudge: false }, "2026-12-06", 20)).toBeNull();
  });

  it("plain copy, PennyVault link, turn-off link, never 'invest'", () => {
    const m = buildNudgeMail("a@example.com", "Ann", 12.5, USD, { app: "https://pennyvault.3pandalabs.com/app", off: "https://api.test/pennyvault-nudge/off?t=x" });
    expect(m.text).toContain("Your saving rules add up to $12.50 this week. Move it to your goal account when you're ready.");
    expect(m.text).toContain("https://pennyvault.3pandalabs.com/app");
    expect(m.html).toContain("https://api.test/pennyvault-nudge/off?t=x");
    expect(`${m.subject} ${m.text} ${m.html}`.toLowerCase()).not.toContain("invest");
  });

  it("turn-off token round-trips and rejects forgeries", () => {
    const key = "1".repeat(64);
    const t = makeNudgeOffToken("user-1", key);
    expect(readNudgeOffToken(t, key)).toBe("user-1");
    expect(readNudgeOffToken(t, "2".repeat(64))).toBeNull();
    expect(readNudgeOffToken("garbage", key)).toBeNull();
    expect(readNudgeOffToken(undefined, key)).toBeNull();
  });
});

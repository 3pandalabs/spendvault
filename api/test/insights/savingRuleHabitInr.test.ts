// 0014 (pure): habit rule hits from logs, per-currency limits, INR round-up /
// payday / owed / nudge copy, and detected-move detection.
import { describe, expect, it } from "vitest";
import { computeSavingRules, ruleHits, ruleLimits, RULE_LIMITS, roundUpGap, type HabitLog, type SavingRuleInput } from "../../src/lib/insights/savingRules.js";
import { detectMoves, mentionTerms, moveIdOf, type GoalAccountInput } from "../../src/lib/insights/detectedMoves.js";
import { buildNudgeMail } from "../../src/lib/insights/pennyNudge.js";
import { formatMoney } from "../../src/lib/insights/util.js";
import { txn } from "./helpers.js";

const TODAY = "2026-12-02"; // Wednesday; week = Nov 30 .. Dec 2

const rule = (p: Partial<SavingRuleInput>): SavingRuleInput => ({
  id: "r1",
  goalId: "g1",
  kind: "habit",
  match: null,
  category: null,
  minAmount: null,
  amount: 5,
  active: true,
  startsOn: "2026-11-20",
  cadence: null,
  roundTo: null,
  reverse: false,
  baseline: null,
  maxPerDay: 1,
  ...p,
});

describe("habit hits", () => {
  const logs: HabitLog[] = [
    { id: "l1", ruleId: "r1", loggedOn: "2026-12-01" },
    { id: "l2", ruleId: "r1", loggedOn: "2026-12-01" },
    { id: "l3", ruleId: "r1", loggedOn: "2026-11-25" },
    { id: "l4", ruleId: "r1", loggedOn: "2026-11-10" }, // before startsOn: no hit
    { id: "l5", ruleId: "r1", loggedOn: "2026-12-05" }, // after today: no hit
    { id: "l6", ruleId: "other", loggedOn: "2026-12-01" }, // another rule's log
  ];

  it("one synthetic hit per log, hitId = ruleId:logId, dated the log date", () => {
    const hits = ruleHits([rule({})], [], "USD", TODAY, logs);
    expect(hits.map((h) => [h.hitId, h.postedOn, h.amount, h.transactionId, h.kind])).toEqual([
      ["r1:l1", "2026-12-01", 5, null, "habit"],
      ["r1:l2", "2026-12-01", 5, null, "habit"],
      ["r1:l3", "2026-11-25", 5, null, "habit"],
    ]);
  });

  it("no logs → no hits; stats and owed are sums of the hits", () => {
    expect(ruleHits([rule({})], [], "USD", TODAY)).toEqual([]);
    const r = computeSavingRules([rule({})], [], [{ goalId: "g1", amount: 4, contributedOn: "2026-11-30" }], "USD", TODAY, [], logs);
    expect(r.stats.get("r1")).toEqual({ hits: 3, earned: 15, hitsThisWeek: 2, earnedThisWeek: 10 });
    expect(r.owedByGoal).toEqual([{ goalId: "g1", owed: 11 }]);
  });
});

describe("per-currency limits (one table)", () => {
  it("INR has its own row; anything else uses USD", () => {
    expect(ruleLimits("INR")).toBe(RULE_LIMITS.INR);
    expect(ruleLimits("USD")).toBe(RULE_LIMITS.USD);
    expect(ruleLimits("EUR")).toBe(RULE_LIMITS.USD);
    expect(RULE_LIMITS.INR.roundTo).toEqual([10, 50, 100]);
    expect(RULE_LIMITS.USD.roundTo).toEqual([1, 2, 5]);
    for (const k of ["perPurchaseMax", "scheduleMax", "subscriptionMax", "challengeStepMax", "habitMax", "baselineMax", "paydayDefaultMin"] as const) {
      expect(RULE_LIMITS.INR[k]).toBeGreaterThan(RULE_LIMITS.USD[k]);
    }
  });
});

describe("INR user", () => {
  const inr = (p: Parameters<typeof txn>[0]) => txn({ currency: "INR", ...p });

  it("round_up to ₹10 / ₹100", () => {
    expect(roundUpGap(243, 10)).toBe(7);
    expect(roundUpGap(243, 100)).toBe(57);
    const rows = [inr({ postedOn: "2026-12-01", amount: 243, merchant: "Swiggy", category: "food_delivery" }), inr({ postedOn: "2026-12-01", amount: 500, merchant: "DMart", category: "groceries" })];
    const hits = ruleHits([rule({ kind: "round_up", roundTo: 100, amount: 0 })], rows, "INR", TODAY);
    expect(hits.map((h) => h.amount)).toEqual([57]); // ₹500 is an exact multiple
  });

  it("payday default minimum is ₹10,000 (USD keeps 200)", () => {
    const salary = (amount: number) => inr({ postedOn: "2026-12-01", amount, merchant: "ACME PVT LTD", category: "income", direction: "credit", descriptionRaw: "SALARY ACME" });
    const r = rule({ kind: "payday", amount: 10, minAmount: null });
    expect(ruleHits([r], [salary(9_000)], "INR", TODAY)).toEqual([]);
    expect(ruleHits([r], [salary(50_000)], "INR", TODAY).map((h) => h.amount)).toEqual([5_000]);
    const usd = txn({ currency: "USD", postedOn: "2026-12-01", amount: 300, merchant: "ACME INC", category: "income", direction: "credit", descriptionRaw: "PAYROLL" });
    expect(ruleHits([r], [usd], "USD", TODAY).map((h) => h.amount)).toEqual([30]);
  });

  it("only INR rows count for an INR user; owed in INR", () => {
    const rows = [inr({ postedOn: "2026-12-01", amount: 450, merchant: "Zomato", category: "food_delivery" }), txn({ currency: "USD", postedOn: "2026-12-01", amount: 20, merchant: "Zomato", category: "food_delivery" })];
    const r = computeSavingRules([rule({ kind: "per_purchase", match: "zomato", amount: 50 })], rows, [], "INR", TODAY);
    expect(r.stats.get("r1")!.hits).toBe(1);
    expect(r.owedByGoal[0].owed).toBe(50);
  });

  it("nudge and digest amounts use the user's currency", () => {
    expect(formatMoney(125000, "INR")).toBe("₹1,25,000");
    const mail = buildNudgeMail("a@example.com", "Asha", 1250, "INR", { app: "https://app", off: "https://off" });
    expect(mail.subject).toContain("₹1,250");
    expect(mail.text).not.toContain("$");
  });
});

// ---------------------------------------------------------------- detected moves

const CHECKING = "acct-checking";
const SAVINGS = "acct-savings";
const CARD = "acct-card";
const BANKS = new Set([CHECKING, SAVINGS]);
const goal = (p: Partial<GoalAccountInput> = {}): GoalAccountInput => ({ goalId: "g1", label: "Ally savings", institutionKey: "ally", linkedAccountId: SAVINGS, since: "2026-11-20", hasOwnTxns: true, ...p });
const usd = (p: Parameters<typeof txn>[0]) => txn({ currency: "USD", category: "transfers", ...p });

describe("detectMoves (a) pairs", () => {
  it("pairs a bank debit with a goal-account credit (±0.01, ±3 days)", () => {
    const d = usd({ id: "t-d1", accountId: CHECKING, postedOn: "2026-11-25", amount: 50, merchant: "Transfer" });
    const c = usd({ id: "t-c1", accountId: SAVINGS, postedOn: "2026-11-27", amount: 50.01, direction: "credit", merchant: "Transfer" });
    const moves = detectMoves([goal()], [d, c], "USD", TODAY, BANKS);
    expect(moves).toEqual([{ moveId: moveIdOf("g1", ["t-d1", "t-c1"]), goalId: "g1", amount: 50, date: "2026-11-25", fromAccountId: CHECKING, toAccountId: SAVINGS, transactionIds: ["t-d1", "t-c1"] }]);
    expect(moves[0].moveId).toMatch(/^[0-9a-f]{24}$/);
    expect(moveIdOf("g1", ["t-c1", "t-d1"])).toBe(moves[0].moveId); // order-free
  });

  it("no pair: amount off by more than 0.01, more than 3 days apart, card debit, before since, after today", () => {
    const rows = [
      usd({ id: "a1", accountId: CHECKING, postedOn: "2026-11-25", amount: 50 }),
      usd({ id: "a2", accountId: SAVINGS, postedOn: "2026-11-25", amount: 50.02, direction: "credit" }),
      usd({ id: "b1", accountId: CHECKING, postedOn: "2026-11-21", amount: 70 }),
      usd({ id: "b2", accountId: SAVINGS, postedOn: "2026-11-25", amount: 70, direction: "credit" }),
      usd({ id: "c1", accountId: CARD, postedOn: "2026-11-26", amount: 90, category: "shopping" }),
      usd({ id: "c2", accountId: SAVINGS, postedOn: "2026-11-26", amount: 90, direction: "credit" }),
      usd({ id: "d1", accountId: CHECKING, postedOn: "2026-11-18", amount: 30 }),
      usd({ id: "d2", accountId: SAVINGS, postedOn: "2026-11-19", amount: 30, direction: "credit" }),
      usd({ id: "e1", accountId: CHECKING, postedOn: "2026-12-03", amount: 40 }),
      usd({ id: "e2", accountId: SAVINGS, postedOn: "2026-12-03", amount: 40, direction: "credit" }),
    ];
    expect(detectMoves([goal()], rows, "USD", TODAY, BANKS)).toEqual([]);
  });

  it("each row used once; closest credit wins; decided moves and their rows are skipped", () => {
    const rows = [
      usd({ id: "d1", accountId: CHECKING, postedOn: "2026-11-24", amount: 25 }),
      usd({ id: "d2", accountId: CHECKING, postedOn: "2026-11-26", amount: 25 }),
      usd({ id: "c1", accountId: SAVINGS, postedOn: "2026-11-27", amount: 25, direction: "credit" }),
      usd({ id: "c2", accountId: SAVINGS, postedOn: "2026-11-24", amount: 25, direction: "credit" }),
    ];
    const moves = detectMoves([goal()], rows, "USD", TODAY, BANKS);
    expect(moves.map((m) => m.transactionIds)).toEqual([
      ["d2", "c1"],
      ["d1", "c2"],
    ]);
    const decided = moves[1].moveId;
    const left = detectMoves([goal()], rows, "USD", TODAY, BANKS, new Set(["d1", "c2"]), new Set([decided]));
    expect(left.map((m) => m.transactionIds)).toEqual([["d2", "c1"]]);
  });

  it("other currencies and superseded rows don't count", () => {
    const rows = [
      txn({ id: "x1", currency: "INR", accountId: CHECKING, postedOn: "2026-11-25", amount: 50, category: "transfers" }),
      usd({ id: "x2", accountId: SAVINGS, postedOn: "2026-11-25", amount: 50, direction: "credit" }),
      usd({ id: "y1", accountId: CHECKING, postedOn: "2026-11-25", amount: 60, supersededBy: "z" }),
      usd({ id: "y2", accountId: SAVINGS, postedOn: "2026-11-25", amount: 60, direction: "credit" }),
    ];
    expect(detectMoves([goal()], rows, "USD", TODAY, BANKS)).toEqual([]);
  });
});

describe("detectMoves (b) mentions", () => {
  it("a transfers debit naming the account label or institution, when the goal account has no rows", () => {
    const rows = [
      usd({ id: "m1", accountId: CHECKING, postedOn: "2026-11-28", amount: 75, merchant: "Transfer", descriptionRaw: "ONLINE TRANSFER TO ALLY BANK SAVINGS" }),
      usd({ id: "m2", accountId: CHECKING, postedOn: "2026-11-29", amount: 20, merchant: "Zelle", descriptionRaw: "ZELLE TO BOB" }),
      usd({ id: "m3", accountId: CHECKING, postedOn: "2026-11-29", amount: 20, merchant: "Ally", descriptionRaw: "ALLY", category: "shopping" }), // not a transfer
    ];
    const g = goal({ linkedAccountId: null, hasOwnTxns: false });
    expect(detectMoves([g], rows, "USD", TODAY, BANKS)).toEqual([{ moveId: moveIdOf("g1", ["m1"]), goalId: "g1", amount: 75, date: "2026-11-28", fromAccountId: CHECKING, toAccountId: null, transactionIds: ["m1"] }]);
    // The goal account has rows of its own → pairs only, no mentions.
    expect(detectMoves([goal({ linkedAccountId: null, hasOwnTxns: true })], rows, "USD", TODAY, BANKS)).toEqual([]);
  });

  it("terms: label, institution key and name; under 3 characters ignored", () => {
    expect(mentionTerms({ label: "Ally savings", institutionKey: "ally" })).toEqual(["ally savings", "ally", "ally bank"]);
    expect(mentionTerms({ label: "Rainy day", institutionKey: "sc" })).toEqual(["rainy day", "standard chartered"]);
    expect(mentionTerms({ label: "My", institutionKey: null })).toEqual([]);
  });

  it("a row is used by only one goal", () => {
    const rows = [usd({ id: "m1", accountId: CHECKING, postedOn: "2026-11-28", amount: 75, descriptionRaw: "TRANSFER TO ALLY BANK" })];
    const g1 = goal({ linkedAccountId: null, hasOwnTxns: false });
    const g2 = goal({ goalId: "g2", linkedAccountId: null, hasOwnTxns: false });
    expect(detectMoves([g1, g2], rows, "USD", TODAY, BANKS).map((m) => m.goalId)).toEqual(["g1"]);
  });
});

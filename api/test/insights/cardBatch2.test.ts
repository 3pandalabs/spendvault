import { describe, expect, it } from "vitest";
import { balanceTransfer, payoff } from "../../src/lib/insights/balanceTransfer.js";
import { bonusAlerts, bonusProgress, bonusSpent, type CardBonusInput } from "../../src/lib/insights/cardBonus.js";
import { feesByCard, topCardForFee } from "../../src/lib/insights/cardCosts.js";
import {
  cardCycleAlerts,
  cardOverview,
  freshLinkedOwed,
  lateFeeAccounts,
  overallUtilization,
  predictClosing,
  statementsOverThreshold,
  type CardCycleInput,
} from "../../src/lib/insights/cardCycle.js";
import { computeSavings } from "../../src/lib/insights/savings.js";
import { findPurchaseApr } from "../../src/lib/ingest/statement.js";
import { FEATURE_PLANS, hasFeature } from "../../src/lib/plan.js";
import { txn } from "./helpers.js";

const USD = "USD";
const u = (p: Parameters<typeof txn>[0]) => txn({ currency: USD, ...p });

const card = (p: Partial<CardCycleInput> = {}): CardCycleInput => ({
  accountId: "card-a",
  label: "Chase card ••1111",
  currency: USD,
  statements: [
    { periodEnd: "2026-09-15", statementBalance: 1800, creditLimit: 5000 },
    { periodEnd: "2026-10-15", statementBalance: 2000, creditLimit: null },
    { periodEnd: "2026-11-15", statementBalance: 2500, creditLimit: null },
  ],
  dueDate: "2026-12-12",
  statementBalance: 2500,
  creditLimit: 5000,
  linkedBalance: null,
  linkedAsOf: null,
  userApr: null,
  statementApr: null,
  ...p,
});

// ---------------------------------------------------------------- closing date

describe("predictClosing", () => {
  it("monthly cycle: same day next month, pay-by two days before", () => {
    const p = predictClosing(["2026-09-15", "2026-10-15", "2026-11-15"], "2026-12-01");
    expect(p).toMatchObject({ lastClosingDate: "2026-11-15", nextClosingDate: "2026-12-15", daysUntilClosing: 14, cycleDays: 31, estimated: false, payByDate: "2026-12-13" });
  });
  it("clamps to the month end and rolls forward over a missing statement (estimated)", () => {
    const p = predictClosing(["2026-10-31", "2026-11-30"], "2027-01-03");
    // anchored on day 30: Dec 30 is already past → Jan 30
    expect(p.nextClosingDate).toBe("2027-01-30");
    expect(p.estimated).toBe(true);
    expect(predictClosing(["2026-01-31"], "2026-02-01").nextClosingDate).toBe("2026-02-28");
  });
  it("a single statement assumes monthly and says it's an estimate", () => {
    const p = predictClosing(["2026-11-20"], "2026-11-25");
    expect(p).toMatchObject({ nextClosingDate: "2026-12-20", cycleDays: null, estimated: true });
  });
  it("non-monthly cycles step by the median gap", () => {
    const p = predictClosing(["2026-10-01", "2026-10-15", "2026-10-29"], "2026-11-02");
    expect(p).toMatchObject({ cycleDays: 14, nextClosingDate: "2026-11-12" });
  });
  it("no statements → nulls", () => {
    expect(predictClosing([], "2026-11-02").nextClosingDate).toBeNull();
  });
});

// ---------------------------------------------------------------- utilization + interest

describe("cardOverview", () => {
  const today = "2026-12-01";
  it("uses the statement when no linked balance, estimates the running balance, interest on what's carried", () => {
    const txns = [
      u({ accountId: "card-a", postedOn: "2026-11-20", amount: 300, merchant: "Shop" }),
      u({ accountId: "card-a", postedOn: "2026-11-25", amount: 500, direction: "credit", category: "card_payment", descriptionRaw: "PAYMENT THANK YOU" }),
      u({ accountId: "card-b", postedOn: "2026-11-21", amount: 999 }),
    ];
    const o = cardOverview(card({ userApr: 24 }), txns, today, 30, new Set());
    expect(o.utilization).toMatchObject({ balance: 2500, limit: 5000, ratio: 0.5, source: "statement", overThreshold: true, statementsOver: 3, limitIncreaseHint: true });
    expect(o.closing).toMatchObject({ currentBalance: 2300, currentBalanceSource: "estimate", nextClosingDate: "2026-12-15" });
    // carried = 2500 − 500 paid = 2000 → 2000 × 24% / 12 = 40; full statement 2500 → 50
    expect(o.interest).toMatchObject({ apr: 24, aprSource: "user", carriedBalance: 2000, estMonthlyInterest: 40, fullPayAvoidsMonthly: 50 });
  });
  it("a fresh linked balance wins (provider sign flipped); a stale one doesn't", () => {
    const fresh = cardOverview(card({ linkedBalance: -1000, linkedAsOf: "2026-11-28T10:00:00Z" }), [], today, 30, new Set());
    expect(fresh.utilization).toMatchObject({ balance: 1000, ratio: 0.2, source: "linked", overThreshold: false });
    expect(fresh.closing.currentBalanceSource).toBe("linked");
    const stale = cardOverview(card({ linkedBalance: -1000, linkedAsOf: "2026-11-10T10:00:00Z" }), [], today, 30, new Set());
    expect(stale.utilization.source).toBe("statement");
    expect(freshLinkedOwed(-50, "2026-11-24T00:00:00Z", today)).toBe(50);
    expect(freshLinkedOwed(-50, "2026-11-23T00:00:00Z", today)).toBeNull();
  });
  it("statement APR is the fallback; no limit-increase line after a late fee", () => {
    const o = cardOverview(card({ statementApr: 29.99 }), [], today, 30, new Set(["card-a"]));
    expect(o.interest.aprSource).toBe("statement");
    expect(o.utilization.limitIncreaseHint).toBe(false);
  });
  it("threshold null = never over", () => {
    const o = cardOverview(card(), [], today, null, new Set());
    expect(o.utilization.overThreshold).toBe(false);
    expect(o.utilization.statementsOver).toBe(0);
  });
  it("statementsOver counts consecutive latest statements", () => {
    const s = [
      { periodEnd: "2026-09-15", statementBalance: 2000, creditLimit: 5000 },
      { periodEnd: "2026-10-15", statementBalance: 500, creditLimit: null },
      { periodEnd: "2026-11-15", statementBalance: 2500, creditLimit: null },
    ];
    expect(statementsOverThreshold(s, 5000, 30)).toBe(1);
  });
  it("late fee accounts from the fee scan", () => {
    const txns = [u({ accountId: "card-a", postedOn: "2026-06-01", amount: 39, category: "fees_charges", descriptionRaw: "LATE FEE" })];
    expect([...lateFeeAccounts(txns, today)]).toEqual(["card-a"]);
  });
});

describe("cardCycleAlerts", () => {
  const today = "2026-12-12"; // closing 2026-12-15 is 3 days away
  it("closing soon + utilization, informational copy", () => {
    const items = [cardOverview(card(), [], today, 30, new Set())];
    const alerts = cardCycleAlerts(items, overallUtilization(items, USD, 30), today, 30);
    const closing = alerts.find((a) => a.kind === "card_closing_soon")!;
    expect(closing.dedupeKey).toBe("card_closing_soon:card-a:2026-12-15");
    expect(closing.body).toMatch(/Dec 13|13 Dec/);
    expect(closing.body).toMatch(/check your card's terms/);
    expect(closing.body).not.toMatch(/\byou should\b/i);
    const util = alerts.find((a) => a.kind === "card_utilization_high")!;
    expect(util.dedupeKey).toBe("card_utilization_high:card-a:2026-12");
    expect(util.body).toMatch(/credit limit increase/);
    // one card only → no overall alert
    expect(alerts.filter((a) => a.dedupeKey.includes("overall"))).toHaveLength(0);
  });
  it("nothing when the threshold is off or the balance is low", () => {
    const items = [cardOverview(card(), [], today, null, new Set())];
    expect(cardCycleAlerts(items, overallUtilization(items, USD, null), today, null)).toEqual([]);
    const low = [cardOverview(card({ statementBalance: 100, statements: [{ periodEnd: "2026-11-15", statementBalance: 100, creditLimit: 5000 }] }), [], today, 30, new Set())];
    expect(cardCycleAlerts(low, overallUtilization(low, USD, 30), today, 30)).toEqual([]);
  });
  it("overall utilization across ≥ 2 cards", () => {
    const items = [
      cardOverview(card({ accountId: "a", statementBalance: 400, creditLimit: 1000, statements: [{ periodEnd: "2026-11-15", statementBalance: 400, creditLimit: 1000 }] }), [], "2026-12-01", 30, new Set()),
      cardOverview(card({ accountId: "b", statementBalance: 200, creditLimit: 1000, statements: [{ periodEnd: "2026-11-15", statementBalance: 200, creditLimit: 1000 }] }), [], "2026-12-01", 30, new Set()),
    ];
    const overall = overallUtilization(items, USD, 30);
    expect(overall).toMatchObject({ balance: 600, limit: 2000, ratio: 0.3, overThreshold: false, cards: 2 });
    const over = overallUtilization(items, USD, 25);
    expect(over.overThreshold).toBe(true);
    expect(cardCycleAlerts(items, over, "2026-12-01", 25).some((a) => a.dedupeKey === "card_utilization_high:overall:2026-12")).toBe(true);
  });
});

// ---------------------------------------------------------------- fees per card

describe("feesByCard", () => {
  const today = "2026-12-01";
  const fee = (accountId: string, desc: string, amount: number, postedOn = "2026-10-01") =>
    u({ accountId, postedOn, amount, category: "fees_charges", descriptionRaw: desc, merchant: desc });
  const txns = [
    fee("card-a", "FOREIGN TRANSACTION FEE", 12.5),
    fee("card-a", "FOREIGN TRANSACTION FEE", 7.5),
    fee("card-a", "INTEREST CHARGE ON PURCHASES", 40),
    fee("card-b", "LATE FEE", 39),
    fee("card-b", "CASH ADVANCE FEE", 10),
    fee("card-b", "LATE FEE", 39, "2025-10-01"), // older than 12 months
    fee("bank-1", "OVERDRAFT FEE", 35),
  ];
  const cards = [
    { accountId: "card-a", label: "Card A" },
    { accountId: "card-b", label: "Card B" },
    { accountId: "card-c", label: "Card C" },
  ];
  it("splits by card and type, last 365 days, cards with fees only", () => {
    const r = feesByCard(txns, cards, USD, today);
    expect(r.map((c) => c.accountId)).toEqual(["card-a", "card-b"]);
    expect(r[0].total).toBe(60);
    expect(r[0].byType.map((b) => b.type)).toEqual(["interest", "forex"]);
    expect(r[0].notes).toEqual([
      "This card charged foreign transaction fees of $20 in the last 12 months.",
      "This card charged $40 in interest in the last 12 months.",
    ]);
    expect(r[1].byType).toEqual([
      { type: "late_fee", label: "Late payment fees", amount: 39, count: 1 },
      { type: "cash_advance", label: "Cash advance fees", amount: 10, count: 1 },
    ]);
  });
  it("names the card behind most of a fee type in the Savings tip", () => {
    const labels = new Map([["card-a", "Card A"]]);
    expect(topCardForFee(txns, "forex", labels, USD, today)).toBe("Card A");
    const s = computeSavings({ txns, currency: USD, today, accountLabels: labels });
    expect(s.tips.find((t) => t.id === "fee:forex")!.body).toMatch(/Most of it was on Card A\.$/);
    expect(s.tips.find((t) => t.id === "fee:late_fee")!.body).not.toMatch(/Most of it/);
  });
});

// ---------------------------------------------------------------- balance transfer

describe("balanceTransfer", () => {
  it("0% promo with a 3% fee", () => {
    const r = balanceTransfer({ balance: 1200, currentApr: 24, transferFeePct: 3, promoApr: 0, promoMonths: 12, monthlyPayment: 100 });
    // 1236 at 0% for 12 months → 36 left, 13th month at 24%: 0.72 interest
    expect(r.transfer).toEqual({ months: 13, totalInterest: 0.72, fee: 36, balanceAtPromoEnd: 36 });
    const stay = payoff(1200, 100, () => 24);
    expect(r.stay).toEqual({ months: stay.months, totalInterest: stay.totalInterest });
    expect(r.stay.months).toBe(14);
    expect(r.interestSaved).toBe(Math.round((r.stay.totalInterest! - 0.72) * 100) / 100);
    expect(r.netSaved).toBe(Math.round((r.interestSaved! - 36) * 100) / 100);
    expect(r.note).toMatch(/estimate/i);
  });
  it("a payment below the interest never pays off", () => {
    const r = balanceTransfer({ balance: 10000, currentApr: 30, transferFeePct: 5, promoApr: 0, promoMonths: 6, monthlyPayment: 200 });
    expect(r.stay.months).toBeNull();
    expect(r.transfer.months).toBeNull();
    expect(r.interestSaved).toBeNull();
  });
  it("post-promo APR is used after the promo", () => {
    const a = balanceTransfer({ balance: 3000, currentApr: 20, transferFeePct: 0, promoApr: 0, promoMonths: 3, monthlyPayment: 300 });
    const b = balanceTransfer({ balance: 3000, currentApr: 20, transferFeePct: 0, promoApr: 0, promoMonths: 3, monthlyPayment: 300, postPromoApr: 10 });
    expect(b.transfer.totalInterest!).toBeLessThan(a.transfer.totalInterest!);
  });
});

// ---------------------------------------------------------------- sign-up bonus

describe("sign-up bonus tracker", () => {
  const b: CardBonusInput = { id: "bonus-1", accountId: "card-a", label: "Card A", currency: USD, description: "60k points", spendTarget: 4000, startDate: "2026-10-01", deadline: "2026-12-29" };
  const txns = [
    u({ accountId: "card-a", postedOn: "2026-10-05", amount: 1500 }),
    u({ accountId: "card-a", postedOn: "2026-11-05", amount: 1000 }),
    u({ accountId: "card-a", postedOn: "2026-11-06", amount: 200, direction: "credit", descriptionRaw: "REFUND SHOP" }), // refund
    u({ accountId: "card-a", postedOn: "2026-11-07", amount: 900, direction: "credit", category: "card_payment", descriptionRaw: "PAYMENT THANK YOU" }),
    u({ accountId: "card-a", postedOn: "2026-11-08", amount: 39, category: "fees_charges", descriptionRaw: "LATE FEE" }),
    u({ accountId: "card-a", postedOn: "2026-11-09", amount: 500, descriptionRaw: "CASH ADVANCE" }),
    u({ accountId: "card-a", postedOn: "2026-09-30", amount: 700 }), // before start
    u({ accountId: "card-b", postedOn: "2026-11-01", amount: 999 }),
    u({ accountId: "card-a", postedOn: "2026-11-10", amount: 300, supersededBy: "x" }),
  ];
  it("counts purchases minus refunds; payments, fees, cash advances and other cards never count", () => {
    expect(bonusSpent(b, txns, "2026-12-01")).toBe(2300);
    const v = bonusProgress(b, txns, "2026-12-22");
    expect(v).toMatchObject({ spent: 2300, remaining: 1700, percent: 57, daysLeft: 7, status: "behind" });
    expect(v.perDayNeeded).toBe(212.5);
  });
  it("reached / missed / on track", () => {
    expect(bonusProgress({ ...b, spendTarget: 2000 }, txns, "2026-12-01").status).toBe("reached");
    expect(bonusProgress(b, txns, "2027-01-02").status).toBe("missed");
    expect(bonusProgress({ ...b, deadline: "2027-06-30" }, txns, "2026-11-15").status).toBe("on_track");
  });
  it("alert a week before the deadline, once per deadline, not when reached", () => {
    const v = bonusProgress(b, txns, "2026-12-22");
    const [a] = bonusAlerts([v], "2026-12-22");
    expect(a).toMatchObject({ kind: "card_bonus_deadline", dedupeKey: "card_bonus_deadline:bonus-1:2026-12-29" });
    expect(a.title).toMatch(/^About \$1,700 more on Card A by /);
    expect(a.body).toMatch(/check your card's terms/);
    expect(bonusAlerts([bonusProgress(b, txns, "2026-12-20")], "2026-12-20")).toEqual([]);
    expect(bonusAlerts([bonusProgress({ ...b, spendTarget: 1000 }, txns, "2026-12-22")], "2026-12-22")).toEqual([]);
  });
});

// ---------------------------------------------------------------- APR parser + plan

describe("findPurchaseApr", () => {
  it("reads the purchase APR from the interest table", () => {
    const lines = ["INTEREST CHARGES", "Annual Percentage Rate (APR)", "Purchases 24.99%(v)(d) $1,234.56 $25.10", "Cash Advances 29.99%(v)(d) - 0 - - 0 -"];
    expect(findPurchaseApr(lines)).toBe(24.99);
    expect(findPurchaseApr(["Your Annual Percentage Rate", "Purchase APR: 19.24% variable"])).toBe(19.24);
  });
  it("ignores statements without the APR heading and monthly rates", () => {
    expect(findPurchaseApr(["Purchases 24.99%"])).toBeNull();
    expect(findPurchaseApr(["Annual Percentage Rate 42%", "Purchases 3.6% per month"])).toBeNull();
  });
});

describe("plan split (0026)", () => {
  it("bonus tracker + 12-month card history are Plus; billing off keeps everything", () => {
    expect(FEATURE_PLANS.card_history.plan).toBe("plus");
    expect(FEATURE_PLANS.signup_bonus.plan).toBe("plus");
    expect(hasFeature("free", "signup_bonus")).toBe(false);
    expect(hasFeature("plus", "card_history")).toBe(true);
  });
});

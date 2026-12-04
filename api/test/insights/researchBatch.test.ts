// 0017 research batch, pure parts: budget month periods, subscription price-up and
// recurring duplicate-charge alerts, suggested targets, fixed vs variable, the
// 1-cent-a-day challenge. Fabricated rows only.
import { describe, expect, it } from "vitest";
import {
  monthStartOf,
  paydayDates,
  periodBounds,
  periodFor,
  periodKeyOf,
  periodLabel,
  periodTag,
  resolveMonthStart,
  shiftDate,
  unshiftDate,
} from "../../src/lib/insights/period.js";
import { budgetAlerts, roundTarget, suggestTargets } from "../../src/lib/insights/budgets.js";
import { detectSpikes, isPriceUp, recurringDuplicates, subscriptionPriceUps } from "../../src/lib/insights/spikes.js";
import { detectRecurring } from "../../src/lib/insights/recurring.js";
import { fixedVariableSplit } from "../../src/lib/insights/fixedVariable.js";
import { challengeDays, ruleHits, type SavingRuleInput } from "../../src/lib/insights/savingRules.js";
import { computeDashboard } from "../../src/lib/insights/dashboard.js";
import { lastCompletePeriod, lastCompletePeriodTagged, digestsDue, buildPeriodDigest, summarizePeriod } from "../../src/lib/insights/periodDigest.js";
import { monthly, txn } from "./helpers.js";

const usd = (p: Parameters<typeof txn>[0]) => txn({ currency: "USD", ...p });
const usdMonthly = (merchant: string, category: string, start: string, amounts: number[], day = 5) =>
  monthly(merchant, category, start, amounts, day).map((t) => ({ ...t, currency: "USD" }));

describe("periodFor / budget month", () => {
  it("calendar is the identity", () => {
    const p = periodFor("2026-12-03", { kind: "calendar" });
    expect(p).toMatchObject({ month: "2026-12", start: "2026-12-01", end: "2026-12-31", label: "December 2026", startDay: 1, basis: "calendar", paydayOn: null });
    expect(shiftDate("2026-12-03", 1)).toBe("2026-12-03");
  });

  it("a set day keys the period by the month it starts in", () => {
    expect(periodFor("2026-12-03", { kind: "day", day: 25 })).toMatchObject({ month: "2026-11", start: "2026-11-25", end: "2026-12-24", basis: "day", startDay: 25 });
    expect(periodFor("2026-12-25", { kind: "day", day: 25 })).toMatchObject({ month: "2026-12", start: "2026-12-25", end: "2027-01-24" });
    expect(periodFor("2026-12-24", { kind: "day", day: 25 }).month).toBe("2026-11");
    expect(periodLabel("2026-11", 25)).toBe("25 Nov – 24 Dec 2026");
    expect(periodLabel("2026-12", 25)).toBe("25 Dec 2026 – 24 Jan 2027");
  });

  it("shifting maps every period exactly onto a calendar month (February, leap years)", () => {
    for (const day of [2, 15, 28]) {
      for (const m of ["2027-01", "2027-02", "2028-02", "2026-12"]) {
        const { start, end } = periodBounds(m, day);
        expect(shiftDate(start, day)).toBe(`${m}-01`);
        expect(periodKeyOf(start, day)).toBe(m);
        expect(periodKeyOf(end, day)).toBe(m);
        // the day after the end starts the next period
        const next = unshiftDate(shiftDate(end, day), day);
        expect(next).toBe(end);
      }
    }
    expect(periodBounds("2027-01", 28)).toEqual({ start: "2027-01-28", end: "2027-02-27" });
    expect(periodBounds("2027-02", 28)).toEqual({ start: "2027-02-28", end: "2027-03-27" });
    expect(periodBounds("2028-02", 28)).toEqual({ start: "2028-02-28", end: "2028-03-27" });
  });

  it("payday uses the latest qualifying income credit, clamps 29–31 to 28 and falls back to calendar", () => {
    const rows = [
      usd({ postedOn: "2026-10-24", amount: 3000, direction: "credit", category: "income", merchant: "ACME PAYROLL" }),
      usd({ postedOn: "2026-11-25", amount: 3000, direction: "credit", category: "income", merchant: "ACME PAYROLL" }),
      usd({ postedOn: "2026-11-28", amount: 50, direction: "credit", category: "income", merchant: "Venmo" }), // under the minimum
    ];
    const dates = paydayDates(rows, "USD", "2026-12-03");
    expect(dates).toEqual(["2026-10-24", "2026-11-25"]);
    expect(resolveMonthStart({ kind: "payday" }, dates)).toEqual({ startDay: 25, basis: "payday", paydayOn: "2026-11-25" });
    expect(periodFor("2026-12-03", { kind: "payday" }, dates)).toMatchObject({ month: "2026-11", start: "2026-11-25", end: "2026-12-24" });
    expect(resolveMonthStart({ kind: "payday" }, ["2026-11-30"])).toMatchObject({ startDay: 28, paydayOn: "2026-11-30" });
    expect(resolveMonthStart({ kind: "payday" }, [])).toEqual({ startDay: 1, basis: "payday_not_found", paydayOn: null });
    // too old for the 62-day look-back
    expect(paydayDates(rows, "USD", "2027-02-20")).toEqual([]);
    // an attributed refund isn't pay
    const refund = [usd({ postedOn: "2026-11-01", amount: 500, merchant: "Best Buy", category: "shopping" }), usd({ postedOn: "2026-11-20", amount: 500, merchant: "Best Buy", direction: "credit", category: "income" })];
    expect(paydayDates(refund, "USD", "2026-12-03")).toEqual([]);
  });

  it("parses stored settings and tags keys", () => {
    expect(monthStartOf(null, null)).toEqual({ kind: "calendar" });
    expect(monthStartOf("day", 15)).toEqual({ kind: "day", day: 15 });
    expect(monthStartOf("day", 31)).toEqual({ kind: "calendar" });
    expect(monthStartOf("payday", null)).toEqual({ kind: "payday" });
    expect(periodTag({ startDay: 1, basis: "payday" })).toBeNull();
    expect(periodTag({ startDay: 25, basis: "payday" })).toBe("p");
    expect(periodTag({ startDay: 15, basis: "day" })).toBe("d15");
  });

  it("dashboard on shifted rows totals the period, not the calendar month", () => {
    const rows = [usd({ postedOn: "2026-11-24", amount: 10 }), usd({ postedOn: "2026-11-25", amount: 20 }), usd({ postedOn: "2026-12-24", amount: 40 }), usd({ postedOn: "2026-12-25", amount: 80 })];
    const shifted = rows.map((t) => ({ ...t, postedOn: shiftDate(t.postedOn, 25) }));
    const d = computeDashboard({ txns: shifted, currency: "USD", month: "2026-11", today: shiftDate("2026-12-03", 25) });
    expect(d.totals.spend).toBe(60);
    expect(d.daily).toHaveLength(30);
    expect(unshiftDate(d.daily[0].date, 25)).toBe("2026-11-25");
    expect(unshiftDate(d.daily.at(-1)!.date, 25)).toBe("2026-12-24");
  });

  it("over-budget alerts follow the period and tag their key", () => {
    const rows = [usd({ postedOn: "2026-11-26", amount: 300, category: "dining" })];
    const cal = budgetAlerts({ txns: rows, currency: "USD", today: "2026-12-03", budgets: [{ category: "dining", amount: 200 }] });
    expect(cal.map((a) => a.dedupeKey)).toEqual(["over_budget:dining:2026-11"]);
    const pay = budgetAlerts({ txns: rows, currency: "USD", today: "2026-12-03", budgets: [{ category: "dining", amount: 200 }], startDay: 25, periodTag: "p" });
    expect(pay.map((a) => [a.dedupeKey, a.periodStart])).toEqual([["over_budget:dining:2026-11:p", "2026-11-25"]]);
    expect(pay[0].body).toContain("25 Nov – 24 Dec 2026");
  });

  it("monthly digest period follows the start day, weekly doesn't", () => {
    expect(lastCompletePeriod("monthly", "2026-12-03")).toMatchObject({ key: "2026-11", from: "2026-11-01", to: "2026-11-30" });
    expect(lastCompletePeriodTagged("monthly", "2026-12-26", 25, "p")).toMatchObject({ key: "2026-11@p", from: "2026-11-25", to: "2026-12-24", prevFrom: "2026-10-25", prevTo: "2026-11-24" });
    expect(lastCompletePeriod("monthly", "2026-12-03", 25)).toMatchObject({ key: "2026-10@d25", from: "2026-10-25", to: "2026-11-24" });
    const u = { digestWeekly: false, digestMonthly: true, lastWeeklyDigest: null, lastMonthlyDigest: "2026-11", createdOn: "2026-01-01" };
    expect(digestsDue(u, "2026-12-03", 9)).toEqual([]);
    expect(digestsDue(u, "2026-12-03", 9, { startDay: 25, basis: "day" }).map((p) => p.key)).toEqual(["2026-10@d25"]);
  });
});

describe("subscription_price_up", () => {
  it("max(1 unit, 5%) threshold", () => {
    expect(isPriceUp(10.99, 9.99)).toBe(true); // +1.00 = max(1, 0.4995)
    expect(isPriceUp(10.5, 9.99)).toBe(false);
    expect(isPriceUp(105, 100)).toBe(true); // +5 = 5%
    expect(isPriceUp(104.99, 100)).toBe(false);
  });

  it("fires for a small rise price_hike misses, once per new price; not for a big rise", () => {
    const small = usdMonthly("Netflix", "subscriptions", "2026-07", [15.49, 15.49, 15.49, 15.49, 16.99]);
    const rec = detectRecurring(small, "USD", "2026-11-20");
    const alerts = subscriptionPriceUps({ recurring: rec, currency: "USD", today: "2026-11-20" });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "subscription_price_up", dedupeKey: "subscription_price_up:netflix:2026-11-05", amount: 16.99, baseline: 15.49 });
    expect(alerts[0].body).not.toMatch(/invest/i);
    // a rise big enough for price_hike stays price_hike only
    const big = usdMonthly("Hulu", "subscriptions", "2026-07", [10, 10, 10, 10, 13]);
    const all = detectSpikes({ txns: big, currency: "USD", today: "2026-11-20" });
    expect(all.filter((a) => a.kind === "price_hike")).toHaveLength(1);
    expect(all.filter((a) => a.kind === "subscription_price_up")).toHaveLength(0);
    // too old
    expect(subscriptionPriceUps({ recurring: rec, currency: "USD", today: "2027-02-01" })).toHaveLength(0);
  });

  it("ignores non-subscription recurring charges (rent, utilities)", () => {
    const rent = usdMonthly("Landlord LLC", "rent", "2026-07", [2000, 2000, 2000, 2000, 2100]);
    expect(subscriptionPriceUps({ recurring: detectRecurring(rent, "USD", "2026-11-20"), currency: "USD", today: "2026-11-20" })).toHaveLength(0);
  });
});

describe("duplicate_charge", () => {
  const base = () => usdMonthly("Spotify", "subscriptions", "2026-07", [11.99, 11.99, 11.99, 11.99, 11.99]);

  it("flags the same amount twice on the same or next day at a recurring merchant", () => {
    const rows = [...base(), usd({ postedOn: "2026-11-06", amount: 11.99, merchant: "Spotify", category: "subscriptions" })];
    const pairs = recurringDuplicates(rows, "USD", "2026-11-20");
    expect(pairs).toHaveLength(1);
    expect([pairs[0].a.postedOn, pairs[0].b.postedOn]).toEqual(["2026-11-05", "2026-11-06"]);
    const alerts = detectSpikes({ txns: rows, currency: "USD", today: "2026-11-20" });
    const dc = alerts.filter((a) => a.kind === "duplicate_charge");
    expect(dc).toHaveLength(1);
    expect(dc[0].dedupeKey).toBe(`duplicate_charge:${pairs[0].a.id}:${pairs[0].b.id}`);
    expect(alerts.filter((a) => a.kind === "duplicate")).toHaveLength(0);
  });

  it("skips 2+ days apart, a different amount, card-present shops, manual rows, alert-vs-statement and old pairs", () => {
    const at = (postedOn: string, p: Partial<Parameters<typeof txn>[0]> = {}) => usd({ postedOn, amount: 11.99, merchant: "Spotify", category: "subscriptions", ...p });
    expect(recurringDuplicates([...base(), at("2026-11-07")], "USD", "2026-11-20")).toHaveLength(0);
    expect(recurringDuplicates([...base(), at("2026-11-05", { amount: 12.99 })], "USD", "2026-11-20")).toHaveLength(0);
    expect(recurringDuplicates([...base(), at("2026-11-05", { sourceKind: "manual" })], "USD", "2026-11-20")).toHaveLength(0);
    expect(recurringDuplicates([...base(), at("2026-11-05", { sourceKind: "alert" })], "USD", "2026-11-20")).toHaveLength(0);
    expect(recurringDuplicates([...base(), at("2026-11-05", { accountId: "acct-2" })], "USD", "2026-11-20")).toHaveLength(0);
    expect(recurringDuplicates([...base(), at("2026-11-05")], "USD", "2027-01-20")).toHaveLength(0);
    const coffee = [usd({ postedOn: "2026-11-05", amount: 4.5, merchant: "Blue Bottle", category: "dining" }), usd({ postedOn: "2026-11-05", amount: 4.5, merchant: "Blue Bottle", category: "dining" })];
    expect(recurringDuplicates(coffee, "USD", "2026-11-20")).toHaveLength(0);
  });
});

describe("suggested targets", () => {
  it("rounds to the step, at least one step", () => {
    expect(roundTarget(234, "USD")).toBe(230);
    expect(roundTarget(235, "USD")).toBe(240);
    expect(roundTarget(3, "USD")).toBe(10);
    expect(roundTarget(12_249, "INR")).toBe(12_000);
    expect(roundTarget(12_250, "INR")).toBe(12_500);
    expect(roundTarget(100, "INR")).toBe(500);
  });

  it("median of the last 3 full months, only with spend in ≥ 2 of them, essentials included, fees out", () => {
    const rows = [
      usd({ postedOn: "2026-09-10", amount: 400, category: "groceries" }),
      usd({ postedOn: "2026-10-10", amount: 520, category: "groceries" }),
      usd({ postedOn: "2026-11-10", amount: 470, category: "groceries" }),
      usd({ postedOn: "2026-10-10", amount: 90, category: "dining" }),
      usd({ postedOn: "2026-11-10", amount: 60, category: "dining" }), // 2 of 3 → median(0, 90, 60) = 60
      usd({ postedOn: "2026-11-10", amount: 300, category: "shopping" }), // 1 of 3 → skipped
      usd({ postedOn: "2026-10-10", amount: 35, category: "fees_charges" }),
      usd({ postedOn: "2026-11-10", amount: 35, category: "fees_charges" }),
      usd({ postedOn: "2026-12-02", amount: 9999, category: "groceries" }), // current month: not counted
      usd({ postedOn: "2026-06-10", amount: 9999, category: "groceries" }), // too old
      usd({ postedOn: "2026-11-01", amount: 5000, direction: "credit", category: "income", merchant: "Payroll" }),
    ];
    const r = suggestTargets({ txns: rows, currency: "USD", today: "2026-12-03" });
    expect(r.months).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(r.items).toEqual([
      { category: "groceries", label: "Groceries", suggested: 470, basis: "median_3m" },
      { category: "dining", label: expect.any(String), suggested: 60, basis: "median_3m" },
    ]);
  });
});

describe("fixed vs variable", () => {
  it("recurring merchants + card fees are fixed, the rest variable by category", () => {
    const rows = [
      ...usdMonthly("Netflix", "subscriptions", "2026-07", [15.49, 15.49, 15.49, 15.49, 15.49]),
      ...usdMonthly("Landlord LLC", "rent", "2026-07", [2000, 2000, 2000, 2000, 2000], 1),
      ...usdMonthly("Costco", "groceries", "2026-07", [200, 200, 200, 200, 200], 20), // repeats, but groceries stay variable
      usd({ postedOn: "2026-11-12", amount: 39, category: "fees_charges", merchant: "Late fee" }),
      usd({ postedOn: "2026-11-15", amount: 120, category: "groceries", merchant: "Whole Foods" }),
      usd({ postedOn: "2026-11-16", amount: 45, category: "dining", merchant: "Chipotle" }),
      usd({ postedOn: "2026-11-17", amount: 15, category: "dining", merchant: "Chipotle", direction: "credit" }), // not income → ignored
      usd({ postedOn: "2026-11-18", amount: 500, category: "card_payment", merchant: "Card payment" }), // NON_SPEND
      usd({ postedOn: "2026-10-20", amount: 999, category: "shopping", merchant: "Target" }), // other month
    ];
    const r = fixedVariableSplit({ txns: rows, currency: "USD", from: "2026-11-01", to: "2026-11-30", today: "2026-12-03" });
    expect(r.fixed.items).toEqual([
      { merchant: "Landlord LLC", amount: 2000, category: "rent" },
      { merchant: "Late fee", amount: 39, category: "fees_charges" },
      { merchant: "Netflix", amount: 15.49, category: "subscriptions" },
    ]);
    expect(r.fixed.total).toBe(2054.49);
    expect(r.variable.byCategory.map((c) => [c.category, c.amount])).toEqual([
      ["groceries", 320],
      ["dining", 45],
    ]);
    expect(r.variable.total).toBe(365);
  });

  it("digest line shows both totals", () => {
    const rows = [usd({ postedOn: "2026-11-15", amount: 120, category: "groceries" })];
    const p = lastCompletePeriod("monthly", "2026-12-03");
    const mail = buildPeriodDigest("a@example.com", "A", summarizePeriod(rows, "USD", p), { newSubscriptions: [], upcomingDues: [], alertCount: 0, fixedVariable: { fixed: 2054.49, variable: 165 } }, { app: "https://x/a", settings: "https://x/s" });
    expect(mail.text).toContain("Fixed $2,054 · Variable $165");
    const none = buildPeriodDigest("a@example.com", "A", summarizePeriod(rows, "USD", p), { newSubscriptions: [], upcomingDues: [], alertCount: 0 }, { app: "https://x/a", settings: "https://x/s" });
    expect(none.text).not.toContain("Fixed");
  });
});

describe("challenge_365", () => {
  const rule = (p: Partial<SavingRuleInput> = {}): SavingRuleInput =>
    ({ id: "r1", goalId: "g1", kind: "challenge_365", match: null, category: null, minAmount: null, amount: 0.01, startsOn: "2026-01-01", active: true, reverse: false, ...p }) as SavingRuleInput;

  it("day n earns n × step; reverse earns (366 − n) × step; stops after day 365", () => {
    const d = challengeDays("2026-01-01", 0.01, false, "2026-01-03");
    expect(d).toEqual([
      ["2026-01-01", 0.01],
      ["2026-01-02", 0.02],
      ["2026-01-03", 0.03],
    ]);
    expect(challengeDays("2026-01-01", 0.01, true, "2026-01-02")).toEqual([
      ["2026-01-01", 3.65],
      ["2026-01-02", 3.64],
    ]);
    const all = challengeDays("2026-01-01", 0.01, false, "2030-01-01");
    expect(all).toHaveLength(365);
    expect(all.at(-1)).toEqual(["2026-12-31", 3.65]);
    expect(Math.round(all.reduce((s, [, a]) => s + a, 0) * 100) / 100).toBe(667.95);
  });

  it("hits come from ruleHits with hitId <ruleId>:<date>, up to today", () => {
    const hits = ruleHits([rule({ amount: 1 })], [], "INR", "2026-01-02");
    expect(hits.map((h) => [h.hitId, h.amount, h.transactionId])).toEqual([
      ["r1:2026-01-02", 2, null],
      ["r1:2026-01-01", 1, null],
    ]);
  });
});

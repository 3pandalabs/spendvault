// Idle-cash tip (GET /savings) and the annual-fee heads-up alert. Pure.
import { describe, expect, it } from "vitest";
import { computeSavings, IDLE_CASH_APY } from "../../src/lib/insights/savings.js";
import { annualFeeDueAlerts } from "../../src/lib/insights/spikes.js";
import { monthly, txn } from "./helpers.js";

const today = "2026-11-10";
const usd = (rows: ReturnType<typeof monthly>) => rows.map((r) => ({ ...r, currency: "USD" }));
// $3,000 of spend in each of Aug, Sep, Oct.
const spend = usd(monthly("Grocer", "groceries", "2026-08", [3000, 3000, 3000], 12));
const idle = (s: ReturnType<typeof computeSavings>) => s.tips.find((t) => t.kind === "idle_cash");

describe("idle cash tip", () => {
  it("flags checking money above two months of spending", () => {
    const s = computeSavings({ txns: spend, currency: "USD", today, checking: [{ balance: 10_250, asOf: "2026-11-08T10:00:00.000Z" }, { balance: 2_000, asOf: "2026-11-01T10:00:00.000Z" }] });
    const tip = idle(s)!;
    // 12,250 − 6,000 buffer = 6,250 → rounded down to 6,200.
    expect(tip.title).toBe("About $6,200 is sitting in checking");
    expect(tip.monthlySaving).toBeCloseTo((6200 * IDLE_CASH_APY) / 12, 2);
    expect(tip.body).toContain("accounts hold");
    expect(tip.body).toContain("is an example, not a quote");
    expect(s.estimatedMonthlySavings).toBeGreaterThanOrEqual(tip.monthlySaving);
  });

  it("keeps at least $2,000 even when spending is low", () => {
    const low = usd(monthly("Grocer", "groceries", "2026-08", [200, 200, 200], 12));
    const tip = idle(computeSavings({ txns: low, currency: "USD", today, checking: [{ balance: 5_000, asOf: "2026-11-09T00:00:00.000Z" }] }))!;
    expect(tip.title).toBe("About $3,000 is sitting in checking");
  });

  it("says nothing when the spare amount is small, the balance is stale, there is no spend history, or the currency is not USD", () => {
    const fresh = "2026-11-09T00:00:00.000Z";
    expect(idle(computeSavings({ txns: spend, currency: "USD", today, checking: [{ balance: 6_900, asOf: fresh }] }))).toBeUndefined();
    expect(idle(computeSavings({ txns: spend, currency: "USD", today, checking: [{ balance: 50_000, asOf: "2026-10-20T00:00:00.000Z" }] }))).toBeUndefined();
    expect(idle(computeSavings({ txns: [], currency: "USD", today, checking: [{ balance: 50_000, asOf: fresh }] }))).toBeUndefined();
    expect(idle(computeSavings({ txns: spend, currency: "USD", today }))).toBeUndefined();
    const inr = monthly("Grocer", "groceries", "2026-08", [3000, 3000, 3000], 12);
    expect(idle(computeSavings({ txns: inr, currency: "INR", today, checking: [{ balance: 500_000, asOf: fresh }] }))).toBeUndefined();
  });
});

describe("annual fee heads-up", () => {
  const fee = (postedOn: string, accountId = "card-1", amount = 95) =>
    txn({ postedOn, amount, accountId, currency: "USD", category: "fees_charges", merchant: "Bank fee/charge", descriptionRaw: "ANNUAL MEMBERSHIP FEE" });

  it("alerts 7 to 45 days before the one-year mark, once per account per month", () => {
    const out = annualFeeDueAlerts({ txns: [fee("2025-12-05")], currency: "USD", today });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "annual_fee_due", dedupeKey: "annual_fee_due:card-1:2026-12", amount: 95, periodStart: "2026-12-05" });
    expect(out[0].title).toBe("A $95 annual fee is likely due around 5 Dec");
  });

  it("stays quiet when it is too early, too late, already renewed, or too small", () => {
    expect(annualFeeDueAlerts({ txns: [fee("2026-02-01")], currency: "USD", today })).toEqual([]);
    expect(annualFeeDueAlerts({ txns: [fee("2025-11-12")], currency: "USD", today })).toEqual([]);
    expect(annualFeeDueAlerts({ txns: [fee("2025-12-05"), fee("2026-11-02")], currency: "USD", today })).toEqual([]);
    expect(annualFeeDueAlerts({ txns: [fee("2025-12-05", "card-1", 5)], currency: "USD", today })).toEqual([]);
    // A newer fee on a DIFFERENT card doesn't hide this one.
    expect(annualFeeDueAlerts({ txns: [fee("2025-12-05"), fee("2026-11-02", "card-2")], currency: "USD", today })).toHaveLength(1);
  });
});

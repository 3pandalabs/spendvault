// Friend challenges (0015), pure rules: percent math, dates/targets, no-spend
// days in a window (the streak's definition), and the invite email copy.
import { describe, expect, it } from "vitest";
import { challengeInviteMail, challengeProgress, challengeStatus, checkDates, validTarget } from "../../src/lib/challenges/rules.js";
import { noSpendDaysIn } from "../../src/lib/insights/savingRules.js";
import { txn } from "./helpers.js";

const u = (p: Parameters<typeof txn>[0]) => txn({ currency: "USD", ...p });

describe("challenge rules", () => {
  it("percent is an integer 0..100, done at the target", () => {
    expect(challengeProgress(0, 5)).toEqual({ percent: 0, done: false });
    expect(challengeProgress(1, 3)).toEqual({ percent: 33, done: false });
    expect(challengeProgress(2.9, 3)).toEqual({ percent: 96, done: false });
    expect(challengeProgress(3, 3)).toEqual({ percent: 100, done: true });
    expect(challengeProgress(9, 3)).toEqual({ percent: 100, done: true });
    expect(challengeProgress(Number.NaN, 3)).toEqual({ percent: 0, done: false });
  });
  it("dates: start today..+30, at most 90 days long", () => {
    expect(checkDates("2026-12-03", "2027-03-03", "2026-12-03")).toBeNull();
    expect(checkDates("2026-12-03", "2027-03-04", "2026-12-03")).toBe("invalid_dates");
    expect(checkDates("2026-12-02", "2026-12-10", "2026-12-03")).toBe("invalid_dates");
    expect(checkDates("2027-01-03", "2027-01-10", "2026-12-03")).toBe("invalid_dates");
    expect(checkDates("2026-12-10", "2026-12-09", "2026-12-03")).toBe("invalid_dates");
  });
  it("targets per kind", () => {
    expect(validTarget("no_spend_days", 7, "2026-12-01", "2026-12-07")).toBe(true);
    expect(validTarget("no_spend_days", 8, "2026-12-01", "2026-12-07")).toBe(false);
    expect(validTarget("rule_hits", 1000, "2026-12-01", "2026-12-07")).toBe(true);
    expect(validTarget("goal_percent", 101, "2026-12-01", "2026-12-07")).toBe(false);
    expect(validTarget("goal_percent", 0, "2026-12-01", "2026-12-07")).toBe(false);
  });
  it("status", () => {
    expect(challengeStatus("2026-12-05", "2026-12-10", "2026-12-03")).toBe("upcoming");
    expect(challengeStatus("2026-12-01", "2026-12-10", "2026-12-03")).toBe("active");
    expect(challengeStatus("2026-11-01", "2026-11-10", "2026-12-03")).toBe("ended");
  });
  it("no-spend days stop at min(yesterday, newest transaction); frozen weeks count", () => {
    const rows = [u({ postedOn: "2026-11-25", amount: 6, category: "dining" }), u({ postedOn: "2026-11-28", amount: 80, category: "groceries" })];
    // Window Nov 22 .. Dec 10, data through Nov 28: Nov 22..28 = 7 days, one with a coffee.
    expect(noSpendDaysIn(rows, "USD", "2026-12-03", "2026-11-22", "2026-12-10")).toBe(6);
    expect(noSpendDaysIn(rows, "USD", "2026-12-03", "2026-11-22", "2026-12-10", ["2026-11-23"])).toBe(7);
    expect(noSpendDaysIn([], "USD", "2026-12-03", "2026-11-22", "2026-12-10")).toBe(0);
    expect(noSpendDaysIn(rows, "USD", "2026-12-03", "2026-11-29", "2026-12-10")).toBe(0);
  });
  it("invite email: kind, dates, link; no amounts, no challenge name", () => {
    const m = challengeInviteMail("a@example.com", "Ana\nEvil", { kind: "no_spend_days", startsOn: "2026-12-03", endsOn: "2026-12-31" }, "tok en");
    expect(m.text).toContain("Ana Evil invited you to a PennyVault challenge (no-spend days, 2026-12-03 to 2026-12-31)");
    expect(m.text).toContain("https://pennyvault.3pandalabs.com/challenges/join?t=tok%20en");
    expect(m.text + m.html).not.toMatch(/[$₹]/);
    expect((m.text + m.html).toLowerCase()).not.toContain("invest");
  });
});

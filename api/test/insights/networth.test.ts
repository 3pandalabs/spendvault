// 0009: net worth from linked balances. The merge rule (newer of statement vs linked,
// ties → linked), the provider sign (card debt negative → liability), investment
// accounts as assets, and the includeInNetWorth / currency filters. Pure.
import { describe, expect, it } from "vitest";
import { computeNetWorth, linkedToNetWorthSign, pickBalance, sideOf, type NetWorthAccountInput } from "../../src/lib/insights/networth.js";

const acct = (o: Partial<NetWorthAccountInput> & { accountId: string; kind: string }): NetWorthAccountInput => ({
  label: o.accountId,
  currency: "USD",
  includeInNetWorth: true,
  balance: null,
  asOf: null,
  linkedBalance: null,
  linkedAsOf: null,
  ...o,
});

describe("linked balance sign", () => {
  it("cash/investment keep Stripe's sign; card debt (negative) becomes a positive liability", () => {
    expect(linkedToNetWorthSign("asset", 1250)).toBe(1250);
    expect(linkedToNetWorthSign("asset", -40)).toBe(-40); // overdraft reduces assets
    expect(linkedToNetWorthSign("liability", -86.46)).toBe(86.46);
    expect(linkedToNetWorthSign("liability", 25)).toBe(-25); // card in credit reduces liabilities
    expect(Object.is(linkedToNetWorthSign("liability", 0), -0)).toBe(false);
  });

  it("sides: bank + investment = asset, credit_card = liability, cash/unknown not counted", () => {
    expect(sideOf("bank")).toBe("asset");
    expect(sideOf("investment")).toBe("asset");
    expect(sideOf("credit_card")).toBe("liability");
    expect(sideOf("cash")).toBeNull();
    expect(sideOf("unknown")).toBeNull();
  });
});

describe("merge rule: the newer balance wins", () => {
  it("linked newer than the statement → linked", () => {
    expect(pickBalance("asset", { balance: 900, asOf: "2026-10-31" }, { balance: 1250, asOf: "2026-11-29T15:00:00.000Z" })).toEqual({
      balance: 1250,
      asOf: "2026-11-29",
      source: "linked",
      balanceAt: "2026-11-29T15:00:00.000Z",
    });
  });

  it("statement newer than the linked balance → statement", () => {
    expect(pickBalance("liability", { balance: 300, asOf: "2026-11-30" }, { balance: -100, asOf: "2026-11-20T00:00:00.000Z" })).toMatchObject({ balance: 300, source: "statement", asOf: "2026-11-30" });
  });

  it("same day → linked; only one side → that side; neither → null", () => {
    expect(pickBalance("asset", { balance: 1, asOf: "2026-11-29" }, { balance: 2, asOf: "2026-11-29T01:00:00.000Z" })).toMatchObject({ balance: 2, source: "linked" });
    expect(pickBalance("asset", { balance: 1, asOf: "2026-11-29" }, { balance: null, asOf: null })).toMatchObject({ balance: 1, source: "statement" });
    expect(pickBalance("liability", { balance: null, asOf: null }, { balance: -50, asOf: "2026-11-01T00:00:00.000Z" })).toMatchObject({ balance: 50, source: "linked" });
    expect(pickBalance("asset", { balance: null, asOf: null }, { balance: 5, asOf: null })).toMatchObject({ balance: null, source: null });
    // No side (cash/unknown kind) → the linked balance is never used.
    expect(pickBalance(null, { balance: null, asOf: null }, { balance: 5, asOf: "2026-11-01T00:00:00.000Z" })).toMatchObject({ balance: null });
  });
});

describe("computeNetWorth with linked accounts", () => {
  it("linked-only accounts (the prod case: no statements) produce a net worth", () => {
    const n = computeNetWorth({
      currency: "USD",
      items: [],
      accounts: [
        acct({ accountId: "chk", kind: "bank", linkedBalance: 5000, linkedAsOf: "2026-11-29T00:00:00.000Z" }),
        acct({ accountId: "card", kind: "credit_card", linkedBalance: -1200.5, linkedAsOf: "2026-11-28T00:00:00.000Z" }),
        acct({ accountId: "brk", kind: "investment", linkedBalance: 20000, linkedAsOf: "2026-11-27T00:00:00.000Z" }),
      ],
    });
    expect(n).toMatchObject({ hasData: true, assets: 25000, liabilities: 1200.5, netWorth: 23799.5, asOf: "2026-11-27" });
    expect(n.accounts.map((a) => [a.accountId, a.side, a.source, a.counted])).toEqual([
      ["chk", "asset", "linked", true],
      ["card", "liability", "linked", true],
      ["brk", "asset", "linked", true],
    ]);
    expect(n.accounts[0]).not.toHaveProperty("linkedBalance");
  });

  it("includeInNetWorth off and other currencies stay out; statement + linked mix per account", () => {
    const n = computeNetWorth({
      currency: "USD",
      items: [{ id: "i1", kind: "asset", type: "property", name: "Home", amount: 100000, updatedAt: "2026-11-01T00:00:00.000Z" }],
      accounts: [
        acct({ accountId: "old-linked", kind: "bank", balance: 700, asOf: "2026-11-30", linkedBalance: 900, linkedAsOf: "2026-11-01T00:00:00.000Z" }),
        acct({ accountId: "off", kind: "investment", includeInNetWorth: false, linkedBalance: 9999, linkedAsOf: "2026-11-29T00:00:00.000Z" }),
        acct({ accountId: "inr", kind: "bank", currency: "INR", linkedBalance: 50000, linkedAsOf: "2026-11-29T00:00:00.000Z" }),
        acct({ accountId: "card", kind: "credit_card", balance: 400, asOf: "2026-10-31", linkedBalance: -250, linkedAsOf: "2026-11-15T00:00:00.000Z" }),
      ],
    });
    expect(n).toMatchObject({ assets: 100700, liabilities: 250, netWorth: 100450 });
    const by = Object.fromEntries(n.accounts.map((a) => [a.accountId, a]));
    expect(by["old-linked"]).toMatchObject({ source: "statement", balance: 700, counted: true });
    expect(by.off).toMatchObject({ counted: false, balance: 9999 });
    expect(by.inr).toMatchObject({ counted: false });
    expect(by.card).toMatchObject({ source: "linked", balance: 250 });
  });

  it("statement-only accounts behave exactly as before 0009", () => {
    const n = computeNetWorth({
      currency: "USD",
      items: [],
      accounts: [acct({ accountId: "b", kind: "bank", balance: 1000, asOf: "2026-11-01" }), acct({ accountId: "c", kind: "credit_card", balance: 300, asOf: "2026-11-05" })],
    });
    expect(n).toMatchObject({ assets: 1000, liabilities: 300, netWorth: 700, asOf: "2026-11-01" });
    expect(n.accounts.every((a) => a.source === "statement" && a.balanceAt === null)).toBe(true);
  });
});

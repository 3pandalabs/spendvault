import { describe, expect, it } from "vitest";
import { findDuplicate, isOlder, looksLikeSamePurchase, sharedLines, type DupReceipt } from "../../src/lib/receipts/duplicates.js";

let n = 0;
function rc(over: Partial<DupReceipt> = {}): DupReceipt {
  n += 1;
  return {
    id: `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`,
    currency: "USD",
    purchasedOn: "2026-12-03",
    total: 21.3,
    tax: 1.33,
    lineTotals: [12.99, 6.98],
    createdAt: new Date(Date.UTC(2026, 11, 4, 12, n)),
    ...over,
  };
}

describe("receipt content duplicates", () => {
  it("flags three photos of the same receipt even when the merchant was read differently", () => {
    // The 2026-12-04 production case: same date/total/tax/2 items; merchant varies (not an input at all).
    const a = rc();
    const b = rc();
    const c = rc({ lineTotals: [12.99, 6.89] }); // one line misread
    expect(findDuplicate(a, [b, c])).toBeNull(); // the first upload is the original
    expect(findDuplicate(b, [a])?.id).toBe(a.id);
    expect(findDuplicate(c, [a])?.id).toBe(a.id);
  });

  it("needs the same date, total, currency, and tax when both have one", () => {
    const a = rc();
    expect(looksLikeSamePurchase(rc({ purchasedOn: "2026-12-04" }), a)).toBe(false);
    expect(looksLikeSamePurchase(rc({ total: 21.31 }), a)).toBe(false);
    expect(looksLikeSamePurchase(rc({ currency: "INR" }), a)).toBe(false);
    expect(looksLikeSamePurchase(rc({ tax: 1.34 }), a)).toBe(false);
    expect(looksLikeSamePurchase(rc({ tax: null }), a)).toBe(true);
    expect(looksLikeSamePurchase(rc({ total: 21.300000001 }), a)).toBe(true);
  });

  it("never flags without a date or total", () => {
    const a = rc();
    expect(looksLikeSamePurchase(rc({ purchasedOn: null }), rc({ purchasedOn: null }))).toBe(false);
    expect(looksLikeSamePurchase(rc({ total: null }), a)).toBe(false);
    expect(looksLikeSamePurchase(a, a)).toBe(false);
  });

  it("uses items only to rule out clearly different purchases", () => {
    const a = rc({ lineTotals: [12.99, 6.98] });
    // Different count AND nothing in common: a coincidence of totals.
    expect(looksLikeSamePurchase(rc({ lineTotals: [5, 5, 9.97] }), a)).toBe(false);
    // Different count but a shared line: still the same receipt (an item missed).
    expect(looksLikeSamePurchase(rc({ lineTotals: [12.99] }), a)).toBe(true);
    // Same count, every line misread: still flagged (the user can keep both).
    expect(looksLikeSamePurchase(rc({ lineTotals: [13.0, 6.97] }), a)).toBe(true);
    // No items on one side: totals decide.
    expect(looksLikeSamePurchase(rc({ lineTotals: [] }), a)).toBe(true);
  });

  it("picks the best older candidate: most shared lines, then same count, then oldest", () => {
    const oldest = rc({ lineTotals: [1, 2] });
    const better = rc({ lineTotals: [12.99, 6.98] });
    const r = rc({ lineTotals: [12.99, 6.98] });
    expect(findDuplicate(r, [oldest, better])?.id).toBe(better.id);
    const twin1 = rc();
    const twin2 = rc();
    expect(findDuplicate(rc(), [twin2, twin1])?.id).toBe(twin1.id);
  });

  it("only looks at older receipts (ties broken by id)", () => {
    const t = new Date(Date.UTC(2026, 11, 4));
    const a = rc({ id: "a", createdAt: t });
    const b = rc({ id: "b", createdAt: t });
    expect(isOlder(a, b)).toBe(true);
    expect(isOlder(b, a)).toBe(false);
    expect(findDuplicate(a, [b])).toBeNull();
    expect(findDuplicate(b, [a])?.id).toBe("a");
  });

  it("counts shared lines as a multiset to the cent", () => {
    expect(sharedLines([1, 1, 2], [1, 2, 2])).toBe(2);
    expect(sharedLines([0.1 + 0.2], [0.3])).toBe(1);
    expect(sharedLines([], [1])).toBe(0);
  });
});

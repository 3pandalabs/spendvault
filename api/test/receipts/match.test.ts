import { describe, expect, it } from "vitest";
import {
  amountTolerance,
  linkStillFits,
  looseScore,
  matchWindow,
  merchantSimilarity,
  pickMatch,
  rankCandidates,
  type MatchCandidate,
  type MatchReceipt,
} from "../../src/lib/receipts/match.js";

let n = 0;
const c = (p: Partial<MatchCandidate> & { postedOn: string; amount: number }): MatchCandidate => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  merchant: "Some Shop",
  descriptionRaw: "SOME SHOP",
  currency: "INR",
  direction: "debit",
  ...p,
});

const receipt: MatchReceipt = { total: 4200, purchasedOn: "2026-11-12", receivedOn: "2026-11-12", merchant: "Avenue Supermarts Ltd", currency: "INR" };

describe("merchantSimilarity", () => {
  it("matches the same shop written differently", () => {
    expect(merchantSimilarity("DMart", "D-MART")).toBe(1);
    expect(merchantSimilarity("Avenue Supermarts Ltd", "AVENUE SUPERMARTS LTD THANE")).toBeGreaterThanOrEqual(0.9);
    expect(merchantSimilarity("Swiggy", "SWIGGY BANGALORE")).toBeGreaterThanOrEqual(0.9);
    expect(merchantSimilarity("Starbucks Coffee", "STARBUCKS")).toBeGreaterThanOrEqual(0.85);
  });
  it("scores unrelated shops low", () => {
    expect(merchantSimilarity("DMart", "Uber")).toBeLessThan(0.3);
    expect(merchantSimilarity("Pvt Ltd", "Uber")).toBe(0);
  });
});

describe("matching", () => {
  it("tolerance and window", () => {
    expect(amountTolerance(4200)).toBe(42);
    expect(amountTolerance(50)).toBe(1);
    expect(matchWindow(receipt)).toEqual({ from: "2026-11-09", to: "2026-11-15" });
    expect(matchWindow({ purchasedOn: null, receivedOn: "2026-11-12" })).toEqual({ from: "2026-11-02", to: "2026-11-13" });
  });

  it("links the DMart card charge (canonical merchant name via the built-in map)", () => {
    const dmart = c({ postedOn: "2026-11-13", amount: 4200, merchant: "DMart", descriptionRaw: "POS DMART THANE" });
    const other = c({ postedOn: "2026-11-12", amount: 4200, merchant: "Uber", descriptionRaw: "UBER TRIP" });
    expect(pickMatch(receipt, [other, dmart])?.id).toBe(dmart.id);
  });

  it("excludes amounts outside tolerance, dates outside ±3 days, credits, other currencies and rejected ids", () => {
    const tooMuch = c({ postedOn: "2026-11-12", amount: 4300, merchant: "DMart" });
    const tooLate = c({ postedOn: "2026-11-16", amount: 4200, merchant: "DMart" });
    const credit = c({ postedOn: "2026-11-12", amount: 4200, merchant: "DMart", direction: "credit" });
    const usd = c({ postedOn: "2026-11-12", amount: 4200, merchant: "DMart", currency: "USD" });
    const rejected = c({ postedOn: "2026-11-12", amount: 4200, merchant: "DMart" });
    const r = { ...receipt, rejected: [rejected.id] };
    expect(rankCandidates(r, [tooMuch, tooLate, credit, usd, rejected])).toEqual([]);
    expect(pickMatch(r, [tooMuch, tooLate, credit, usd, rejected])).toBeNull();
  });

  it("accepts small round-off differences", () => {
    const t = c({ postedOn: "2026-11-12", amount: 4199.5, merchant: "DMart" });
    expect(pickMatch(receipt, [t])?.id).toBe(t.id);
  });

  it("without a merchant signal: links a single dated candidate, refuses when ambiguous or undated", () => {
    const r: MatchReceipt = { ...receipt, merchant: null };
    const a = c({ postedOn: "2026-11-12", amount: 4200, merchant: "Pos 12345" });
    const b = c({ postedOn: "2026-11-13", amount: 4200, merchant: "Pos 67890" });
    expect(pickMatch(r, [a])?.id).toBe(a.id);
    expect(pickMatch(r, [a, b])).toBeNull();
    expect(pickMatch({ ...r, purchasedOn: null }, [a])).toBeNull();
  });

  it("two identical merchant matches are ambiguous", () => {
    const a = c({ postedOn: "2026-11-12", amount: 4200, merchant: "DMart" });
    const b = c({ postedOn: "2026-11-12", amount: 4200, merchant: "DMart" });
    expect(pickMatch(receipt, [a, b])).toBeNull();
  });

  it("ranks the closer date first", () => {
    const near = c({ postedOn: "2026-11-12", amount: 4200, merchant: "DMart" });
    const far = c({ postedOn: "2026-11-15", amount: 4200, merchant: "DMart" });
    expect(rankCandidates(receipt, [far, near])[0].id).toBe(near.id);
  });

  it("looseScore ranks plausible picker candidates", () => {
    const close = c({ postedOn: "2026-11-12", amount: 4200, merchant: "DMart" });
    const off = c({ postedOn: "2026-11-19", amount: 3900, merchant: "Uber" });
    expect(looseScore(receipt, close)).toBeGreaterThan(looseScore(receipt, off));
  });
});

describe("pending bank charges (0012) as candidates", () => {
  const usd = (p: Partial<MatchCandidate> & { postedOn: string; amount: number }) => c({ currency: "USD", ...p });

  it("production case 2026-12-04: $21.30 receipt dated 12-03 matches the single pending charge dated 12-04 despite different merchant names", () => {
    const r: MatchReceipt = { total: 21.3, purchasedOn: "2026-12-03", receivedOn: "2026-12-03", merchant: "Cafe Curry", currency: "USD" };
    const pending = usd({ postedOn: "2026-12-04", amount: 21.3, merchant: "Grocery Square", descriptionRaw: "GROCERY SQUARE", pending: true });
    expect(pickMatch(r, [pending])).toMatchObject({ id: pending.id, pending: true, amountDiff: 0, dayDiff: 1 });
  });

  it("a pending charge matches on a merchant signal", () => {
    const r: MatchReceipt = { total: 40, purchasedOn: "2026-12-03", receivedOn: "2026-12-03", merchant: "Bistro Nine", currency: "USD" };
    const pending = usd({ postedOn: "2026-12-03", amount: 40, merchant: "Bistro Nine", descriptionRaw: "BISTRO NINE NYC", pending: true });
    const other = usd({ postedOn: "2026-12-03", amount: 40, merchant: "Uber", descriptionRaw: "UBER TRIP" });
    expect(pickMatch(r, [other, pending])?.id).toBe(pending.id);
  });

  it("equal score: the posted candidate wins, and its pending twin is not a rival", () => {
    const r: MatchReceipt = { total: 21.3, purchasedOn: "2026-12-03", receivedOn: "2026-12-03", merchant: "Cafe Curry", currency: "USD" };
    const pending = usd({ id: "00000000-0000-4000-8000-0000000000a1", postedOn: "2026-12-03", amount: 21.3, merchant: "Cafe Curry", descriptionRaw: "CAFE CURRY", pending: true });
    const posted = usd({ id: "00000000-0000-4000-8000-0000000000b2", postedOn: "2026-12-03", amount: 21.3, merchant: "Cafe Curry", descriptionRaw: "CAFE CURRY", pending: false });
    const ranked = rankCandidates(r, [pending, posted]);
    expect(ranked[0].score).toBe(ranked[1].score);
    expect(ranked.map((x) => x.id)).toEqual([posted.id, pending.id]); // posted first although its id sorts later
    expect(pickMatch(r, [pending, posted])?.id).toBe(posted.id);
    // No merchant signal: one posted candidate plus a pending one still links the posted one.
    expect(pickMatch({ ...r, merchant: null }, [pending, posted])?.id).toBe(posted.id);
    // Two posted look-alikes stay ambiguous, as before.
    const posted2 = usd({ postedOn: "2026-12-03", amount: 21.3, merchant: "Cafe Curry", descriptionRaw: "CAFE CURRY" });
    expect(pickMatch(r, [posted, posted2])).toBeNull();
  });

  it("a pending candidate with a strictly better score still wins over a posted one", () => {
    const r: MatchReceipt = { total: 21.3, purchasedOn: "2026-12-03", receivedOn: "2026-12-03", merchant: "Cafe Curry", currency: "USD" };
    const pending = usd({ postedOn: "2026-12-03", amount: 21.3, merchant: "Cafe Curry", descriptionRaw: "CAFE CURRY", pending: true });
    const posted = usd({ postedOn: "2026-12-06", amount: 21.3, merchant: "Uber", descriptionRaw: "UBER" });
    expect(pickMatch(r, [posted, pending])?.id).toBe(pending.id);
  });
});

describe("linkStillFits (auto link after the charge changed)", () => {
  const r = { total: 40, purchasedOn: "2026-12-03", receivedOn: "2026-12-03", currency: "USD" };
  const t = (amount: number, postedOn = "2026-12-04") => ({ amount, postedOn, currency: "USD", direction: "debit" });
  it("keeps the link for a tip of up to 30% and small round-offs", () => {
    expect(linkStillFits(r, t(40))).toBe(true);
    expect(linkStillFits(r, t(48))).toBe(true); // 20% tip
    expect(linkStillFits(r, t(52))).toBe(true); // 30%
    expect(linkStillFits(r, t(39))).toBe(true); // within the $1 tolerance
  });
  it("drops it when the amount moved beyond a tip or down, the date drifted far, or direction/currency changed", () => {
    expect(linkStillFits(r, t(52.01))).toBe(false);
    expect(linkStillFits(r, t(30))).toBe(false);
    expect(linkStillFits(r, t(40, "2026-12-10"))).toBe(true); // window +3, drift +4
    expect(linkStillFits(r, t(40, "2026-12-11"))).toBe(false);
    expect(linkStillFits(r, { ...t(40), direction: "credit" })).toBe(false);
    expect(linkStillFits(r, { ...t(40), currency: "INR" })).toBe(false);
  });
});

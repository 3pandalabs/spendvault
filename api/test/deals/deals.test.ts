// Better deals: bill classification, matching + savings math, click tokens. Pure.
import { describe, expect, it } from "vitest";
import { classifyMerchant, detectBills } from "../../src/lib/deals/bills.js";
import { makeClickToken, readClickToken } from "../../src/lib/deals/clickToken.js";
import { covers, dealsFlag, matchDeals, outboundUrl, totalSavings, type Offer } from "../../src/lib/deals/match.js";
import type { Txn } from "../../src/lib/insights/util.js";
import { monthly, txn } from "../insights/helpers.js";

const usd = (ts: Txn[]) => ts.map((t) => ({ ...t, currency: "USD" }));
const TODAY = "2026-11-20";

describe("classifyMerchant: merchant rules", () => {
  it.each([
    ["COMCAST XFINITY 800-266-2278", "internet", "Xfinity"],
    ["XFINITY MOBILE", "mobile", "Xfinity Mobile"],
    ["SPECTRUM 855-707-7328", "internet", "Spectrum"],
    ["SPECTRUM MOBILE", "mobile", "Spectrum Mobile"],
    ["VERIZON WIRELESS PAYMENTS", "mobile", "Verizon Wireless"],
    ["VERIZON FIOS", "internet", "Verizon Fios"],
    ["AT&T U-VERSE", "internet", "AT&T Internet"],
    ["ATT*BILL PAYMENT", "mobile", "AT&T"],
    ["T-MOBILE AUTOPAY", "mobile", "T-Mobile"],
    ["T-MOBILE HOME INTERNET", "internet", "T-Mobile Home Internet"],
    ["COX COMM ATL", "internet", "Cox"],
    ["OPTIMUM 7166", "internet", "Optimum"],
    ["FRONTIER COMM", "internet", "Frontier"],
    ["NETFLIX.COM", "streaming", "Netflix"],
    ["HULU 877-8244858", "streaming", "Hulu"],
    ["DISNEY PLUS", "streaming", "Disney+"],
    ["GEICO *AUTO", "insurance", "GEICO"],
    ["PROGRESSIVE INS", "insurance", "Progressive"],
    ["STATE FARM RO 27", "insurance", "State Farm"],
    ["CON ED OF NY", "energy", "Con Edison"],
    ["SOCALGAS", "gas", "SoCalGas"],
    ["MINT MOBILE", "mobile", "Mint Mobile"],
  ])("%s → %s / %s", (m, category, provider) => {
    const r = classifyMerchant(m);
    expect(r?.category).toBe(category);
    expect(r?.provider).toBe(provider);
  });

  it("ambiguous brands get lower confidence; non-bills don't match", () => {
    expect(classifyMerchant("ATT*BILL PAYMENT")!.confidence).toBeLessThan(classifyMerchant("AT&T WIRELESS")!.confidence);
    expect(classifyMerchant("WHOLE FOODS")).toBeNull();
    expect(classifyMerchant("STARBUCKS")).toBeNull();
    expect(classifyMerchant("GEICO")!.kind).toBe("auto");
  });
});

describe("detectBills", () => {
  it("finds stable monthly bills with provider, monthly cost and confidence", () => {
    const txns = usd([
      ...monthly("Verizon Wireless", "telecom", "2026-06", [85, 85, 85, 85, 85, 85]),
      ...monthly("Comcast Xfinity", "utilities", "2026-07", [89.99, 89.99, 89.99, 89.99, 89.99]),
      ...monthly("Starbucks", "food", "2026-06", [5, 5, 5, 5, 5, 5]),
    ]);
    const bills = detectBills({ txns, currency: "USD", today: TODAY });
    expect(bills.map((b) => [b.category, b.provider, b.monthlyCost])).toEqual([
      ["internet", "Xfinity", 89.99],
      ["mobile", "Verizon Wireless", 85],
    ]);
    for (const b of bills) expect(b.confidence).toBeGreaterThan(0.8);
  });

  it("metered utility bills (amounts swing) count via the fallback at lower confidence", () => {
    const txns = usd(monthly("Con Ed of NY", "utilities", "2026-08", [60, 140, 95, 110]));
    const [b] = detectBills({ txns, currency: "USD", today: TODAY });
    expect(b.category).toBe("energy");
    expect(b.monthlyCost).toBe(110); // median of the last 3 months: 140, 95, 110
    expect(b.confidence).toBeLessThan(0.9);
  });

  it("an amount far outside the category's typical range lowers confidence", () => {
    const normal = detectBills({ txns: usd(monthly("Netflix", "subscriptions", "2026-08", [15.49, 15.49, 15.49])), currency: "USD", today: TODAY })[0];
    const odd = detectBills({ txns: usd(monthly("Netflix", "subscriptions", "2026-08", [400, 400, 400])), currency: "USD", today: TODAY })[0];
    expect(odd.confidence).toBeLessThan(normal.confidence);
  });

  it("stale bills (last charge > 75 days ago) and one-off charges are skipped", () => {
    const txns = usd([...monthly("T-Mobile", "telecom", "2026-01", [70, 70, 70, 70]), txn({ postedOn: "2026-11-01", amount: 60, merchant: "Spectrum", category: "utilities" })]);
    expect(detectBills({ txns, currency: "USD", today: TODAY })).toEqual([]);
  });
});

const offer = (p: Partial<Offer> & { id: string; monthlyPrice: number }): Offer => ({
  category: "mobile",
  provider: "Cheap Co",
  plan: "Basic",
  currency: "USD",
  zips: null,
  active: true,
  priceAsOf: "2026-11-28",
  notes: null,
  ...p,
});
const bill = (p: Partial<ReturnType<typeof detectBills>[number]> = {}) => ({
  category: "mobile" as const,
  provider: "Verizon Wireless",
  merchant: "Verizon Wireless",
  merchantKey: "verizon wireless",
  monthlyCost: 85,
  confidence: 0.9,
  kind: null,
  lastChargedOn: "2026-11-05",
  occurrences: 6,
  ...p,
});

describe("matchDeals: savings math and filters", () => {
  const offers = [
    offer({ id: "a", provider: "Visible", monthlyPrice: 25 }),
    offer({ id: "b", provider: "Mint Mobile", monthlyPrice: 15 }),
    offer({ id: "c", provider: "US Mobile", monthlyPrice: 32.5 }),
    offer({ id: "d", provider: "Pricey", monthlyPrice: 82 }), // saves $3 < $5 threshold
    offer({ id: "e", provider: "Gone", monthlyPrice: 10, active: false }),
    offer({ id: "f", provider: "Netty", monthlyPrice: 20, category: "internet" }),
    offer({ id: "g", provider: "Rupee", monthlyPrice: 5, currency: "INR" }),
  ];

  it("monthly + yearly savings, sorted by savings, threshold applied", () => {
    const [r] = matchDeals({ bills: [bill()], offers, currency: "USD", zip: null });
    expect(r.deals.map((d) => [d.offerId, d.monthlySavings, d.yearlySavings])).toEqual([
      ["b", 70, 840],
      ["a", 60, 720],
      ["c", 52.5, 630],
    ]);
    expect(totalSavings([r])).toEqual({ monthly: 70, yearly: 840, billsWithDeals: 1 });
  });

  it("a higher threshold hides small savings; equal savings counts", () => {
    const [r] = matchDeals({ bills: [bill()], offers, currency: "USD", zip: null, minMonthlySavings: 60 });
    expect(r.deals.map((d) => d.offerId)).toEqual(["b", "a"]);
  });

  it("never offers the provider the user already has; dismissed offers are dropped", () => {
    const [r] = matchDeals({ bills: [bill({ provider: "Visible", merchant: "VISIBLE SERVICE", monthlyCost: 45 })], offers, currency: "USD", zip: null, dismissed: new Set(["b"]) });
    expect(r.deals.map((d) => d.offerId)).toEqual(["c"]); // a = same provider, b dismissed, c saves $12.50
  });

  it("insurance bills are listed but never matched (v1)", () => {
    const ins = [offer({ id: "i", category: "insurance", monthlyPrice: 20 })];
    const [r] = matchDeals({ bills: [bill({ category: "insurance", provider: "GEICO", monthlyCost: 150 })], offers: ins, currency: "USD", zip: null });
    expect(r.matchable).toBe(false);
    expect(r.deals).toEqual([]);
  });

  it("ZIP coverage: no ZIP → nationwide only; exact ZIP and 3-digit prefix match", () => {
    expect(covers({ zips: null }, null)).toBe(true);
    expect(covers({ zips: ["10001"] }, null)).toBe(false);
    expect(covers({ zips: ["10001"] }, "10001")).toBe(true);
    expect(covers({ zips: ["100"] }, "10027")).toBe(true);
    expect(covers({ zips: ["100"] }, "11201")).toBe(false);
    const regional = [offer({ id: "r", provider: "Local", monthlyPrice: 10, zips: ["941"] })];
    expect(matchDeals({ bills: [bill()], offers: regional, currency: "USD", zip: null })[0].deals).toEqual([]);
    expect(matchDeals({ bills: [bill()], offers: regional, currency: "USD", zip: "94110" })[0].deals[0].nationwide).toBe(false);
  });

  it("commission never changes the ranking: affiliate links rank exactly like plain ones", () => {
    const plain = [offer({ id: "x", provider: "A", monthlyPrice: 30 }), offer({ id: "y", provider: "B", monthlyPrice: 40 })];
    const paid = [offer({ id: "x", provider: "A", monthlyPrice: 30 }), offer({ id: "y", provider: "B", monthlyPrice: 40, affiliateUrl: "https://p.example/?s={click_id}", network: "impact" })];
    const ids = (os: Offer[]) => matchDeals({ bills: [bill()], offers: os, currency: "USD", zip: null })[0].deals.map((d) => d.offerId);
    expect(ids(paid)).toEqual(ids(plain));
    expect(ids(paid)).toEqual(["x", "y"]);
  });
});

describe("outbound URL, flag, click token", () => {
  it("affiliate URL gets only the random click id; else the plain provider page; https only", () => {
    expect(outboundUrl({ affiliateUrl: "https://aff.example/c?sub={click_id}", providerUrl: "https://p.example" }, "abc-123")).toBe("https://aff.example/c?sub=abc-123");
    expect(outboundUrl({ affiliateUrl: null, providerUrl: "https://www.visible.com/plans" }, "abc")).toBe("https://www.visible.com/plans");
    expect(() => outboundUrl({ affiliateUrl: null, providerUrl: "http://insecure.example" }, "abc")).toThrow();
  });

  it("DEALS_ENABLED defaults off", () => {
    for (const v of [undefined, "", "off", "false", "0", "yes"]) expect(dealsFlag(v)).toBe(false);
    for (const v of ["on", "true", "1", " ON "]) expect(dealsFlag(v)).toBe(true);
  });

  it("click token: opaque, bound to the offer, expires", () => {
    const key = "a".repeat(64);
    const t = makeClickToken("user-1", "offer-1", key, 1000);
    expect(t).not.toContain("user-1");
    expect(Buffer.from(t, "base64url").toString("utf8")).not.toContain("user-1");
    expect(readClickToken(t, "offer-1", key, 2000)).toBe("user-1");
    expect(readClickToken(t, "offer-2", key, 2000)).toBeNull();
    expect(readClickToken(t, "offer-1", key, 1000 + 8 * 86_400_000)).toBeNull();
    expect(readClickToken(t, "offer-1", "b".repeat(64), 2000)).toBeNull();
    expect(readClickToken("garbage", "offer-1", key, 2000)).toBeNull();
    expect(readClickToken(undefined, "offer-1", key, 2000)).toBeNull();
  });
});

// Card rewards step 1 (0025): pure math over the user's OWN cards. No env/db.
import { describe, expect, it } from "vitest";
import { CARD_CATALOG, CARD_CATALOG_AS_OF, catalogCard, catalogView, suggestCatalogKey } from "../../src/lib/insights/cardCatalog.js";
import {
  categoryReturn,
  computeCardRewards,
  missedRewardTips,
  purchaseReturn,
  resolveProfile,
  REWARD_CATEGORIES,
  type RewardCardInput,
  type StoredProfile,
} from "../../src/lib/insights/cardRewards.js";
import { computeSavings } from "../../src/lib/insights/savings.js";
import { CATEGORY_KEYS } from "../../src/lib/categories.js";
import { txn } from "./helpers.js";

const TODAY = "2026-12-04";
const custom = (accountId: string, baseRate: number, categoryRates: Record<string, number> = {}, extra: Partial<StoredProfile> = {}): StoredProfile => ({
  accountId,
  catalogKey: null,
  rewardUnit: "cashback",
  baseRate,
  categoryRates,
  pointValueCents: 1,
  annualFee: null,
  ...extra,
});
const card = (accountId: string, label: string, p: StoredProfile | null): RewardCardInput => ({
  accountId,
  label,
  institutionKey: null,
  profile: p ? resolveProfile(p) : null,
  suggestedCatalogKey: null,
});
const t = (accountId: string, postedOn: string, amount: number, category: string, merchant = "Shop") =>
  txn({ accountId, postedOn, amount, category, merchant, descriptionRaw: merchant.toUpperCase(), currency: "USD" });

describe("catalog", () => {
  it("has 15-25 cards with unique keys, a date, sane rates and only rewardable categories", () => {
    expect(CARD_CATALOG.length).toBeGreaterThanOrEqual(15);
    expect(CARD_CATALOG.length).toBeLessThanOrEqual(25);
    expect(new Set(CARD_CATALOG.map((c) => c.key)).size).toBe(CARD_CATALOG.length);
    expect(CARD_CATALOG_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const c of CARD_CATALOG) {
      expect(c.baseRate).toBeGreaterThan(0);
      for (const [k, v] of Object.entries(c.categoryRates)) {
        expect(REWARD_CATEGORIES).toContain(k);
        expect(v).toBeGreaterThan(0);
        expect(v).toBeLessThanOrEqual(20);
      }
    }
  });

  it("never carries links or offer copy", () => {
    const json = JSON.stringify(CARD_CATALOG.map(catalogView));
    expect(json).not.toMatch(/https?:|apply|referral|affiliate|apr/i);
  });

  it("rotating / top-category cards are simplified to the base rate and say so", () => {
    for (const key of ["discover_it", "citi_custom_cash", "chase_freedom_flex"]) {
      const c = catalogCard(key)!;
      expect(Object.values(c.categoryRates).every((r) => r < 5)).toBe(true);
      expect(c.notes.join(" ")).toMatch(/base rate/);
    }
  });

  it("rewardable categories exclude non-spend, cash and fees", () => {
    for (const c of ["card_payment", "income", "transfers", "investments", "cash", "fees_charges"]) expect(REWARD_CATEGORIES).not.toContain(c);
    expect(REWARD_CATEGORIES.length).toBe(CATEGORY_KEYS.length - 6);
  });
});

describe("suggestCatalogKey (a hint, never assigned)", () => {
  it("matches issuer + label word, longest word wins", () => {
    expect(suggestCatalogKey({ institution: "chase", label: "Chase Sapphire Preferred" })).toBe("chase_sapphire_preferred");
    expect(suggestCatalogKey({ institution: "capitalone", label: "Venture X ••1234" })).toBe("capitalone_venture_x");
    expect(suggestCatalogKey({ institution: "capitalone", label: "My Venture card" })).toBe("capitalone_venture");
    expect(suggestCatalogKey({ institution: "amex_us", label: "Gold card" })).toBe("amex_gold");
  });
  it("issuer must match when known", () => {
    expect(suggestCatalogKey({ institution: "chase", label: "Gold card" })).toBeNull();
    expect(suggestCatalogKey({ institution: "amex_us", label: "Preferred" })).toBe("amex_blue_cash_preferred");
  });
  it("unknown issuer: only two-word names or issuer-less cards", () => {
    expect(suggestCatalogKey({ institution: "unknown", label: "Gold" })).toBeNull();
    expect(suggestCatalogKey({ institution: "unknown", label: "Citi Double Cash" })).toBe("citi_double_cash");
    expect(suggestCatalogKey({ institution: "unknown", label: "Apple Card" })).toBe("apple_card");
  });
  it("no label → no suggestion", () => {
    expect(suggestCatalogKey({ institution: "chase", label: null })).toBeNull();
  });
});

describe("profiles and returns", () => {
  it("catalog profile follows the catalog, keeps the user's fee and point value (points only)", () => {
    const p = resolveProfile({ ...custom("a", 9), catalogKey: "amex_gold", rewardUnit: "points", pointValueCents: 1.5, annualFee: 300 });
    expect(p.name).toBe("American Express Gold Card");
    expect(p.baseRate).toBe(1);
    expect(p.annualFee).toBe(300);
    expect(p.asOf).toBe(CARD_CATALOG_AS_OF);
    expect(categoryReturn(p, "dining")).toBeCloseTo(0.06); // 4x × 1.5¢
    const cash = resolveProfile({ ...custom("b", 0), catalogKey: "citi_double_cash", pointValueCents: 3 });
    expect(categoryReturn(cash, "shopping")).toBeCloseTo(0.02); // cash back is always 1¢ a "point"
  });

  it("retired catalog key falls back to the stored snapshot as custom", () => {
    const p = resolveProfile({ ...custom("a", 1.5, { dining: 3 }), catalogKey: "gone_card" });
    expect(p.catalogKey).toBeNull();
    expect(categoryReturn(p, "dining")).toBeCloseTo(0.03);
  });

  it("drops non-rewardable category keys and earns nothing on cash/fees/transfers", () => {
    const p = resolveProfile(custom("a", 2, { cash: 5, fees_charges: 5, groceries: 3 }));
    expect(p.categoryRates).toEqual({ groceries: 3 });
    expect(categoryReturn(p, "cash")).toBe(0);
    expect(categoryReturn(p, "transfers")).toBe(0);
    expect(categoryReturn(p, "other")).toBeCloseTo(0.02);
  });

  it("merchant bonus applies by name and never lowers the rate", () => {
    const prime = resolveProfile({ ...custom("a", 0), catalogKey: "amazon_prime_visa" });
    expect(purchaseReturn(prime, { category: "shopping", merchant: "Amazon", descriptionRaw: "AMZN Mktp US" })).toBeCloseTo(0.05);
    expect(purchaseReturn(prime, { category: "shopping", merchant: "Target", descriptionRaw: "TARGET" })).toBeCloseTo(0.01);
    expect(purchaseReturn(prime, { category: "dining", merchant: "Cafe", descriptionRaw: "CAFE" })).toBeCloseTo(0.02);
  });
});

describe("computeCardRewards", () => {
  const A = "acct-a";
  const B = "acct-b";
  const C = "acct-c";
  const cards = [
    card(A, "Flat card", custom(A, 1)),
    card(B, "Grocery card", custom(B, 1, { groceries: 4 }, { annualFee: 95 })),
    card(C, "No profile card", null),
  ];
  const txns = [
    t(A, "2026-11-20", 300, "groceries"), // missed: 3% × 300 = 9
    t(A, "2026-10-01", 100, "dining"),
    t(B, "2026-11-01", 600, "groceries"),
    t(C, "2026-11-02", 500, "groceries"), // unprofiled card: no rewards, no missed
    t(A, "2026-08-01", 1000, "groceries"), // outside the 90-day window
    t(A, "2026-11-03", 50, "fees_charges"),
    t(A, "2026-11-04", 200, "card_payment"),
    t("bank-1", "2026-11-05", 999, "groceries"), // not a credit card in the list
    { ...t(A, "2026-11-06", 400, "groceries"), supersededBy: "x" },
    { ...t(A, "2026-11-07", 70, "groceries"), currency: "INR" },
  ];

  it("per-card estimates, fee check and window", () => {
    const r = computeCardRewards({ cards, txns, currency: "USD", today: TODAY, includeMissed: true });
    expect(r.windowFrom).toBe("2026-09-06");
    const a = r.cards.find((c) => c.accountId === A)!;
    expect(a.spend).toBe(400);
    expect(a.monthlyRewards).toBeCloseTo(4 / 3, 2);
    expect(a.effectivePct).toBe(1);
    expect(a.annualNet).toBeCloseTo(16, 2);
    const b = r.cards.find((c) => c.accountId === B)!;
    expect(b.monthlyRewards).toBe(8); // 600 × 4% / 3
    expect(b.annualRewards).toBe(96);
    expect(b.annualNet).toBe(1); // 96 − 95
    const c = r.cards.find((c) => c.accountId === C)!;
    expect(c.monthlyRewards).toBeNull();
    expect(c.spend).toBe(500);
  });

  it("best own card per category; ties pick the lower fee and are flagged", () => {
    const r = computeCardRewards({ cards, txns, currency: "USD", today: TODAY, includeMissed: true });
    const g = r.bestByCategory.find((x) => x.category === "groceries")!;
    expect(g).toMatchObject({ accountId: B, ratePct: 4, tie: false });
    expect(g.monthlySpend).toBeCloseTo(1400 / 3, 2);
    const d = r.bestByCategory.find((x) => x.category === "dining")!;
    expect(d).toMatchObject({ accountId: A, ratePct: 1, tie: true }); // both 1%: no-fee card first
    expect(r.bestByCategory[0].category).toBe("groceries"); // biggest spend first
    expect(r.bestByCategory.some((x) => x.category === "cash" || x.category === "card_payment")).toBe(false);
  });

  it("missed rewards: lower-earning own card, grouped, monthly = /3", () => {
    const r = computeCardRewards({ cards, txns, currency: "USD", today: TODAY, includeMissed: true });
    expect(r.missed!.items).toHaveLength(1);
    expect(r.missed!.items[0]).toMatchObject({ category: "groceries", fromAccountId: A, toAccountId: B, spend: 300, earned: 3, couldEarn: 12, fromPct: 1, toPct: 4, missed: 9, monthlyMissed: 3 });
    expect(r.missed!.total).toBe(9);
    expect(r.missed!.monthly).toBe(3);
    expect(r.missedLocked).toBe(false);
  });

  it("missed is null and locked without the Plus feature; the rest stays", () => {
    const r = computeCardRewards({ cards, txns, currency: "USD", today: TODAY, includeMissed: false });
    expect(r.missed).toBeNull();
    expect(r.missedLocked).toBe(true);
    expect(r.bestByCategory.length).toBeGreaterThan(0);
  });

  it("one profiled card: nothing missed, no best-card tie", () => {
    const r = computeCardRewards({ cards: [cards[0], cards[2]], txns, currency: "USD", today: TODAY, includeMissed: true });
    expect(r.missed).toEqual({ total: 0, monthly: 0, items: [] });
    expect(r.bestByCategory.every((x) => !x.tie && x.accountId === A)).toBe(true);
  });

  it("no profiles: no best-by-category, no flat example", () => {
    const r = computeCardRewards({ cards: [card(A, "Flat", null)], txns, currency: "USD", today: TODAY, includeMissed: true });
    expect(r.bestByCategory).toEqual([]);
    expect(r.flatExample).toBeNull();
    expect(r.cards[0].effectivePct).toBeNull();
  });

  it("generic flat 2% example on profiled-card spend only", () => {
    const r = computeCardRewards({ cards, txns, currency: "USD", today: TODAY, includeMissed: true });
    // profiled spend = 400 (A) + 600 (B) = 1000; 2% / 3 months
    expect(r.flatExample).toEqual({ ratePct: 2, monthly: 6.67, currentMonthly: 9.33, difference: -2.67 });
  });

  it("merchant bonuses count in missed (Amazon on the flat card)", () => {
    const P = "acct-p";
    const r = computeCardRewards({
      cards: [card(A, "Flat card", custom(A, 1)), card(P, "Prime Visa", { ...custom(P, 0), catalogKey: "amazon_prime_visa" })],
      txns: [t(A, "2026-11-10", 200, "shopping", "Amazon")],
      currency: "USD",
      today: TODAY,
      includeMissed: true,
    });
    expect(r.missed!.items[0]).toMatchObject({ toAccountId: P, missed: 8, toPct: 5 });
    expect(r.bestByCategory.find((x) => x.category === "shopping")!.tie).toBe(true); // by category both 1%
  });
});

describe("missedRewardTips + Savings", () => {
  const A = "acct-a";
  const B = "acct-b";
  const cards = [card(A, "Flat card", custom(A, 1)), card(B, "Grocery card", custom(B, 1, { groceries: 4 }))];

  it("only groups worth ≥ $2/month become kind=card tips, with estimate copy and no apply/link wording", () => {
    const r = computeCardRewards({
      cards,
      txns: [t(A, "2026-11-20", 300, "groceries"), t(A, "2026-11-21", 50, "dining"), t(B, "2026-11-22", 100, "dining")],
      currency: "USD",
      today: TODAY,
      includeMissed: true,
    });
    const tips = missedRewardTips(r.missed, "USD");
    expect(tips).toHaveLength(1);
    expect(tips[0]).toMatchObject({ id: `card_missed:groceries:${A}:${B}`, kind: "card", monthlySaving: 3, title: "Groceries earns more on Grocery card" });
    expect(tips[0].body).toMatch(/about/);
    expect(tips[0].body).toMatch(/estimate/i);
    expect(tips[0].body).not.toMatch(/apply|https?:/i);
  });

  it("$1.99/month is below the line", () => {
    const r = computeCardRewards({ cards, txns: [t(A, "2026-11-20", 199, "groceries")], currency: "USD", today: TODAY, includeMissed: true });
    expect(r.missed!.items[0].monthlyMissed).toBe(1.99);
    expect(missedRewardTips(r.missed, "USD")).toEqual([]);
  });

  it("locked (null) → no tips", () => {
    expect(missedRewardTips(null, "USD")).toEqual([]);
  });

  it("computeSavings merges card tips into the list and the total", () => {
    const tip = { id: "card_missed:x:a:b", kind: "card" as const, title: "T", body: "B", monthlySaving: 5 };
    const s = computeSavings({ txns: [], currency: "USD", today: TODAY, cardTips: [tip] });
    expect(s.tips).toEqual([tip]);
    expect(s.estimatedMonthlySavings).toBe(5);
  });
});

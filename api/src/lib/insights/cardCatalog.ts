// Card rewards step 1 (0025): a small, static catalog of popular US cards so a
// user can pick the card they ALREADY hold instead of typing its rates. Pure.
//
// Rules (ROUTES.md "Card rewards"):
//  - Only used for cards the user holds. Never shown as an offer, never linked,
//    never suggested to someone who doesn't have it.
//  - Rates are simplified: rotating / activation / "top category" bonuses count
//    at the base rate, caps and portal-only bonuses are left out, and each entry's
//    `notes` say so. The web shows "rates as of CARD_CATALOG_AS_OF, check your
//    card's terms".
//  - Rates are "per $1": % back for cash back, points/miles per $1 for points
//    (pointValueCents = what one point is worth; the user can change it).
//
// Review this table when issuers change terms; bump CARD_CATALOG_AS_OF.

import type { Category } from "../categories.js";

export const CARD_CATALOG_AS_OF = "2026-12-01";

export type RewardUnit = "cashback" | "points";

export type MerchantRate = { label: string; pattern: RegExp; rate: number };

export type CardCatalogEntry = {
  key: string;
  name: string;
  issuer: string;
  /** lib/institutions.ts key, for the "is this your card?" hint. */
  institutionKey: string | null;
  /** Lowercase words that, found in the account label, point at this card. */
  labelWords: string[];
  rewardUnit: RewardUnit;
  baseRate: number;
  categoryRates: Partial<Record<Category, number>>;
  merchantRates: MerchantRate[];
  pointValueCents: number;
  annualFee: number | null;
  notes: string[];
};

const ROTATING = "Rotating 5% categories need activation each quarter and are counted at the base rate here.";

export const CARD_CATALOG: readonly CardCatalogEntry[] = [
  {
    key: "chase_freedom_unlimited",
    name: "Chase Freedom Unlimited",
    issuer: "Chase",
    institutionKey: "chase",
    labelWords: ["freedom unlimited", "unlimited"],
    rewardUnit: "cashback",
    baseRate: 1.5,
    categoryRates: { dining: 3, food_delivery: 3, health: 3 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["3% on drugstores is counted on Health & pharmacy.", "5% on travel booked through Chase is not counted."],
  },
  {
    key: "chase_freedom_flex",
    name: "Chase Freedom Flex",
    issuer: "Chase",
    institutionKey: "chase",
    labelWords: ["freedom flex", "flex"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: { dining: 3, food_delivery: 3, health: 3 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: [ROTATING, "3% on drugstores is counted on Health & pharmacy."],
  },
  {
    key: "chase_sapphire_preferred",
    name: "Chase Sapphire Preferred",
    issuer: "Chase",
    institutionKey: "chase",
    labelWords: ["sapphire preferred", "preferred"],
    rewardUnit: "points",
    baseRate: 1,
    categoryRates: { dining: 3, food_delivery: 3, travel: 2 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 95,
    notes: ["3x on online groceries and select streaming is not counted (too narrow to tell apart).", "Bonuses on travel booked through Chase are not counted."],
  },
  {
    key: "chase_sapphire_reserve",
    name: "Chase Sapphire Reserve",
    issuer: "Chase",
    institutionKey: "chase",
    labelWords: ["sapphire reserve", "reserve"],
    rewardUnit: "points",
    baseRate: 1,
    categoryRates: { dining: 3, food_delivery: 3 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 795,
    notes: ["Travel bonuses depend on how you book (direct or through Chase) and are counted at the base rate.", "Statement credits are not counted against the annual fee."],
  },
  {
    key: "amazon_prime_visa",
    name: "Prime Visa (Amazon)",
    issuer: "Chase",
    institutionKey: "chase",
    labelWords: ["prime", "amazon"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: { dining: 2, food_delivery: 2, fuel: 2, transport: 2 },
    merchantRates: [{ label: "Amazon & Whole Foods", pattern: /amazon|amzn|whole\s*foods/i, rate: 5 }],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["Needs a Prime membership (not counted as a fee here).", "5% at Amazon and Whole Foods is matched by merchant name."],
  },
  {
    key: "amex_gold",
    name: "American Express Gold Card",
    issuer: "American Express",
    institutionKey: "amex_us",
    labelWords: ["gold"],
    rewardUnit: "points",
    baseRate: 1,
    categoryRates: { dining: 4, food_delivery: 4, groceries: 4 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 325,
    notes: ["4x at US supermarkets is capped each year; the cap is not applied here.", "3x on flights booked directly is not counted.", "Dining and travel credits are not counted against the annual fee."],
  },
  {
    key: "amex_blue_cash_preferred",
    name: "Blue Cash Preferred (American Express)",
    issuer: "American Express",
    institutionKey: "amex_us",
    labelWords: ["blue cash preferred", "preferred"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: { groceries: 6, fuel: 3, transport: 3 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 95,
    notes: ["6% at US supermarkets is capped each year; the cap is not applied here.", "6% on select US streaming is not counted (too narrow to tell apart)."],
  },
  {
    key: "amex_blue_cash_everyday",
    name: "Blue Cash Everyday (American Express)",
    issuer: "American Express",
    institutionKey: "amex_us",
    labelWords: ["blue cash everyday", "everyday"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: { groceries: 3, fuel: 3 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["3% categories are capped each year; the caps are not applied here.", "3% on US online retail is not counted (we can't tell online from in-store)."],
  },
  {
    key: "capitalone_savor",
    name: "Capital One Savor / SavorOne",
    issuer: "Capital One",
    institutionKey: "capitalone",
    labelWords: ["savor"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: { dining: 3, food_delivery: 3, entertainment: 3, groceries: 3 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["3% on popular streaming is not counted (too narrow to tell apart).", "Superstores like Walmart and Target don't earn the grocery rate; we can't always tell them apart."],
  },
  {
    key: "capitalone_quicksilver",
    name: "Capital One Quicksilver",
    issuer: "Capital One",
    institutionKey: "capitalone",
    labelWords: ["quicksilver"],
    rewardUnit: "cashback",
    baseRate: 1.5,
    categoryRates: {},
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["Bonuses on travel booked through Capital One are not counted."],
  },
  {
    key: "capitalone_venture",
    name: "Capital One Venture",
    issuer: "Capital One",
    institutionKey: "capitalone",
    labelWords: ["venture"],
    rewardUnit: "points",
    baseRate: 2,
    categoryRates: {},
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 95,
    notes: ["Bonuses on travel booked through Capital One are not counted."],
  },
  {
    key: "capitalone_venture_x",
    name: "Capital One Venture X",
    issuer: "Capital One",
    institutionKey: "capitalone",
    labelWords: ["venture x"],
    rewardUnit: "points",
    baseRate: 2,
    categoryRates: {},
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 395,
    notes: ["Bonuses on travel booked through Capital One are not counted.", "Travel credits are not counted against the annual fee."],
  },
  {
    key: "citi_double_cash",
    name: "Citi Double Cash",
    issuer: "Citi",
    institutionKey: "citi",
    labelWords: ["double cash", "double"],
    rewardUnit: "cashback",
    baseRate: 2,
    categoryRates: {},
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["2% = 1% when you buy plus 1% when you pay."],
  },
  {
    key: "citi_custom_cash",
    name: "Citi Custom Cash",
    issuer: "Citi",
    institutionKey: "citi",
    labelWords: ["custom cash", "custom"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: {},
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["5% on your top eligible category each billing cycle (up to a cap) changes month to month and is counted at the base rate here."],
  },
  {
    key: "costco_citi",
    name: "Costco Anywhere Visa (Citi)",
    issuer: "Citi",
    institutionKey: "citi",
    labelWords: ["costco"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: { fuel: 4, dining: 3, food_delivery: 3, travel: 3 },
    merchantRates: [{ label: "Costco", pattern: /costco/i, rate: 2 }],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["Needs a Costco membership (not counted as a fee here).", "4% on gas is capped each year; the cap is not applied here. Costco gas is matched at 4% only when categorized as Gas & fuel."],
  },
  {
    key: "discover_it",
    name: "Discover it Cash Back",
    issuer: "Discover",
    institutionKey: "discover",
    labelWords: ["discover it", "cash back"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: {},
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: [ROTATING, "The first-year match is not counted."],
  },
  {
    key: "wellsfargo_active_cash",
    name: "Wells Fargo Active Cash",
    issuer: "Wells Fargo",
    institutionKey: "wellsfargo",
    labelWords: ["active cash", "active"],
    rewardUnit: "cashback",
    baseRate: 2,
    categoryRates: {},
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: [],
  },
  {
    key: "bilt_mastercard",
    name: "Bilt Mastercard",
    issuer: "Bilt (Wells Fargo)",
    institutionKey: "wellsfargo",
    labelWords: ["bilt"],
    rewardUnit: "points",
    baseRate: 1,
    categoryRates: { rent: 1, dining: 3, food_delivery: 3, travel: 2 },
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["Points usually need a number of purchases each statement to count; that rule is not applied here.", "Rent Day bonuses are not counted. Bilt changed its card terms in 2026: check yours."],
  },
  {
    key: "apple_card",
    name: "Apple Card",
    issuer: "Goldman Sachs",
    institutionKey: null,
    labelWords: ["apple"],
    rewardUnit: "cashback",
    baseRate: 1,
    categoryRates: {},
    merchantRates: [{ label: "Apple", pattern: /\bapple\b|apple\.com|itunes/i, rate: 3 }],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["2% when you pay with Apple Pay is not counted: statements don't say how you paid.", "3% at Apple is matched by merchant name."],
  },
  {
    key: "fidelity_rewards_visa",
    name: "Fidelity Rewards Visa Signature",
    issuer: "Elan",
    institutionKey: null,
    labelWords: ["fidelity"],
    rewardUnit: "cashback",
    baseRate: 2,
    categoryRates: {},
    merchantRates: [],
    pointValueCents: 1,
    annualFee: 0,
    notes: ["2% when redeemed into an eligible Fidelity account."],
  },
];

const BY_KEY = new Map(CARD_CATALOG.map((c) => [c.key, c]));
export const catalogCard = (key: string | null | undefined): CardCatalogEntry | undefined => (key ? BY_KEY.get(key) : undefined);

/**
 * A HINT only, never assigned without the user confirming: the catalog card whose
 * issuer matches the account's institution and whose label word appears in the
 * account label (longest word wins, so "venture x" beats "venture"). null when unsure.
 */
export function suggestCatalogKey(account: { institution: string | null; label: string | null; institutionName?: string | null }): string | null {
  const text = `${account.label ?? ""} ${account.institutionName ?? ""}`.toLowerCase();
  if (!text.trim()) return null;
  let best: { key: string; len: number } | null = null;
  const known = Boolean(account.institution && account.institution !== "unknown");
  for (const c of CARD_CATALOG) {
    if (c.institutionKey && known && account.institution !== c.institutionKey) continue;
    for (const w of c.labelWords) {
      // Issuer unknown: only a two-word name ("double cash") or an issuer-less card (Apple) is specific enough.
      if (!known && c.institutionKey && !w.includes(" ")) continue;
      const re = new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z])`);
      if (re.test(text) && (!best || w.length > best.len)) best = { key: c.key, len: w.length };
    }
  }
  return best?.key ?? null;
}

/** JSON-safe view (RegExp → label only). */
export function catalogView(c: CardCatalogEntry) {
  return {
    key: c.key,
    name: c.name,
    issuer: c.issuer,
    institutionKey: c.institutionKey,
    rewardUnit: c.rewardUnit,
    baseRate: c.baseRate,
    categoryRates: c.categoryRates,
    merchantRates: c.merchantRates.map((m) => ({ label: m.label, rate: m.rate })),
    pointValueCents: c.pointValueCents,
    annualFee: c.annualFee,
    notes: c.notes,
  };
}

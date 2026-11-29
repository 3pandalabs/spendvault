// Better deals, step 1: which recurring charges are switchable bills. Pure (no env/db).
//
// A bill = a merchant rule match (BILL_RULES, provider + category) on charges
// that repeat monthly. Stable amounts come from recurring.ts; metered bills
// (electric, gas) swing too much for that, so a rule match with ≥ 2 charges in
// ≥ 2 different recent months also counts, at lower confidence.
//
// Confidence (0..1): the rule's own certainty (an "AT&T" charge could be phone
// or internet), lowered when the monthly amount sits outside the category's
// typical range, and when the bill comes from the metered fallback.

import { detectRecurring, type Recurring } from "../insights/recurring.js";
import { addDays, daysBetween, isSpendDebit, median, merchantKey, monthOf, round2, usable, type Txn } from "../insights/util.js";

export const BILL_CATEGORIES = ["internet", "mobile", "energy", "gas", "insurance", "streaming"] as const;
export type BillCategory = (typeof BILL_CATEGORIES)[number];
export const isBillCategory = (s: string): s is BillCategory => (BILL_CATEGORIES as readonly string[]).includes(s);

export const BILL_LABELS: Record<BillCategory, string> = {
  internet: "Home internet",
  mobile: "Mobile phone",
  energy: "Electricity",
  gas: "Gas utility",
  insurance: "Insurance",
  streaming: "Streaming and TV",
};

export type InsuranceKind = "auto" | "home" | "renters";

type Rule = {
  /** Matched against "merchant + raw description", upper-cased. */
  re: RegExp;
  category: BillCategory;
  provider: string;
  /** Rule certainty. Ambiguous brands (one name, several products) are lower. */
  confidence: number;
  kind?: InsuranceKind;
};

// ORDER MATTERS: the first match wins, so product-specific rules ("XFINITY
// MOBILE", "VERIZON FIOS", "T-MOBILE HOME INTERNET") come before the brand rule.
export const BILL_RULES: readonly Rule[] = [
  // --- product-specific first
  { re: /XFINITY\s*MOBILE|COMCAST\s*MOBILE/, category: "mobile", provider: "Xfinity Mobile", confidence: 0.9 },
  { re: /SPECTRUM\s*MOBILE/, category: "mobile", provider: "Spectrum Mobile", confidence: 0.9 },
  { re: /T-?MOBILE\s*(HOME\s*)?INTERNET|TMO\s*HINT/, category: "internet", provider: "T-Mobile Home Internet", confidence: 0.9 },
  { re: /VERIZON\s*FIOS|\bFIOS\b|VERIZON\s*HOME\s*INTERNET/, category: "internet", provider: "Verizon Fios", confidence: 0.9 },
  { re: /AT&?T\s*(INTERNET|FIBER|U-?VERSE)|\bUVERSE\b/, category: "internet", provider: "AT&T Internet", confidence: 0.9 },
  { re: /YOUTUBE\s*TV|YOUTUBETV/, category: "streaming", provider: "YouTube TV", confidence: 0.9 },
  // --- home internet
  { re: /XFINITY|COMCAST/, category: "internet", provider: "Xfinity", confidence: 0.8 },
  { re: /SPECTRUM|CHARTER\s*COMM/, category: "internet", provider: "Spectrum", confidence: 0.8 },
  { re: /\bCOX\s*(COMM|CABLE|COMMUNICATIONS)?\b/, category: "internet", provider: "Cox", confidence: 0.75 },
  { re: /OPTIMUM|ALTICE/, category: "internet", provider: "Optimum", confidence: 0.8 },
  { re: /FRONTIER\s*(COMM|INTERNET|FIBER)?/, category: "internet", provider: "Frontier", confidence: 0.75 },
  { re: /CENTURYLINK|LUMEN|QUANTUM\s*FIBER/, category: "internet", provider: "CenturyLink / Quantum Fiber", confidence: 0.85 },
  { re: /GOOGLE\s*FIBER/, category: "internet", provider: "Google Fiber", confidence: 0.9 },
  { re: /STARLINK/, category: "internet", provider: "Starlink", confidence: 0.9 },
  { re: /MEDIACOM|WINDSTREAM|KINETIC|\bWOW!?\s*(INTERNET|CABLE)/, category: "internet", provider: "Regional cable/fiber", confidence: 0.75 },
  // --- mobile
  { re: /T-?MOBILE|TMOBILE/, category: "mobile", provider: "T-Mobile", confidence: 0.85 },
  { re: /VERIZON\s*WIRELESS|VZWRLSS|VZ\s*WIRELESS/, category: "mobile", provider: "Verizon Wireless", confidence: 0.9 },
  { re: /VERIZON/, category: "mobile", provider: "Verizon", confidence: 0.65 },
  { re: /AT&?T\s*(MOBILITY|WIRELESS)/, category: "mobile", provider: "AT&T Wireless", confidence: 0.9 },
  { re: /\bAT&?T\b|\bATT\b/, category: "mobile", provider: "AT&T", confidence: 0.6 },
  { re: /MINT\s*MOBILE/, category: "mobile", provider: "Mint Mobile", confidence: 0.9 },
  { re: /\bVISIBLE\b/, category: "mobile", provider: "Visible", confidence: 0.85 },
  { re: /US\s*MOBILE/, category: "mobile", provider: "US Mobile", confidence: 0.9 },
  { re: /CRICKET\s*WIRELESS/, category: "mobile", provider: "Cricket Wireless", confidence: 0.9 },
  { re: /METRO\s*(BY\s*T-?MOBILE|PCS)/, category: "mobile", provider: "Metro by T-Mobile", confidence: 0.9 },
  { re: /BOOST\s*MOBILE/, category: "mobile", provider: "Boost Mobile", confidence: 0.9 },
  { re: /GOOGLE\s*\*?\s*FI\b/, category: "mobile", provider: "Google Fi", confidence: 0.85 },
  { re: /\bTELLO\b/, category: "mobile", provider: "Tello", confidence: 0.85 },
  // --- gas utilities (before energy: "SOCALGAS" must not hit an electric rule)
  { re: /SOCALGAS|SO\s*CAL\s*GAS|SOUTHERN\s*CALIFORNIA\s*GAS/, category: "gas", provider: "SoCalGas", confidence: 0.9 },
  { re: /ATMOS\s*ENERGY/, category: "gas", provider: "Atmos Energy", confidence: 0.9 },
  { re: /PIEDMONT\s*NATURAL\s*GAS|WASHINGTON\s*GAS|NICOR\s*GAS|COLUMBIA\s*GAS|SPIRE\s*(ENERGY|GAS)?|PEOPLES\s*GAS|NATURAL\s*GAS/, category: "gas", provider: "Gas utility", confidence: 0.85 },
  // --- electricity (many also bill gas; counted as energy)
  { re: /CON\s*ED|CONSOLIDATED\s*EDISON/, category: "energy", provider: "Con Edison", confidence: 0.9 },
  { re: /PG&?E|PACIFIC\s*GAS/, category: "energy", provider: "PG&E", confidence: 0.9 },
  { re: /SOUTHERN\s*CALIFORNIA\s*EDISON|\bSCE\b/, category: "energy", provider: "Southern California Edison", confidence: 0.85 },
  { re: /DUKE\s*ENERGY/, category: "energy", provider: "Duke Energy", confidence: 0.9 },
  { re: /DOMINION\s*ENERGY/, category: "energy", provider: "Dominion Energy", confidence: 0.9 },
  { re: /\bFPL\b|FLORIDA\s*POWER/, category: "energy", provider: "FPL", confidence: 0.9 },
  { re: /\bCOMED\b|COMMONWEALTH\s*EDISON/, category: "energy", provider: "ComEd", confidence: 0.9 },
  { re: /PSE&?G/, category: "energy", provider: "PSE&G", confidence: 0.9 },
  { re: /NATIONAL\s*GRID/, category: "energy", provider: "National Grid", confidence: 0.85 },
  { re: /XCEL\s*ENERGY|GEORGIA\s*POWER|ENTERGY|EVERSOURCE|\bTXU\b|RELIANT\s*ENERGY|\bDTE\b|CONSUMERS\s*ENERGY|AMEREN/, category: "energy", provider: "Electric utility", confidence: 0.85 },
  // --- insurance (detected and shown, but not matched to offers in v1: see match.ts)
  { re: /\bGEICO\b/, category: "insurance", provider: "GEICO", confidence: 0.9, kind: "auto" },
  { re: /PROGRESSIVE/, category: "insurance", provider: "Progressive", confidence: 0.85, kind: "auto" },
  { re: /STATE\s*FARM/, category: "insurance", provider: "State Farm", confidence: 0.85 },
  { re: /ALLSTATE/, category: "insurance", provider: "Allstate", confidence: 0.85 },
  { re: /LIBERTY\s*MUTUAL/, category: "insurance", provider: "Liberty Mutual", confidence: 0.85 },
  { re: /NATIONWIDE/, category: "insurance", provider: "Nationwide", confidence: 0.8 },
  { re: /FARMERS\s*INS/, category: "insurance", provider: "Farmers", confidence: 0.85 },
  { re: /USAA\s*(P&?C|INS|PROP)/, category: "insurance", provider: "USAA", confidence: 0.85 },
  { re: /TRAVELERS\s*(INS|PERSONAL)?/, category: "insurance", provider: "Travelers", confidence: 0.75 },
  { re: /LEMONADE/, category: "insurance", provider: "Lemonade", confidence: 0.85, kind: "renters" },
  { re: /\bROOT\s*INS/, category: "insurance", provider: "Root", confidence: 0.85, kind: "auto" },
  // --- streaming and TV
  { re: /NETFLIX/, category: "streaming", provider: "Netflix", confidence: 0.95 },
  { re: /\bHULU\b/, category: "streaming", provider: "Hulu", confidence: 0.95 },
  { re: /DISNEY\s*(\+|PLUS)/, category: "streaming", provider: "Disney+", confidence: 0.95 },
  { re: /\bHBO\s*MAX\b|\bMAX\.COM\b|WBD\s*MAX/, category: "streaming", provider: "Max", confidence: 0.9 },
  { re: /PEACOCK/, category: "streaming", provider: "Peacock", confidence: 0.9 },
  { re: /PARAMOUNT\s*(\+|PLUS)/, category: "streaming", provider: "Paramount+", confidence: 0.95 },
  { re: /SLING\s*TV|\bSLING\.COM/, category: "streaming", provider: "Sling TV", confidence: 0.9 },
  { re: /DIRECTV|DIRECT\s*TV/, category: "streaming", provider: "DIRECTV", confidence: 0.85 },
  { re: /FUBO/, category: "streaming", provider: "Fubo", confidence: 0.9 },
  { re: /SPOTIFY/, category: "streaming", provider: "Spotify", confidence: 0.9 },
];

/** Typical monthly cost per category (USD). Outside it → confidence × 0.6. */
export const TYPICAL_MONTHLY: Record<BillCategory, [number, number]> = {
  internet: [20, 300],
  mobile: [10, 400],
  energy: [20, 1000],
  gas: [10, 500],
  insurance: [20, 1000],
  streaming: [3, 150],
};

export type RuleMatch = { category: BillCategory; provider: string; confidence: number; kind: InsuranceKind | null };

export function classifyMerchant(merchant: string, description = ""): RuleMatch | null {
  const text = `${merchant} ${description}`.toUpperCase();
  for (const r of BILL_RULES) if (r.re.test(text)) return { category: r.category, provider: r.provider, confidence: r.confidence, kind: r.kind ?? null };
  return null;
}

export type Bill = {
  category: BillCategory;
  provider: string;
  merchant: string;
  merchantKey: string;
  monthlyCost: number;
  confidence: number;
  kind: InsuranceKind | null;
  lastChargedOn: string;
  occurrences: number;
};

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

function confidenceFor(m: RuleMatch, monthly: number, metered: boolean, occurrences: number): number {
  const [lo, hi] = TYPICAL_MONTHLY[m.category];
  let c = m.confidence;
  if (monthly < lo || monthly > hi) c *= 0.6;
  if (metered) c *= 0.85;
  if (occurrences >= 4) c = Math.min(1, c + 0.05);
  return round2(clamp01(c));
}

/** Bills seen within this many days of today. Older ones were probably cancelled. */
const RECENT_DAYS = 75;
/** The metered fallback looks at this many days of history. */
const METERED_WINDOW_DAYS = 120;

/**
 * Switchable bills from a user's transactions in one currency.
 * `recurring` may be passed in when the caller already ran detectRecurring.
 */
export function detectBills(opts: { txns: readonly Txn[]; currency: string; today: string; recurring?: Recurring[] }): Bill[] {
  const txns = usable(opts.txns, opts.currency);
  const recurring = opts.recurring ?? detectRecurring(txns, opts.currency, opts.today);
  const out = new Map<string, Bill>();

  for (const r of recurring) {
    if (!r.active || r.cadence === "weekly") continue;
    const last = r.charges[r.charges.length - 1];
    const m = classifyMerchant(r.merchant, last?.descriptionRaw ?? "");
    if (!m || daysBetween(r.lastChargedOn, opts.today) > (r.cadence === "yearly" ? 400 : RECENT_DAYS)) continue;
    out.set(r.merchantKey, {
      category: m.category,
      provider: m.provider,
      merchant: r.merchant,
      merchantKey: r.merchantKey,
      monthlyCost: round2(r.monthlyAmount),
      confidence: confidenceFor(m, r.monthlyAmount, false, r.occurrences),
      kind: m.kind,
      lastChargedOn: r.lastChargedOn,
      occurrences: r.occurrences,
    });
  }

  // Metered fallback: a rule-matched merchant charged in ≥ 2 different months lately.
  const from = addDays(opts.today, -METERED_WINDOW_DAYS);
  const byMerchant = new Map<string, Txn[]>();
  for (const t of txns) {
    if (!isSpendDebit(t) || t.postedOn < from || t.postedOn > opts.today) continue;
    const k = merchantKey(t.merchant);
    if (out.has(k)) continue;
    byMerchant.set(k, [...(byMerchant.get(k) ?? []), t]);
  }
  for (const [k, list] of byMerchant) {
    const sorted = [...list].sort((a, b) => a.postedOn.localeCompare(b.postedOn));
    const last = sorted[sorted.length - 1];
    const m = classifyMerchant(last.merchant, last.descriptionRaw);
    if (!m || daysBetween(last.postedOn, opts.today) > RECENT_DAYS) continue;
    const perMonth = new Map<string, number>();
    for (const t of sorted) perMonth.set(monthOf(t.postedOn), (perMonth.get(monthOf(t.postedOn)) ?? 0) + t.amount);
    if (perMonth.size < 2) continue;
    // Typical month = median of the last 3 months that had a charge.
    const monthly = round2(median([...perMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-3).map(([, v]) => v)));
    out.set(k, {
      category: m.category,
      provider: m.provider,
      merchant: last.merchant,
      merchantKey: k,
      monthlyCost: monthly,
      confidence: confidenceFor(m, monthly, true, sorted.length),
      kind: m.kind,
      lastChargedOn: last.postedOn,
      occurrences: sorted.length,
    });
  }

  return [...out.values()].sort((a, b) => b.monthlyCost - a.monthlyCost || a.merchant.localeCompare(b.merchant));
}

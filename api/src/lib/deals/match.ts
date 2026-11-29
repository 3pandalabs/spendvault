// Better deals, step 2: cheaper offers for each detected bill. Pure (no env/db).
//
// Ranking is by the USER's savings only (then price, then name). Commission,
// network and whether an offer has an affiliate link are never sort keys;
// test/deals/match.test.ts asserts it.
//
// Insurance bills are detected and listed but never matched in v1: US states
// restrict insurer recommendations by unlicensed parties (see
// ideas/spendvault-better-deals.md, Legal). Insurance waits for counsel.

import { round2 } from "../insights/util.js";
import type { Bill, BillCategory } from "./bills.js";

export const MATCHABLE: ReadonlySet<BillCategory> = new Set(["internet", "mobile", "energy", "gas", "streaming"]);
/** Offers shown per bill. */
export const MAX_DEALS_PER_BILL = 3;
export const DEFAULT_MIN_MONTHLY_SAVINGS = 5;

export type Offer = {
  id: string;
  category: string;
  provider: string;
  plan: string;
  monthlyPrice: number;
  currency: string;
  /** null = nationwide. Entries are 5-digit ZIPs or 3-digit prefixes. */
  zips: string[] | null;
  active: boolean;
  priceAsOf: string;
  notes: string | null;
  /** Carried through for the redirect only; never used for ranking. */
  affiliateUrl?: string | null;
  network?: string;
};

export type Deal = {
  offerId: string;
  provider: string;
  plan: string;
  monthlyPrice: number;
  monthlySavings: number;
  yearlySavings: number;
  priceAsOf: string;
  notes: string | null;
  nationwide: boolean;
};

export type BillDeals = Bill & { matchable: boolean; deals: Deal[] };

export const isValidZip = (z: string) => /^\d{5}$/.test(z);

/** Does an offer cover this user? No ZIP → nationwide offers only. */
export function covers(offer: Pick<Offer, "zips">, zip: string | null): boolean {
  if (offer.zips === null || offer.zips.length === 0) return true;
  if (!zip) return false;
  return offer.zips.some((z) => (z.length === 5 ? z === zip : zip.startsWith(z)));
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** "Visible" offer vs a "Visible" bill: same provider, not a switch. */
const sameProvider = (a: string, b: string) => {
  const x = norm(a);
  const y = norm(b);
  return x === y || (x.length >= 4 && y.includes(x)) || (y.length >= 4 && x.includes(y));
};

export function matchDeals(opts: {
  bills: readonly Bill[];
  offers: readonly Offer[];
  currency: string;
  zip: string | null;
  dismissed?: ReadonlySet<string>;
  minMonthlySavings?: number;
}): BillDeals[] {
  const min = opts.minMonthlySavings ?? DEFAULT_MIN_MONTHLY_SAVINGS;
  const zip = opts.zip && isValidZip(opts.zip) ? opts.zip : null;
  return opts.bills.map((bill) => {
    const matchable = MATCHABLE.has(bill.category);
    if (!matchable) return { ...bill, matchable, deals: [] };
    const deals = opts.offers
      .filter(
        (o) =>
          o.active &&
          o.category === bill.category &&
          o.currency === opts.currency &&
          !opts.dismissed?.has(o.id) &&
          !sameProvider(o.provider, bill.provider) &&
          !sameProvider(o.provider, bill.merchant) &&
          covers(o, zip),
      )
      .map((o): Deal => {
        const monthlySavings = round2(bill.monthlyCost - o.monthlyPrice);
        return {
          offerId: o.id,
          provider: o.provider,
          plan: o.plan,
          monthlyPrice: round2(o.monthlyPrice),
          monthlySavings,
          yearlySavings: round2(monthlySavings * 12),
          priceAsOf: o.priceAsOf,
          notes: o.notes,
          nationwide: o.zips === null || o.zips.length === 0,
        };
      })
      .filter((d) => d.monthlySavings >= min)
      .sort((a, b) => b.monthlySavings - a.monthlySavings || a.monthlyPrice - b.monthlyPrice || a.provider.localeCompare(b.provider) || a.plan.localeCompare(b.plan))
      .slice(0, MAX_DEALS_PER_BILL);
    return { ...bill, matchable, deals };
  });
}

/** Headline: best deal per bill, summed. */
export function totalSavings(items: readonly BillDeals[]): { monthly: number; yearly: number; billsWithDeals: number } {
  const best = items.filter((b) => b.deals.length > 0).map((b) => b.deals[0].monthlySavings);
  const monthly = round2(best.reduce((s, x) => s + x, 0));
  return { monthly, yearly: round2(monthly * 12), billsWithDeals: best.length };
}

/** DEALS_ENABLED value → on/off. Only "on" / "true" / "1" switch it on; unset = off. */
export const dealsFlag = (v: string | undefined | null): boolean => ["on", "true", "1"].includes((v ?? "").trim().toLowerCase());

/**
 * Where /go/deal sends the browser: the affiliate URL (with {click_id} replaced
 * by the random click id, the only value a partner ever gets) or the plain
 * provider page. Only https URLs are allowed.
 */
export function outboundUrl(offer: { affiliateUrl: string | null; providerUrl: string }, clickId: string): string {
  const raw = offer.affiliateUrl ? offer.affiliateUrl.replaceAll("{click_id}", encodeURIComponent(clickId)) : offer.providerUrl;
  const u = new URL(raw);
  if (u.protocol !== "https:") throw new Error("offer url must be https");
  return u.toString();
}

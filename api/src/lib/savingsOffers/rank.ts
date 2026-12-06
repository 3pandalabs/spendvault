// Savings offers (0028): which offers a user sees and in what order. Pure (no env/db).
//
// Ranked by APY ONLY. `network`, `affiliateUrl` and `disclosure` (what we might
// earn) must never change the order; test/savingsOffers asserts it.

export const SAVINGS_KINDS = ["hysa", "money_market", "cd"] as const;
export type SavingsKind = (typeof SAVINGS_KINDS)[number];
export const SAVINGS_INSURERS = ["fdic", "ncua"] as const;
export const SAVINGS_NETWORKS = ["impact", "awin", "cj", "engine", "raisin", "direct", "none"] as const;

/** An offer older than this (apyAsOf before today − N days) is hidden from users. */
export const SAVINGS_MAX_AGE_DAYS = 30;

export type SavingsOffer = {
  id: string;
  slug: string;
  kind: SavingsKind;
  provider: string;
  product: string;
  apy: number;
  apyAsOf: string;
  minDeposit: number;
  monthlyFee: number;
  currency: string;
  insured: boolean;
  insurer: "fdic" | "ncua" | null;
  termMonths: number | null;
  providerUrl: string;
  affiliateUrl: string | null;
  network: string;
  disclosure: boolean;
  active: boolean;
  notes: string | null;
  updatedAt: string;
};

/** YYYY-MM-DD minus n days (UTC calendar math). */
export function minusDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

/** Active, fresh (apyAsOf ≥ today − maxAgeDays, not in the future), optionally one kind; best APY first. */
export function rankSavingsOffers<T extends Pick<SavingsOffer, "kind" | "provider" | "slug" | "apy" | "apyAsOf" | "minDeposit" | "active">>(
  offers: T[],
  opts: { today: string; kind?: SavingsKind; maxAgeDays?: number },
): T[] {
  const oldest = minusDays(opts.today, opts.maxAgeDays ?? SAVINGS_MAX_AGE_DAYS);
  return offers
    .filter((o) => o.active && o.apyAsOf >= oldest && o.apyAsOf <= opts.today && (!opts.kind || o.kind === opts.kind))
    .sort((a, b) => b.apy - a.apy || a.minDeposit - b.minDeposit || a.provider.localeCompare(b.provider) || a.slug.localeCompare(b.slug));
}

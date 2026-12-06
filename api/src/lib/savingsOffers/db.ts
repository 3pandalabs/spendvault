// Savings offers (0028): the Postgres side of routes/savingsOffers.ts. Not pure.
import { asc } from "drizzle-orm";
import { db } from "../../db/index.js";
import { savingsOffers } from "../../db/schema.js";
import { num } from "../money.js";
import type { SavingsKind, SavingsOffer } from "./rank.js";

export type SavingsOfferInput = {
  slug: string;
  kind: SavingsKind;
  provider: string;
  product: string;
  apy: number;
  apyAsOf: string;
  minDeposit: number;
  monthlyFee: number;
  insurer: "fdic" | "ncua" | null;
  termMonths: number | null;
  providerUrl: string;
  affiliateUrl: string | null;
  network: string;
  disclosure: boolean;
  active: boolean;
  notes: string | null;
};

export type SavingsOffersStore = {
  offers(): Promise<SavingsOffer[]>;
  upsert(input: SavingsOfferInput): Promise<SavingsOffer>;
};

type Row = typeof savingsOffers.$inferSelect;
const view = (r: Row): SavingsOffer => {
  const insurer = r.insurer === "fdic" || r.insurer === "ncua" ? r.insurer : null;
  return {
    id: r.id,
    slug: r.slug,
    kind: r.kind as SavingsKind,
    provider: r.provider,
    product: r.product,
    apy: num(r.apy),
    apyAsOf: r.apyAsOf,
    minDeposit: num(r.minDeposit),
    monthlyFee: num(r.monthlyFee),
    currency: r.currency,
    insured: insurer !== null,
    insurer,
    termMonths: r.termMonths ?? null,
    providerUrl: r.providerUrl,
    affiliateUrl: r.affiliateUrl ?? null,
    network: r.network,
    disclosure: r.disclosure,
    active: r.active,
    notes: r.notes ?? null,
    updatedAt: r.updatedAt.toISOString(),
  };
};

export const dbSavingsOffersStore: SavingsOffersStore = {
  async offers() {
    const rows = await db.select().from(savingsOffers).orderBy(asc(savingsOffers.slug));
    return rows.map(view);
  },
  async upsert(i) {
    const values = {
      ...i,
      apy: i.apy.toFixed(3),
      minDeposit: i.minDeposit.toFixed(2),
      monthlyFee: i.monthlyFee.toFixed(2),
      updatedAt: new Date(),
    };
    const [r] = await db.insert(savingsOffers).values(values).onConflictDoUpdate({ target: savingsOffers.slug, set: values }).returning();
    return view(r);
  },
};

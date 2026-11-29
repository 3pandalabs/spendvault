// Better deals: the Postgres side of routes/deals.ts (DealsStore). Not pure.
import { and, asc, eq, isNull } from "drizzle-orm";
import { db } from "../../db/index.js";
import { dealClicks, dealDismissals, dealOffers, users } from "../../db/schema.js";
import { loadTxns } from "../insights/load.js";
import { num } from "../money.js";
import { todayFor } from "../userTime.js";
import type { Txn } from "../insights/util.js";
import type { Offer } from "./match.js";

export type OfferRow = Offer & { slug: string; providerUrl: string; affiliateUrl: string | null; network: string; disclosure: boolean; updatedAt: string };

export type OfferInput = {
  slug: string;
  category: string;
  provider: string;
  plan: string;
  monthlyPrice: number;
  currency: string;
  zips: string[] | null;
  providerUrl: string;
  affiliateUrl: string | null;
  network: string;
  disclosure: boolean;
  active: boolean;
  priceAsOf: string;
  notes: string | null;
};

export type DealsStore = {
  userSettings(userId: string): Promise<{ currency: string; zip: string | null; hidden: boolean; today: string } | null>;
  loadTxns(userId: string, currency: string, from: string): Promise<Txn[]>;
  offers(opts: { activeOnly: boolean }): Promise<OfferRow[]>;
  dismissed(userId: string): Promise<Set<string>>;
  /** false when the offer doesn't exist. */
  dismiss(userId: string, offerId: string): Promise<boolean>;
  restoreDismissed(userId: string): Promise<void>;
  /** Active offers only; null otherwise. */
  offerForRedirect(offerId: string): Promise<{ affiliateUrl: string | null; providerUrl: string } | null>;
  logClick(clickId: string, offerId: string, userId: string): Promise<void>;
  upsertOffer(input: OfferInput): Promise<OfferRow>;
};

type Row = typeof dealOffers.$inferSelect;
const view = (r: Row): OfferRow => ({
  id: r.id,
  slug: r.slug,
  category: r.category,
  provider: r.provider,
  plan: r.plan,
  monthlyPrice: num(r.monthlyPrice),
  currency: r.currency,
  zips: r.zips ?? null,
  providerUrl: r.providerUrl,
  affiliateUrl: r.affiliateUrl ?? null,
  network: r.network,
  disclosure: r.disclosure,
  active: r.active,
  priceAsOf: r.priceAsOf,
  notes: r.notes ?? null,
  updatedAt: r.updatedAt.toISOString(),
});

export const dbDealsStore: DealsStore = {
  async userSettings(userId) {
    const [u] = await db
      .select({ baseCurrency: users.baseCurrency, timezone: users.timezone, dealsZip: users.dealsZip, dealsHidden: users.dealsHidden })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    return u ? { currency: u.baseCurrency, zip: u.dealsZip ?? null, hidden: u.dealsHidden, today: todayFor(u) } : null;
  },
  loadTxns: (userId, currency, from) => loadTxns(userId, currency, from),
  async offers({ activeOnly }) {
    const rows = await db
      .select()
      .from(dealOffers)
      .where(activeOnly ? eq(dealOffers.active, true) : undefined)
      .orderBy(asc(dealOffers.category), asc(dealOffers.monthlyPrice), asc(dealOffers.slug));
    return rows.map(view);
  },
  async dismissed(userId) {
    const rows = await db.select({ offerId: dealDismissals.offerId }).from(dealDismissals).where(eq(dealDismissals.userId, userId));
    return new Set(rows.map((r) => r.offerId));
  },
  async dismiss(userId, offerId) {
    const [o] = await db.select({ id: dealOffers.id }).from(dealOffers).where(eq(dealOffers.id, offerId)).limit(1);
    if (!o) return false;
    await db.insert(dealDismissals).values({ userId, offerId }).onConflictDoNothing();
    return true;
  },
  async restoreDismissed(userId) {
    await db.delete(dealDismissals).where(eq(dealDismissals.userId, userId));
  },
  async offerForRedirect(offerId) {
    const [o] = await db
      .select({ affiliateUrl: dealOffers.affiliateUrl, providerUrl: dealOffers.providerUrl })
      .from(dealOffers)
      .where(and(eq(dealOffers.id, offerId), eq(dealOffers.active, true)))
      .limit(1);
    return o ? { affiliateUrl: o.affiliateUrl ?? null, providerUrl: o.providerUrl } : null;
  },
  async logClick(clickId, offerId, userId) {
    await db.insert(dealClicks).values({ id: clickId, offerId, userId });
  },
  async upsertOffer(i) {
    const values = { ...i, monthlyPrice: i.monthlyPrice.toFixed(2), updatedAt: new Date() };
    const [r] = await db
      .insert(dealOffers)
      .values(values)
      .onConflictDoUpdate({ target: dealOffers.slug, set: values })
      .returning();
    return view(r);
  },
};

// DB side of card rewards (0025). The math is pure in insights/cardRewards.ts.
// Every read is scoped to the caller; only their own credit_card accounts count.
import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { accounts, cardRewardProfiles } from "../db/schema.js";
import { suggestCatalogKey, type RewardUnit } from "./insights/cardCatalog.js";
import { computeCardRewards, resolveProfile, REWARDS_WINDOW_DAYS, type RewardCardInput, type StoredProfile } from "./insights/cardRewards.js";
import { accountLabel, loadTxns } from "./insights/load.js";
import { addDays } from "./insights/util.js";
import { num, toNum } from "./money.js";

export function storedProfile(r: typeof cardRewardProfiles.$inferSelect): StoredProfile {
  return {
    accountId: r.accountId,
    catalogKey: r.catalogKey,
    rewardUnit: (r.rewardUnit === "points" ? "points" : "cashback") as RewardUnit,
    baseRate: num(r.baseRate),
    categoryRates: Object.fromEntries(Object.entries(r.categoryRates ?? {}).map(([k, v]) => [k, Number(v)])),
    pointValueCents: num(r.pointValueCents) || 1,
    annualFee: toNum(r.annualFee),
  };
}

/** The caller's credit cards with their (resolved) reward profiles. */
export async function loadRewardCards(userId: string): Promise<RewardCardInput[]> {
  const [cards, profiles] = await Promise.all([
    db.select().from(accounts).where(and(eq(accounts.userId, userId), eq(accounts.kind, "credit_card"))),
    db.select().from(cardRewardProfiles).where(eq(cardRewardProfiles.userId, userId)),
  ]);
  const byAccount = new Map(profiles.map((p) => [p.accountId, p]));
  return cards
    .map((a) => {
      const p = byAccount.get(a.id);
      return {
        accountId: a.id,
        label: accountLabel(a),
        institutionKey: a.institution === "unknown" ? null : a.institution,
        profile: p ? resolveProfile(storedProfile(p)) : null,
        suggestedCatalogKey: suggestCatalogKey({ institution: a.institution, label: a.label, institutionName: a.institutionName }),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

export async function cardRewardsFor(userId: string, currency: string, today: string, includeMissed: boolean) {
  const cards = await loadRewardCards(userId);
  // loadTxns: posted (pending = false), non-superseded, base currency only.
  const txns = cards.length ? await loadTxns(userId, currency, addDays(today, -REWARDS_WINDOW_DAYS)) : [];
  return computeCardRewards({ cards, txns, currency, today, includeMissed });
}

// Card rewards step 1 (0025): what the user's OWN credit cards earn on their
// spending, which of their cards earns most per category, and what they missed
// by using a lower-earning card. Pure (no env/db): routes/cardRewards.ts loads.
//
// Never names, links or recommends a card the user doesn't hold. The one "new
// card" figure is the generic flat-2% example (FLAT_EXAMPLE_PCT), no brand.
// Every number is an estimate from the user's chosen rates (catalog rates are
// simplified, see cardCatalog.ts).

import { CATEGORY_KEYS, NON_SPEND, type Category } from "../categories.js";
import { CARD_CATALOG_AS_OF, catalogCard, type MerchantRate, type RewardUnit } from "./cardCatalog.js";
import type { Tip } from "./savings.js";
import { addDays, categoryLabel, formatMoney, isSpendDebit, round2, threshold, usable, type Txn } from "./util.js";

export const REWARDS_WINDOW_DAYS = 90;
export const REWARDS_MONTHS = 3;
/** The generic "a flat 2% cash-back card" example. Not a product, not a quote. */
export const FLAT_EXAMPLE_PCT = 2;
/** Missed-reward Savings tips start at ₹80 / $2 a month. */
export const MISSED_TIP_MIN_INR = 80;

/** Card purchases in these categories never earn (cash advances, fees, plus NON_SPEND). */
const NO_REWARD: ReadonlySet<string> = new Set<string>([...NON_SPEND, "cash", "fees_charges"]);
export const REWARD_CATEGORIES: readonly Category[] = CATEGORY_KEYS.filter((c) => !NO_REWARD.has(c));
export const isRewardCategory = (c: string): c is Category => (REWARD_CATEGORIES as readonly string[]).includes(c);

/** What's stored in card_reward_profiles (numbers already parsed). */
export type StoredProfile = {
  accountId: string;
  catalogKey: string | null;
  rewardUnit: RewardUnit;
  baseRate: number;
  categoryRates: Record<string, number>;
  pointValueCents: number;
  annualFee: number | null;
};

export type RewardProfile = {
  accountId: string;
  catalogKey: string | null;
  name: string;
  rewardUnit: RewardUnit;
  baseRate: number;
  categoryRates: Partial<Record<Category, number>>;
  merchantRates: MerchantRate[];
  pointValueCents: number;
  annualFee: number | null;
  notes: string[];
  asOf: string | null;
};

/** A catalog profile follows the catalog's CURRENT rates; the stored snapshot is the fallback if the key is retired. */
export function resolveProfile(p: StoredProfile): RewardProfile {
  const c = catalogCard(p.catalogKey);
  const own = (rates: Record<string, number>) =>
    Object.fromEntries(Object.entries(rates).filter(([k, v]) => isRewardCategory(k) && Number.isFinite(v))) as Partial<Record<Category, number>>;
  if (c) {
    return {
      accountId: p.accountId,
      catalogKey: c.key,
      name: c.name,
      rewardUnit: c.rewardUnit,
      baseRate: c.baseRate,
      categoryRates: own(c.categoryRates as Record<string, number>),
      merchantRates: c.merchantRates,
      pointValueCents: c.rewardUnit === "cashback" ? 1 : p.pointValueCents,
      annualFee: p.annualFee,
      notes: c.notes,
      asOf: CARD_CATALOG_AS_OF,
    };
  }
  return {
    accountId: p.accountId,
    catalogKey: null,
    name: "Custom rates",
    rewardUnit: p.rewardUnit,
    baseRate: p.baseRate,
    categoryRates: own(p.categoryRates),
    merchantRates: [],
    pointValueCents: p.rewardUnit === "cashback" ? 1 : p.pointValueCents,
    annualFee: p.annualFee,
    notes: [],
    asOf: null,
  };
}

/** JSON view (merchant patterns stay server-side). */
export const profileView = (p: RewardProfile) => ({ ...p, merchantRates: p.merchantRates.map((m) => ({ label: m.label, rate: m.rate })) });

/** Return on $1 in a category (a fraction: 0.03 = 3%), ignoring merchant bonuses. */
export function categoryReturn(p: RewardProfile, category: string): number {
  if (!isRewardCategory(category)) return 0;
  return ((p.categoryRates[category] ?? p.baseRate) * p.pointValueCents) / 100;
}

/** Return on one purchase: the best of its merchant bonus, category rate and base rate. */
export function purchaseReturn(p: RewardProfile, t: Pick<Txn, "category" | "merchant" | "descriptionRaw">): number {
  if (!isRewardCategory(t.category)) return 0;
  const text = `${t.merchant} ${t.descriptionRaw}`;
  const merchant = p.merchantRates.filter((m) => m.pattern.test(text)).reduce((mx, m) => Math.max(mx, m.rate), 0);
  const rate = Math.max(merchant, p.categoryRates[t.category] ?? p.baseRate);
  return (rate * p.pointValueCents) / 100;
}

export type RewardCardInput = {
  accountId: string;
  label: string;
  institutionKey: string | null;
  profile: RewardProfile | null;
  suggestedCatalogKey: string | null;
};

export type MissedItem = {
  category: string;
  label: string;
  fromAccountId: string;
  fromLabel: string;
  toAccountId: string;
  toLabel: string;
  spend: number;
  earned: number;
  couldEarn: number;
  fromPct: number;
  toPct: number;
  missed: number;
  monthlyMissed: number;
};
export type Missed = { monthly: number; total: number; items: MissedItem[] };

export type CardRewardsResult = {
  asOf: string;
  currency: string;
  windowDays: number;
  windowFrom: string;
  months: number;
  cards: Array<{
    accountId: string;
    label: string;
    institutionKey: string | null;
    profile: ReturnType<typeof profileView> | null;
    suggestedCatalogKey: string | null;
    spend: number;
    monthlySpend: number;
    monthlyRewards: number | null;
    effectivePct: number | null;
    annualRewards: number | null;
    annualFee: number | null;
    annualNet: number | null;
  }>;
  bestByCategory: Array<{ category: string; label: string; accountId: string; cardLabel: string; ratePct: number; tie: boolean; monthlySpend: number }>;
  missed: Missed | null;
  missedLocked: boolean;
  flatExample: { ratePct: number; monthly: number; currentMonthly: number; difference: number } | null;
  note: string;
};

const pct = (fraction: number) => Math.round(fraction * 10_000) / 100; // 0.015 → 1.5

/** Pick the better card at an equal return: lower annual fee, then label. */
function better<T extends { card: RewardCardInput & { profile: RewardProfile } }>(a: T, b: T): number {
  return (a.card.profile.annualFee ?? 0) - (b.card.profile.annualFee ?? 0) || a.card.label.localeCompare(b.card.label);
}

export function computeCardRewards(opts: {
  cards: readonly RewardCardInput[];
  txns: readonly Txn[];
  currency: string;
  today: string;
  /** false = Plus `card_rewards_history` missing: missed stays null and missedLocked true. */
  includeMissed: boolean;
}): CardRewardsResult {
  const { currency, today } = opts;
  const windowFrom = addDays(today, -(REWARDS_WINDOW_DAYS - 1));
  const byId = new Map(opts.cards.map((c) => [c.accountId, c]));
  const spendTxns = usable(opts.txns, currency).filter(
    (t) => t.accountId && byId.has(t.accountId) && isSpendDebit(t) && isRewardCategory(t.category) && t.postedOn >= windowFrom && t.postedOn <= today,
  );
  const profiled = opts.cards.filter((c): c is RewardCardInput & { profile: RewardProfile } => c.profile !== null);
  const months = REWARDS_MONTHS;

  // ---- per card
  const cards = opts.cards.map((c) => {
    const mine = spendTxns.filter((t) => t.accountId === c.accountId);
    const spend = mine.reduce((s, t) => s + t.amount, 0);
    const earned = c.profile ? mine.reduce((s, t) => s + t.amount * purchaseReturn(c.profile!, t), 0) : null;
    const monthlyRewards = earned === null ? null : round2(earned / months);
    const annualRewards = earned === null ? null : round2((earned / months) * 12);
    const annualFee = c.profile?.annualFee ?? null;
    return {
      accountId: c.accountId,
      label: c.label,
      institutionKey: c.institutionKey,
      profile: c.profile ? profileView(c.profile) : null,
      suggestedCatalogKey: c.profile ? null : c.suggestedCatalogKey,
      spend: round2(spend),
      monthlySpend: round2(spend / months),
      monthlyRewards,
      effectivePct: earned !== null && spend > 0 ? pct(earned / spend) : null,
      annualRewards,
      annualFee,
      annualNet: annualRewards === null ? null : round2(annualRewards - (annualFee ?? 0)),
    };
  });

  // ---- best own card per category (category rates; merchant bonuses only show up in `missed`)
  const catSpend = new Map<string, number>();
  for (const t of spendTxns) catSpend.set(t.category, (catSpend.get(t.category) ?? 0) + t.amount);
  const bestByCategory =
    profiled.length === 0
      ? []
      : REWARD_CATEGORIES.map((cat) => {
          const rated = profiled.map((card) => ({ card, r: categoryReturn(card.profile, cat) }));
          const top = Math.max(...rated.map((x) => x.r));
          const winners = rated.filter((x) => Math.abs(x.r - top) < 1e-9).sort(better);
          const w = winners[0];
          return {
            category: cat,
            label: categoryLabel(cat),
            accountId: w.card.accountId,
            cardLabel: w.card.label,
            ratePct: pct(top),
            tie: profiled.length > 1 && winners.length === profiled.length,
            monthlySpend: round2((catSpend.get(cat) ?? 0) / months),
          };
        }).sort((a, b) => b.monthlySpend - a.monthlySpend || a.label.localeCompare(b.label));

  // ---- missed rewards (≥ 2 profiled cards): purchases another own card would have earned more on
  let missed: Missed | null = null;
  if (opts.includeMissed) {
    const groups = new Map<string, MissedItem>();
    if (profiled.length >= 2) {
      for (const t of spendTxns) {
        const from = byId.get(t.accountId!);
        if (!from?.profile) continue;
        const used = purchaseReturn(from.profile, t);
        const best = profiled.map((card) => ({ card, r: purchaseReturn(card.profile, t) })).sort((a, b) => b.r - a.r || better(a, b))[0];
        if (best.card.accountId === from.accountId || t.amount * (best.r - used) < 0.01) continue;
        const key = `${t.category}|${from.accountId}|${best.card.accountId}`;
        const g = groups.get(key) ?? {
          category: t.category,
          label: categoryLabel(t.category),
          fromAccountId: from.accountId,
          fromLabel: from.label,
          toAccountId: best.card.accountId,
          toLabel: best.card.label,
          spend: 0,
          earned: 0,
          couldEarn: 0,
          fromPct: 0,
          toPct: 0,
          missed: 0,
          monthlyMissed: 0,
        };
        g.spend += t.amount;
        g.earned += t.amount * used;
        g.couldEarn += t.amount * best.r;
        groups.set(key, g);
      }
    }
    const items = [...groups.values()]
      .map((g) => ({
        ...g,
        fromPct: pct(g.earned / g.spend),
        toPct: pct(g.couldEarn / g.spend),
        missed: round2(g.couldEarn - g.earned),
        monthlyMissed: round2((g.couldEarn - g.earned) / months),
        spend: round2(g.spend),
        earned: round2(g.earned),
        couldEarn: round2(g.couldEarn),
      }))
      .filter((g) => g.missed >= 0.01)
      .sort((a, b) => b.missed - a.missed || a.label.localeCompare(b.label) || a.fromLabel.localeCompare(b.fromLabel));
    const total = round2(items.reduce((s, i) => s + i.missed, 0));
    missed = { total, monthly: round2(total / months), items };
  }

  // ---- generic flat-2% example on the spending of the profiled cards
  let flatExample: CardRewardsResult["flatExample"] = null;
  if (profiled.length > 0) {
    const ids = new Set(profiled.map((c) => c.accountId));
    const onProfiled = spendTxns.filter((t) => ids.has(t.accountId!));
    const spend = onProfiled.reduce((s, t) => s + t.amount, 0);
    if (spend > 0) {
      const current = onProfiled.reduce((s, t) => s + t.amount * purchaseReturn(byId.get(t.accountId!)!.profile!, t), 0) / months;
      const monthly = (spend * FLAT_EXAMPLE_PCT) / 100 / months;
      flatExample = { ratePct: FLAT_EXAMPLE_PCT, monthly: round2(monthly), currentMonthly: round2(current), difference: round2(monthly - current) };
    }
  }

  return {
    asOf: CARD_CATALOG_AS_OF,
    currency,
    windowDays: REWARDS_WINDOW_DAYS,
    windowFrom,
    months,
    cards,
    bestByCategory,
    missed,
    missedLocked: !opts.includeMissed,
    flatExample,
    note: `Estimates from the rates you picked and your card spending in the last ${REWARDS_WINDOW_DAYS} days. Catalog rates as of ${CARD_CATALOG_AS_OF} are simplified: check your card's terms.`,
  };
}

/** Savings tips (kind "card") for missed rewards worth ≥ $2 (₹80) a month. */
export function missedRewardTips(missed: Missed | null, currency: string): Tip[] {
  if (!missed) return [];
  const fmt = (n: number) => formatMoney(n, currency);
  const min = threshold(MISSED_TIP_MIN_INR, currency);
  return missed.items
    .filter((i) => i.monthlyMissed >= min)
    .map((i) => {
      const cat = i.label.toLowerCase();
      return {
        id: `card_missed:${i.category}:${i.fromAccountId}:${i.toAccountId}`,
        kind: "card" as const,
        title: `${i.label} earns more on ${i.toLabel}`,
        body:
          `In the last ${REWARDS_WINDOW_DAYS} days, ${fmt(i.spend)} of ${cat} went on ${i.fromLabel}, which earns about ${i.fromPct}% there. ` +
          `Your ${i.toLabel} earns about ${i.toPct}% on it: about ${fmt(i.monthlyMissed)}/month more. Estimate from your card rates; check your card's terms.`,
        monthlySaving: i.monthlyMissed,
      };
    });
}

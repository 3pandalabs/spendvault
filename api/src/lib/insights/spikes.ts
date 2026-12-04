// Spike detection → alert candidates. Pure; the sweep persists them.
// Copy is plain English and specific. Thresholds are in rupees and scaled for
// USD by util.threshold (₹1,000 → $25).

import type { AlertKind } from "../../db/schema.js";
import { classifyFee, feeShort, isFee, type FeeType } from "./fees.js";
import { detectDuplicates } from "./fees.js";
import { budgetAlerts, type BudgetInput, type Rollover } from "./budgets.js";
import { detectRecurring, isSubscriptionLike, type Recurring } from "./recurring.js";
import { newSubscriptionAlerts } from "./subscriptions.js";
import {
  addDays,
  addMonths,
  categoryLabel,
  dayLabel,
  daysBetween,
  formatMoney,
  isSpendDebit,
  median,
  merchantKey,
  monthLabel,
  monthName,
  monthOf,
  monthStart,
  round2,
  scaledMad,
  spendEntries,
  sumBy,
  threshold,
  usable,
  type SpendEntry,
  type Txn,
} from "./util.js";

export type AlertCandidate = {
  kind: AlertKind;
  dedupeKey: string;
  title: string;
  body: string;
  category?: string;
  merchant?: string;
  amount?: number;
  baseline?: number;
  periodStart?: string;
  data?: Record<string, unknown>;
};

export type SpikeInput = {
  txns: readonly Txn[];
  currency: string;
  today: string; // YYYY-MM-DD, Asia/Kolkata
  /** Precomputed recurring charges (optional; computed from txns otherwise). */
  recurring?: Recurring[];
  /** Category budgets and the overall monthly budget (over_budget alerts). */
  budgets?: readonly BudgetInput[];
  monthlyBudget?: number | null;
  monthlyRollover?: Rollover;
  /** 0017 budget month start day (period.ts) for over-budget alerts; 1 / absent = calendar. */
  startDay?: number;
  /** Over-budget dedupe tag (`p` payday / `d<day>`), see budgetAlerts. */
  periodTag?: string | null;
};

/** Scheduled big payments: never a "daily spike" (rent day is not a surprise). */
const DAILY_EXCLUDED = new Set(["rent", "emi_loans", "insurance", "education"]);

export function detectSpikes(input: SpikeInput): AlertCandidate[] {
  const txns = usable(input.txns, input.currency);
  const recurring = input.recurring ?? detectRecurring(txns, input.currency, input.today);
  const ctx = { ...input, txns, recurring, entries: spendEntries(txns) };
  const largeNew = largeNewMerchants(ctx);
  // A day explained by one flagged new-merchant charge gets one alert, not two.
  const flagged = new Set(largeNew.map((a) => String(a.data?.transactionId)));
  const recDups = recurringDuplicateAlerts(ctx);
  const recDupIds = new Set(recDups.flatMap((a) => a.data?.transactionIds as string[]));
  return [
    ...categorySpikes(ctx),
    ...dailySpikes({ ...ctx, entries: ctx.entries.filter((e) => !flagged.has(e.txn.id)) }),
    ...largeNew,
    ...priceHikes(ctx),
    ...feeAlerts(ctx),
    ...annualFeeDueAlerts(ctx),
    // A double charge on a recurring merchant is a `duplicate_charge`, never also a `duplicate`.
    ...duplicateAlerts(ctx).filter((a) => !(a.data?.transactionIds as string[]).some((id) => recDupIds.has(id))),
    ...subscriptionPriceUps(ctx),
    ...recDups,
    ...newSubscriptionAlerts(ctx),
    ...budgetAlerts({ txns, currency: input.currency, today: input.today, budgets: input.budgets ?? [], monthlyBudget: input.monthlyBudget, monthlyRollover: input.monthlyRollover, startDay: input.startDay, periodTag: input.periodTag }),
  ];
}

type Ctx = { txns: Txn[]; currency: string; today: string; recurring: Recurring[]; entries: SpendEntry[] };

const pct = (cur: number, base: number) => Math.round(((cur - base) / base) * 100);

// ------------------------------------------------------------- annual_fee_due

/** Heads-up window: the fee's one-year mark is 7 to 45 days away. */
const ANNUAL_FEE_MIN_DAYS = 7;
const ANNUAL_FEE_MAX_DAYS = 45;

/**
 * An annual/membership fee charged about a year ago is likely due again soon.
 * One alert per account per expected month; skipped when that account already
 * shows a newer annual fee (the renewal posted, or the cycle moved).
 */
export function annualFeeDueAlerts(ctx: Pick<Ctx, "txns" | "currency" | "today">): AlertCandidate[] {
  const fees = ctx.txns.filter((t) => isFee(t) && classifyFee(t.descriptionRaw) === "annual_fee" && t.amount >= threshold(1000, ctx.currency));
  const out: AlertCandidate[] = [];
  for (const t of fees) {
    const expected = addDays(t.postedOn, 365);
    const daysLeft = daysBetween(ctx.today, expected);
    if (expected <= ctx.today || daysLeft < ANNUAL_FEE_MIN_DAYS || daysLeft > ANNUAL_FEE_MAX_DAYS) continue;
    if (fees.some((o) => o.accountId === t.accountId && o.postedOn > t.postedOn)) continue;
    const amt = formatMoney(t.amount, ctx.currency);
    out.push({
      kind: "annual_fee_due",
      dedupeKey: `annual_fee_due:${t.accountId}:${monthOf(expected)}`,
      title: `A ${amt} annual fee is likely due around ${dayLabel(expected, false)}`,
      body:
        `This card charged a ${amt} annual fee on ${dayLabel(t.postedOn)}, so the next one is likely around ${dayLabel(expected)}. ` +
        `If you want it waived, or want to move to a card with no annual fee, call the issuer before it posts.`,
      category: "fees_charges",
      amount: round2(t.amount),
      periodStart: expected,
      data: { accountId: t.accountId, transactionId: t.id },
    });
  }
  return out;
}

// ------------------------------------------------------------- category_spike

/**
 * For each of the latest two months with data (the latest alone would miss a
 * previous month whose statement arrives after the new month has started):
 * baseline = median of that category over the previous up-to-6 months in which
 * the user has ANY data (a month with no spend in the category counts as 0);
 * spread = scaled MAD, floored at 15% of the median. Flag when
 * current > median + 2.5×spread AND current − median ≥ ₹1,000, and the
 * category had spend in ≥ 2 of those prior months. The in-progress month is
 * NOT pro-rated: month-to-date must already beat the full-month threshold.
 */
export function categorySpikes(ctx: Ctx): AlertCandidate[] {
  const dataMonths = [...new Set(ctx.txns.map((t) => monthOf(t.postedOn)))].sort();
  const byCatMonth = sumBy(ctx.entries, (e) => `${e.category}|${monthOf(e.date)}`);
  const cats = [...new Set(ctx.entries.map((e) => e.category))];
  const out: AlertCandidate[] = [];
  for (const month of dataMonths.slice(-2)) {
    const priorMonths = dataMonths.filter((m) => m < month && m >= addMonths(month, -6)).slice(-6);
    if (priorMonths.length < 2) continue;
    const inProgress = month === monthOf(ctx.today);
    for (const cat of cats) {
      const current = Math.max(0, byCatMonth.get(`${cat}|${month}`) ?? 0);
      const prior = priorMonths.map((m) => Math.max(0, byCatMonth.get(`${cat}|${m}`) ?? 0));
      if (prior.filter((v) => v > 0).length < 2) continue;
      const base = median(prior);
      const spread = Math.max(scaledMad(prior), 0.15 * base);
      if (!(current > base + 2.5 * spread && current - base >= threshold(1000, ctx.currency))) continue;
      const label = categoryLabel(cat);
      const up = base > 0 ? `up ${pct(current, base)}%` : "well above normal";
      out.push({
        kind: "category_spike",
        dedupeKey: `category_spike:${cat}:${month}`,
        title: `${label} is ${up} in ${monthName(month)}`,
        body:
          `You've spent ${formatMoney(current, ctx.currency)} on ${label.toLowerCase()} in ${monthLabel(month)}` +
          `${inProgress ? " so far" : ""}, against a typical ${formatMoney(base, ctx.currency)} a month ` +
          `over the previous ${priorMonths.length} months.`,
        category: cat,
        amount: round2(current),
        baseline: round2(base),
        periodStart: monthStart(month),
        data: { priorMonths: priorMonths.length, inProgress },
      });
    }
  }
  return out;
}

// ------------------------------------------------------------- daily_spike

/**
 * A day in the last 14 whose spend > max(3 × median daily spend of the prior
 * 90 days, median + 4 × scaled MAD) and ≥ ₹2,000. Prior days are zero-filled
 * but only from the user's first transaction (no history ≠ zero spend), and
 * at least 30 prior days are required. Rent/EMI/insurance/education are left
 * out of daily totals: those are scheduled, not surprising.
 */
export function dailySpikes(ctx: Ctx): AlertCandidate[] {
  const entries = ctx.entries.filter((e) => !DAILY_EXCLUDED.has(e.category));
  if (ctx.txns.length === 0) return [];
  const firstDay = ctx.txns.reduce((m, t) => (t.postedOn < m ? t.postedOn : m), ctx.txns[0].postedOn);
  const byDay = sumBy(entries, (e) => e.date);
  const out: AlertCandidate[] = [];
  for (let back = 13; back >= 0; back--) {
    const day = addDays(ctx.today, -back);
    const total = byDay.get(day) ?? 0;
    if (total < threshold(2000, ctx.currency)) continue;
    const prior: number[] = [];
    for (let d = 1; d <= 90; d++) {
      const p = addDays(day, -d);
      if (p < firstDay) break;
      prior.push(Math.max(0, byDay.get(p) ?? 0));
    }
    if (prior.length < 30) continue;
    const base = median(prior);
    const limit = Math.max(3 * base, base + 4 * scaledMad(prior));
    if (total <= limit) continue;
    const top = [...sumBy(entries.filter((e) => e.date === day && e.amount > 0), (e) => e.merchant).entries()].sort((a, b) => b[1] - a[1])[0];
    const times = base > 0 ? ` — about ${Math.round(total / base)}× your usual ${formatMoney(base, ctx.currency)} a day` : "";
    out.push({
      kind: "daily_spike",
      dedupeKey: `daily_spike:${day}`,
      title: `Unusually high spending on ${dayLabel(day, false)}`,
      body:
        `You spent ${formatMoney(total, ctx.currency)} on ${dayLabel(day)}${times}.` +
        (top ? ` Biggest: ${top[0]} ${formatMoney(top[1], ctx.currency)}.` : ""),
      merchant: top?.[0],
      amount: round2(total),
      baseline: round2(base),
      periodStart: day,
    });
  }
  return out;
}

// ------------------------------------------------------------- large_new_merchant

/**
 * A spend debit in the last 30 days, ≥ ₹5,000 and ≥ 3 × the user's median
 * spend transaction, at a merchant not seen (any direction) in the 180 days
 * before it. Needs ≥ 60 days of history before the charge, otherwise every
 * merchant of a brand-new user would look "new".
 */
export function largeNewMerchants(ctx: Ctx): AlertCandidate[] {
  if (ctx.txns.length === 0) return [];
  const spend = ctx.txns.filter(isSpendDebit);
  const medTxn = median(spend.map((t) => t.amount));
  const firstDay = ctx.txns.reduce((m, t) => (t.postedOn < m ? t.postedOn : m), ctx.txns[0].postedOn);
  const seen = new Map<string, string[]>();
  for (const t of ctx.txns) seen.set(merchantKey(t.merchant), [...(seen.get(merchantKey(t.merchant)) ?? []), t.postedOn]);
  const out: AlertCandidate[] = [];
  for (const t of spend) {
    if (daysBetween(t.postedOn, ctx.today) > 30 || daysBetween(t.postedOn, ctx.today) < 0) continue;
    if (t.amount < threshold(5000, ctx.currency) || t.amount < 3 * medTxn) continue;
    if (daysBetween(firstDay, t.postedOn) < 60) continue;
    const from = addDays(t.postedOn, -180);
    const before = (seen.get(merchantKey(t.merchant)) ?? []).filter((d) => d >= from && d < t.postedOn);
    if (before.length) continue;
    out.push({
      kind: "large_new_merchant",
      dedupeKey: `large_new_merchant:${t.id}`,
      title: `${formatMoney(t.amount, ctx.currency)} at ${t.merchant}, a new merchant`,
      body:
        `A ${formatMoney(t.amount, ctx.currency)} charge at ${t.merchant} on ${dayLabel(t.postedOn)} is your first payment there ` +
        `in at least 6 months. If you don't recognise it, contact your bank right away.`,
      category: t.category,
      merchant: t.merchant,
      amount: round2(t.amount),
      baseline: round2(medTxn),
      periodStart: t.postedOn,
      data: { transactionId: t.id },
    });
  }
  return out;
}

// ------------------------------------------------------------- price_hike

export function priceHikes(ctx: Ctx): AlertCandidate[] {
  return ctx.recurring
    .filter((r) => isSubscriptionLike(r) && r.priceChanged && r.previousTypical !== null && daysBetween(r.latestPriceSince, ctx.today) <= 60)
    .map((r) => {
      const prev = r.previousTypical!;
      const yearly = (r.latestAmount - prev) * (r.cadence === "weekly" ? 52 : r.cadence === "monthly" ? 12 : 1);
      return {
        kind: "price_hike" as const,
        dedupeKey: `price_hike:${r.merchantKey}:${monthOf(r.latestPriceSince)}`,
        title: `${r.merchant} went up to ${formatMoney(r.latestAmount, ctx.currency)}`,
        body:
          `${r.merchant} charged ${formatMoney(r.latestAmount, ctx.currency)} on ${dayLabel(r.latestPriceSince)}, up from a typical ` +
          `${formatMoney(prev, ctx.currency)} (+${pct(r.latestAmount, prev)}%). That's ${formatMoney(yearly, ctx.currency)} more a year.`,
        category: r.category,
        merchant: r.merchant,
        amount: round2(r.latestAmount),
        baseline: round2(prev),
        periodStart: r.latestPriceSince,
        data: { cadence: r.cadence },
      };
    });
}

// ------------------------------------------------------------- fee

/**
 * Months (of the last 45 days) with any fees_charges debit ≥ ₹100. The body
 * lists every fee in that month, grouped by type, largest first.
 */
export function feeAlerts(ctx: Ctx): AlertCandidate[] {
  const fees = ctx.txns.filter(isFee);
  const recentMonths = new Set(
    fees
      .filter((t) => t.amount >= threshold(100, ctx.currency) && daysBetween(t.postedOn, ctx.today) <= 45 && t.postedOn <= ctx.today)
      .map((t) => monthOf(t.postedOn)),
  );
  return [...recentMonths].sort().map((month) => {
    const inMonth = fees.filter((t) => monthOf(t.postedOn) === month);
    const byType = new Map<FeeType, number>();
    for (const t of inMonth) byType.set(classifyFee(t.descriptionRaw), (byType.get(classifyFee(t.descriptionRaw)) ?? 0) + t.amount);
    const total = inMonth.reduce((s, t) => s + t.amount, 0);
    const parts = [...byType.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${feeShort(k, ctx.currency)} ${formatMoney(v, ctx.currency)}`);
    const advice = byType.has("late_fee") || byType.has("interest")
      ? " Paying the full amount due on time avoids most of these."
      : byType.has("forex")
        ? ctx.currency === "INR"
          ? " A zero-forex card avoids markup on foreign spends."
          : " A card with no foreign transaction fee avoids these."
        : "";
    return {
      kind: "fee" as const,
      dedupeKey: `fee:${month}`,
      title: `${formatMoney(total, ctx.currency)} in fees and interest in ${monthName(month)}`,
      body: `${formatMoney(total, ctx.currency)} in fees and interest in ${monthLabel(month)}: ${parts.join(", ")}.${advice}`,
      category: "fees_charges",
      amount: round2(total),
      periodStart: monthStart(month),
      data: { types: Object.fromEntries([...byType.entries()].map(([k, v]) => [k, round2(v)])) },
    };
  });
}

// ------------------------------------------------------------- duplicate

export function duplicateAlerts(ctx: Ctx): AlertCandidate[] {
  const recurringKeys = new Set(ctx.recurring.map((r) => r.merchantKey));
  return detectDuplicates(ctx.txns, ctx.currency, recurringKeys)
    .filter((d) => daysBetween(d.b.postedOn, ctx.today) <= 30)
    .map((d) => {
      const sameDay = d.a.postedOn === d.b.postedOn;
      const when = sameDay ? `on ${dayLabel(d.a.postedOn)}` : `on ${dayLabel(d.a.postedOn, false)} and ${dayLabel(d.b.postedOn)}`;
      return {
        kind: "duplicate" as const,
        dedupeKey: `duplicate:${d.a.id}:${d.b.id}`,
        title: `Possible double charge at ${d.merchant}`,
        body:
          `Two charges of ${formatMoney(d.amount, ctx.currency)} at ${d.merchant} ${when} on the same account. ` +
          `If you only paid once, ask the merchant or your bank for a refund.`,
        category: d.a.category,
        merchant: d.merchant,
        amount: round2(d.amount),
        periodStart: d.a.postedOn,
        data: { transactionIds: [d.a.id, d.b.id] },
      };
    });
}

// ------------------------------------------------------------- subscription_price_up (0017)

/** A new price counts when it started this many days ago at most (like price_hike). */
const PRICE_UP_MAX_DAYS = 60;

/** Rise ≥ max(1 unit, 5%) of the previous typical amount. */
export const isPriceUp = (latest: number, previous: number) => previous > 0 && latest - previous >= Math.max(1, 0.05 * previous) - 1e-9;

/**
 * Subscription-like recurring charges whose latest price is up by ≥ max(1 unit, 5%)
 * over the previous typical amount. Rises big enough for `price_hike` keep that
 * alert instead (r.priceChanged), so one rise is never two alerts.
 */
export function subscriptionPriceUps(ctx: Pick<Ctx, "recurring" | "currency" | "today">): AlertCandidate[] {
  const out: AlertCandidate[] = [];
  for (const r of ctx.recurring) {
    if (!isSubscriptionLike(r) || r.priceChanged || r.previousTypical === null) continue;
    const age = daysBetween(r.latestPriceSince, ctx.today);
    if (age < 0 || age > PRICE_UP_MAX_DAYS || !isPriceUp(r.latestAmount, r.previousTypical)) continue;
    const prev = r.previousTypical;
    const fmt = (n: number) => formatMoney(n, ctx.currency);
    const perYear = r.cadence === "weekly" ? 52 : r.cadence === "monthly" ? 12 : 1;
    out.push({
      kind: "subscription_price_up",
      dedupeKey: `subscription_price_up:${r.merchantKey}:${r.latestPriceSince}`,
      title: `${r.merchant} now costs ${fmt(r.latestAmount)}`,
      body:
        `${r.merchant} charged ${fmt(r.latestAmount)} on ${dayLabel(r.latestPriceSince)}, up from ${fmt(prev)} before. ` +
        `At this price that's about ${fmt((r.latestAmount - prev) * perYear)} more a year. If you didn't expect it, check your plan with them.`,
      category: r.category,
      merchant: r.merchant,
      amount: round2(r.latestAmount),
      baseline: round2(prev),
      periodStart: r.latestPriceSince,
      data: { cadence: r.cadence },
    });
  }
  return out;
}

// ------------------------------------------------------------- duplicate_charge (0017)

export type ChargePair = { a: Txn; b: Txn };

/** Same merchant, exact same amount, same or next day, compatible account, not manual, not alert-vs-other. */
function sameChargePairs(txns: readonly Txn[]): ChargePair[] {
  const cands = txns
    .filter((t) => isSpendDebit(t) && t.sourceKind !== "manual")
    .sort((x, y) => x.postedOn.localeCompare(y.postedOn) || x.id.localeCompare(y.id));
  const used = new Set<string>();
  const out: ChargePair[] = [];
  for (let i = 0; i < cands.length; i++) {
    const a = cands[i];
    if (used.has(a.id)) continue;
    for (let j = i + 1; j < cands.length; j++) {
      const b = cands[j];
      if (daysBetween(a.postedOn, b.postedOn) > 1) break;
      if (used.has(b.id)) continue;
      if (merchantKey(a.merchant) !== merchantKey(b.merchant) || Math.abs(a.amount - b.amount) >= 0.005) continue;
      if (a.accountId && b.accountId && a.accountId !== b.accountId) continue;
      if (a.sourceKind !== b.sourceKind && (a.sourceKind === "alert" || b.sourceKind === "alert")) continue;
      used.add(a.id);
      used.add(b.id);
      out.push({ a, b });
      break;
    }
  }
  return out;
}

/**
 * Double charges on recurring/subscription merchants: a pair from sameChargePairs
 * whose merchant is recurring once the second charge of every pair is left out
 * (a double charge breaks the interval pattern otherwise). Second charge ≤ 30 days
 * old. `txns` = usable base-currency rows.
 */
export function recurringDuplicates(txns: readonly Txn[], currency: string, today: string): ChargePair[] {
  const all = sameChargePairs(txns);
  const recent = all.filter((p) => {
    const age = daysBetween(p.b.postedOn, today);
    return age >= 0 && age <= 30;
  });
  if (!recent.length) return [];
  const seconds = new Set(all.map((p) => p.b.id));
  const recurring = new Set(detectRecurring(txns.filter((t) => !seconds.has(t.id)), currency, today).map((r) => r.merchantKey));
  return recent.filter((p) => recurring.has(merchantKey(p.a.merchant)));
}

export function recurringDuplicateAlerts(ctx: Pick<Ctx, "txns" | "currency" | "today">): AlertCandidate[] {
  return recurringDuplicates(ctx.txns, ctx.currency, ctx.today).map(({ a, b }) => {
    const amt = formatMoney(a.amount, ctx.currency);
    const when = a.postedOn === b.postedOn ? `on ${dayLabel(a.postedOn)}` : `on ${dayLabel(a.postedOn, false)} and ${dayLabel(b.postedOn)}`;
    return {
      kind: "duplicate_charge" as const,
      dedupeKey: `duplicate_charge:${a.id}:${b.id}`,
      title: `${a.merchant} may have charged you twice`,
      body:
        `${a.merchant} usually charges you once, but there are two charges of ${amt} ${when}. ` +
        `If you only expected one, ask ${a.merchant} or your bank to refund the extra charge.`,
      category: a.category,
      merchant: a.merchant,
      amount: round2(a.amount),
      periodStart: a.postedOn,
      data: { transactionIds: [a.id, b.id] },
    };
  });
}

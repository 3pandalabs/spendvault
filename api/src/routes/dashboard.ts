import { and, desc, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { db } from "../db/index.js";
import { alerts, users } from "../db/schema.js";
import { keyedLimiter } from "../lib/clientKey.js";
import { notFound } from "../lib/errors.js";
import { computeDashboard } from "../lib/insights/dashboard.js";
import { scopeUserIds } from "../lib/household/db.js";
import { budgetLines } from "../lib/insights/budgets.js";
import { alertView, loadAccountLabels, loadAvailableMonths, loadBudgets, loadCheckingBalances, loadNetWorthInputs, loadPendingTxns, loadPeriodInfo, loadTxns } from "../lib/insights/load.js";
import { periodBounds, periodKeyOf, periodOfKey, shiftDate, shiftTxns, unshiftDate } from "../lib/insights/period.js";
import { computeNetWorth } from "../lib/insights/networth.js";
import { detectRecurring } from "../lib/insights/recurring.js";
import { computeSafeToSpend, pendingSpend } from "../lib/insights/safeToSpend.js";
import { toNum } from "../lib/money.js";
import { computeSavings } from "../lib/insights/savings.js";
import { computeCardRewards, missedRewardTips } from "../lib/insights/cardRewards.js";
import { loadRewardCards } from "../lib/cardRewardsDb.js";
import { planOf } from "../lib/billing/entitlements.js";
import { hasFeature } from "../lib/plan.js";
import { loadItemizedTxns, receiptCounts, receiptSplits } from "../lib/receipts/db.js";
import { summarizeItemized } from "../lib/receipts/split.js";
import { recomputeAlertsForUser } from "../lib/insights/sweep.js";
import { addDays, addMonths, monthEnd, monthOf, monthStart } from "../lib/insights/util.js";
import { todayFor } from "../lib/userTime.js";
import { loadCardDues, loadUserSplits } from "../lib/toolsDb.js";
import { spendSplitParts } from "../lib/txnTools.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const recomputeLimiter = keyedLimiter(10, 60 * 60_000);

async function userBasics(userId: string): Promise<{ currency: string; monthlyBudget: number | null; today: string; monthStartKind: string | null; monthStartDay: number | null }> {
  const [u] = await db
    .select({ c: users.baseCurrency, mb: users.monthlyBudget, tz: users.timezone, msk: users.monthStartKind, msd: users.monthStartDay })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  const currency = u?.c ?? "INR";
  return { currency, monthlyBudget: toNum(u?.mb), today: todayFor({ timezone: u?.tz, baseCurrency: currency }), monthStartKind: u?.msk ?? null, monthStartDay: u?.msd ?? null };
}

export async function dashboardRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/dashboard",
    {
      preHandler: requireAuth,
      schema: {
        querystring: z.object({
          month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
          scope: z.enum(["me", "household"]).optional(),
          member: z.string().max(40).optional(),
        }),
      },
    },
    async (req) => {
      const userId = req.userId!;
      const basics = await userBasics(userId);
      const { currency, monthlyBudget, today } = basics;
      // 0017 budget month: every month key below is a PERIOD key; rows are shifted back
      // startDay − 1 days so the month-based math runs unchanged (lib/insights/period.ts).
      // Calendar (the default) shifts nothing.
      const info = await loadPeriodInfo(userId, currency, today, basics);
      const sd = info.startDay;
      const thisPeriod = periodKeyOf(today, sd);
      // Household scope: every member's rows (or one member's) in the caller's base currency.
      const scope = await scopeUserIds(userId, req.query.scope, req.query.member);
      const ids = scope.ids;
      const household = req.query.scope === "household" && scope.members.length > 0;
      const months = await Promise.all(ids.map((id) => loadAvailableMonths(id, currency, sd)));
      const withData = [...new Set(months.flat())].sort().reverse();
      // Always open on the current month (Anil, 2026-12-02), even before anything has
      // posted: pending charges show there. The picker lists it too.
      const month = req.query.month ?? thisPeriod;
      const availableMonths = withData.length && !withData.includes(thisPeriod) ? [thisPeriod, ...withData] : withData;
      const nameOf = new Map(scope.members.map((m) => [m.userId, m.displayName.split(/\s+/)[0] || m.displayName]));
      const winFrom = periodBounds(addMonths(month, -11), sd).start;
      const winTo = periodBounds(month, sd).end;
      const [txnLists, accountLists, recent, itemizedLists, counts] = await Promise.all([
        Promise.all(ids.map((id) => loadTxns(id, currency, winFrom, winTo).then((rows) => shiftTxns(rows, sd)))),
        Promise.all(
          ids.map((id) =>
            loadAccountLabels(id).then((list) => (household && id !== userId ? list.map((a) => ({ ...a, label: `${a.label} (${nameOf.get(id) ?? "partner"})` })) : list)),
          ),
        ),
        db
          .select()
          .from(alerts)
          .where(and(eq(alerts.userId, userId), isNull(alerts.dismissedAt)))
          .orderBy(desc(alerts.createdAt))
          .limit(5),
        Promise.all(ids.map((id) => loadItemizedTxns(id, winFrom, winTo))),
        receiptCounts(userId),
      ]);
      // User splits (Transactions > Split) win over receipt item splits for the same transaction.
      const userSplits = await loadUserSplits(ids);
      const txns = txnLists.flat().sort((a, b) => a.postedOn.localeCompare(b.postedOn) || a.id.localeCompare(b.id));
      const accounts = accountLists.flat();
      const itemized = new Map(itemizedLists.flatMap((m) => [...m]));
      const splits = receiptSplits(itemized);
      const catOf = new Map(txns.map((t) => [t.id, t.category]));
      for (const [id, parts] of userSplits) if (catOf.has(id)) splits.set(id, spendSplitParts(catOf.get(id)!, parts));
      const computed = computeDashboard({ txns, currency, month, today: shiftDate(today, sd), availableMonths, accounts, splits });
      // `daily` was built on shifted dates: give the real ones back.
      const data = { ...computed, daily: computed.daily.map((d) => ({ ...d, date: unshiftDate(d.date, sd) })) };
      // Same rows as the spend totals (base currency, non-superseded), this period only.
      const inBase = new Set(txns.map((t) => t.id));
      const inMonth = [...itemized].filter(([id, t]) => inBase.has(id) && periodKeyOf(t.postedOn, sd) === month).map(([, t]) => t);
      // Personal planning numbers (never combined): only for the caller's own view of the current month.
      let safeToSpend = null;
      let budgetSummary = null;
      let netWorth = null;
      let upcomingDues: Awaited<ReturnType<typeof loadCardDues>> = [];
      let pending: { count: number; amount: number } | null = null;
      if (!household) {
        upcomingDues = (await loadCardDues(userId, today)).filter((d) => ["overdue", "due_soon", "upcoming"].includes(d.status) && (d.daysUntilDue ?? 99) <= 14);
        // Safe to spend stays on the CALENDAR month (ROUTES.md "Budget month"); pending and
        // the budget summary follow the period.
        const thisMonth = monthOf(today);
        const cur = periodBounds(thisPeriod, sd);
        const [budgetRows, nw, recentTxns, pendingRows] = await Promise.all([
          loadBudgets(userId),
          loadNetWorthInputs(userId),
          month === thisPeriod ? loadTxns(userId, currency, addDays(today, -400)) : Promise.resolve(null),
          // 0012: pending bank rows, never in the totals above; the current period (and calendar month) only.
          loadPendingTxns(userId, currency, [cur.start, monthStart(thisMonth)].sort()[0], [cur.end, monthEnd(thisMonth)].sort()[1]),
        ]);
        pending = pendingSpend(shiftTxns(pendingRows, sd), currency, thisPeriod);
        if (recentTxns) {
          const categoryBudgetTotal = budgetRows.reduce((s, b) => s + b.amount, 0);
          safeToSpend = computeSafeToSpend({ txns: recentTxns, currency, today, recurring: detectRecurring(recentTxns, currency, today), monthlyBudget, categoryBudgetTotal, pending: pendingRows });
        }
        if (budgetRows.length) {
          // Rollover needs earlier months: the 400-day window covers MAX_ROLLOVER_MONTHS.
          const lines = budgetLines(recentTxns ? shiftTxns(recentTxns, sd) : txns, currency, month, budgetRows);
          budgetSummary = { count: lines.length, over: lines.filter((l) => l.status === "over").length, near: lines.filter((l) => l.status === "near").length, top: lines.slice(0, 3) };
        }
        const n = computeNetWorth({ currency, ...nw });
        netWorth = n.hasData ? { netWorth: n.netWorth, assets: n.assets, liabilities: n.liabilities, asOf: n.asOf } : null;
      }
      return {
        ...data,
        period: periodOfKey(month, info),
        scope: household ? "household" : "me",
        members: scope.members.map((m) => ({ userId: m.userId, displayName: m.displayName, isMe: m.userId === userId })),
        recentAlerts: household ? [] : recent.map(alertView),
        receipts: { ...counts, itemized: summarizeItemized(inMonth) },
        safeToSpend,
        budgets: budgetSummary,
        netWorth,
        upcomingDues,
        pending,
      };
    },
  );

  // ---------------------------------------------------------------- alerts

  app.get(
    "/alerts",
    {
      preHandler: requireAuth,
      schema: {
        querystring: z.object({
          includeDismissed: z.enum(["true", "false"]).default("false"),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
      },
    },
    async (req) => {
      const rows = await db
        .select()
        .from(alerts)
        .where(and(eq(alerts.userId, req.userId!), req.query.includeDismissed === "true" ? undefined : isNull(alerts.dismissedAt)))
        .orderBy(desc(alerts.createdAt), desc(alerts.id))
        .limit(req.query.limit);
      return { items: rows.map(alertView) };
    },
  );

  app.post(
    "/alerts/:id/dismiss",
    { preHandler: requireAuth, schema: { params: z.object({ id: z.string() }) } },
    async (req, reply) => {
      if (!UUID.test(req.params.id)) throw notFound();
      const [row] = await db
        .select({ id: alerts.id, dismissedAt: alerts.dismissedAt })
        .from(alerts)
        .where(and(eq(alerts.id, req.params.id), eq(alerts.userId, req.userId!)))
        .limit(1);
      if (!row) throw notFound();
      if (!row.dismissedAt) {
        await db
          .update(alerts)
          .set({ dismissedAt: new Date() })
          .where(and(eq(alerts.id, row.id), eq(alerts.userId, req.userId!)));
      }
      return reply.code(204).send();
    },
  );

  app.post("/alerts/recompute", { preHandler: requireAuth }, async (req, reply) => {
    if (!recomputeLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
    return { created: await recomputeAlertsForUser(req.userId!) };
  });

  // ---------------------------------------------------------------- savings

  app.get("/savings", { preHandler: requireAuth }, async (req) => {
    const userId = req.userId!;
    const { currency, today } = await userBasics(userId);
    const [txns, checking, history] = await Promise.all([
      loadTxns(userId, currency, addDays(today, -400)),
      loadCheckingBalances(userId, currency),
      planOf(userId).then((p) => hasFeature(p, "card_rewards_history")),
    ]);
    // 0025: missed card-reward tips are Plus (`card_rewards_history`), like the missed list on GET /cards/rewards.
    const cards = history ? await loadRewardCards(userId) : [];
    const cardTips = cards.some((c) => c.profile)
      ? missedRewardTips(computeCardRewards({ cards, txns, currency, today, includeMissed: true }).missed, currency)
      : [];
    const labels = await loadAccountLabels(userId);
    return computeSavings({ txns, currency, today, checking, cardTips, accountLabels: new Map(labels.map((a) => [a.id, a.label])) });
  });
}

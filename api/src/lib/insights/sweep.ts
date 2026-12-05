// Alert sweep: recompute spikes for recently active users and send at most one
// digest email per user per ~day. DB + mail; the analytics are pure (spikes.ts).
// Logs ids and counts only: never amounts, merchants or alert text.
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { alerts, users } from "../../db/schema.js";
import { env } from "../../env.js";
import { sendMail } from "../mailer.js";
import { toDbAmount, toNum } from "../money.js";
import { buildDigest } from "./digest.js";
import { loadBudgets, loadPeriodInfo, loadTxns, monthlyRolloverOf } from "./load.js";
import { fixedVariableSplit } from "./fixedVariable.js";
import { periodTag } from "./period.js";
import { effectivePlan, hasFeature } from "../plan.js";
import { detectSpikes } from "./spikes.js";
import { addDays } from "./util.js";
import { cardDueAlerts } from "./cards.js";
import { cardCycleAlerts } from "./cardCycle.js";
import { bonusAlerts } from "./cardBonus.js";
import { loadCardBonuses, loadCardsOverview } from "../cardsDb.js";
import { refundAlerts } from "./refunds.js";
import { trialAlerts } from "./trials.js";
import { buildPeriodDigest, digestsDue, digestWorthSending, summarizePeriod, type Period } from "./periodDigest.js";
import { returnWindowAlerts } from "../receipts/returns.js";
import { loadCardDues, loadReturnAlertReceipts, savingRulesOwedTotal, syncRefundWatches, watchInput } from "../toolsDb.js";
import { hourIn, todayFor, userTimeZone } from "../userTime.js";
import { sendPennyNudges } from "../pennyNudgeSend.js";
import { sendPennyPushes } from "../push/db.js";
import { sweepPartnerStreaks } from "../pennyvault/db.js";
import { recordWeatherDays } from "../weather/record.js";

const HOUR = 3_600_000;
const log = (msg: string, fields: Record<string, string | number> = {}) =>
  console.log(JSON.stringify({ level: "info", component: "insights-sweep", msg, ...fields }));

/** Runs the detector for one user; inserts new alerts (dedupe on key). Returns how many were created. */
export async function recomputeAlertsForUser(userId: string): Promise<number> {
  const [u] = await db
    .select({
      baseCurrency: users.baseCurrency,
      monthlyBudget: users.monthlyBudget,
      timezone: users.timezone,
      budgetRolloverUnspent: users.budgetRolloverUnspent,
      budgetRolloverOverspend: users.budgetRolloverOverspend,
      budgetRolloverSince: users.budgetRolloverSince,
      monthStartKind: users.monthStartKind,
      monthStartDay: users.monthStartDay,
      cardUtilThreshold: users.cardUtilThreshold,
      plan: users.plan,
      planStatus: users.planStatus,
      planRenewsAt: users.planRenewsAt,
    })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  if (!u) return 0;
  const today = todayFor(u);
  const [txns, budgetRows, dues, receiptRows, watches] = await Promise.all([
    loadTxns(userId, u.baseCurrency, addDays(today, -400)),
    loadBudgets(userId),
    loadCardDues(userId, today),
    loadReturnAlertReceipts(userId, addDays(today, -400)),
    syncRefundWatches(userId),
  ]);
  // 0017 budget month: over-budget alerts follow it (the 400 days above cover the payday look-back).
  const info = await loadPeriodInfo(userId, u.baseCurrency, today, u, txns);
  const candidates = [
    ...detectSpikes({
      txns,
      currency: u.baseCurrency,
      today,
      budgets: budgetRows,
      monthlyBudget: toNum(u.monthlyBudget),
      monthlyRollover: monthlyRolloverOf(u),
      startDay: info.startDay,
      periodTag: periodTag(info),
    }),
    // Reminders (0003): card dues, return windows/warranties, missing refunds, trials that turned paid.
    ...cardDueAlerts(dues, today),
    ...returnWindowAlerts(receiptRows, today),
    ...refundAlerts(watches.filter((w) => !w.resolvedAt).map(watchInput), today),
    ...trialAlerts(txns, u.baseCurrency, today),
    // 0026 card batch 2: closing soon / utilization (threshold null = off) + sign-up bonus deadline (Plus).
    ...(await cardBatch2Alerts(userId, u, today)),
  ];
  if (candidates.length === 0) return 0;
  const inserted = await db
    .insert(alerts)
    .values(
      candidates.map((c) => ({
        userId,
        kind: c.kind,
        dedupeKey: c.dedupeKey,
        title: c.title,
        body: c.body,
        category: c.category ?? null,
        merchant: c.merchant ?? null,
        amount: c.amount === undefined ? null : toDbAmount(c.amount),
        baseline: c.baseline === undefined ? null : toDbAmount(c.baseline),
        periodStart: c.periodStart ?? null,
        data: c.data ?? null,
      })),
    )
    .onConflictDoNothing({ target: [alerts.userId, alerts.dedupeKey] })
    .returning({ id: alerts.id });
  return inserted.length;
}

async function cardBatch2Alerts(
  userId: string,
  u: { baseCurrency: string; cardUtilThreshold: number | null; plan: string; planStatus: string | null; planRenewsAt: Date | null },
  today: string,
) {
  const threshold = u.cardUtilThreshold ?? null;
  const bonusOn = hasFeature(effectivePlan(u, env.BILLING), "signup_bonus");
  const [overview, bonuses] = await Promise.all([
    threshold === null ? null : loadCardsOverview(userId, u.baseCurrency, today, threshold),
    bonusOn ? loadCardBonuses(userId, today) : [],
  ]);
  return [...(overview ? cardCycleAlerts(overview.items, overview.overall, today, threshold) : []), ...bonusAlerts(bonuses, today)];
}

const DIGEST_MAX_ITEMS = 10;

async function sendDigests(): Promise<void> {
  const due = await db.execute<{ id: string; email: string; display_name: string }>(sql`
    SELECT u.id, u.email, u.display_name FROM users u
    WHERE u.alert_emails AND u.deleted_at IS NULL
      AND (u.last_digest_at IS NULL OR u.last_digest_at < now() - interval '20 hours'
           -- a "due tomorrow/today" card reminder doesn't wait for the daily slot
           OR EXISTS (SELECT 1 FROM alerts c WHERE c.user_id = u.id AND c.kind = 'card_due' AND c.emailed_at IS NULL
                      AND c.dismissed_at IS NULL AND c.dedupe_key LIKE '%:1'))
      AND EXISTS (SELECT 1 FROM alerts a WHERE a.user_id = u.id AND a.emailed_at IS NULL
                  AND a.dismissed_at IS NULL AND a.created_at > now() - interval '7 days')
    LIMIT 500`);
  for (const u of due.rows) {
    try {
      const pending = await db
        .select({ id: alerts.id, title: alerts.title, body: alerts.body })
        .from(alerts)
        .where(
          and(
            eq(alerts.userId, u.id),
            isNull(alerts.emailedAt),
            isNull(alerts.dismissedAt),
            gt(alerts.createdAt, sql`now() - interval '7 days'`),
          ),
        )
        .orderBy(desc(alerts.createdAt))
        .limit(DIGEST_MAX_ITEMS);
      if (pending.length === 0) continue;
      const mail = buildDigest(u.email, u.display_name, pending, `${env.WEB_ORIGIN}/alerts`);
      const res = await sendMail([mail], (msg) => log("mailer", { userId: u.id, detail: msg.slice(0, 120) }));
      if (res.skipped) continue; // mailer not configured: leave alerts un-emailed
      // Attempted: don't retry for 20h, even on failure (no hourly hammering).
      await db.update(users).set({ lastDigestAt: new Date() }).where(eq(users.id, u.id));
      if (res.delivered > 0) {
        await db
          .update(alerts)
          .set({ emailedAt: new Date() })
          .where(and(eq(alerts.userId, u.id), inArray(alerts.id, pending.map((p) => p.id))));
      }
      log("digest", { userId: u.id, alerts: pending.length, delivered: res.delivered, failed: res.failed });
    } catch (err) {
      log("digest failed", { userId: u.id, error: String(err).slice(0, 200) });
    }
  }
}

// ---------------------------------------------------------------- weekly / monthly digests

async function sendPeriodDigests(now = new Date()): Promise<number> {
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      baseCurrency: users.baseCurrency,
      timezone: users.timezone,
      digestWeekly: users.digestWeekly,
      digestMonthly: users.digestMonthly,
      lastWeeklyDigest: users.lastWeeklyDigest,
      lastMonthlyDigest: users.lastMonthlyDigest,
      createdAt: users.createdAt,
      plan: users.plan,
      planStatus: users.planStatus,
      planRenewsAt: users.planRenewsAt,
      monthStartKind: users.monthStartKind,
      monthStartDay: users.monthStartDay,
    })
    .from(users)
    .where(and(isNull(users.deletedAt), sql`(${users.digestWeekly} OR ${users.digestMonthly})`))
    .limit(2000);
  let sent = 0;
  for (const u of rows) {
    // Weekly/monthly summaries are a Plus feature (lib/plan.ts); BILLING=off → everyone.
    if (!hasFeature(effectivePlan(u, env.BILLING, now), "digests")) continue;
    try {
      const tz = userTimeZone(u);
      const today = todayFor(u, now);
      const hour = hourIn(tz, now);
      // 0017: the monthly digest follows the budget month (a payday look-up only for payday users, from 8am).
      const info = u.digestMonthly && hour >= 8 ? await loadPeriodInfo(u.id, u.baseCurrency, today, u) : undefined;
      const due = digestsDue({ ...u, createdOn: u.createdAt.toISOString().slice(0, 10) }, today, hour, info);
      for (const p of due) sent += await sendOneDigest(u, p, today);
    } catch (err) {
      log("period digest failed", { userId: u.id, error: String(err).slice(0, 200) });
    }
  }
  return sent;
}

async function sendOneDigest(u: { id: string; email: string; displayName: string; baseCurrency: string }, p: Period, today: string): Promise<number> {
  // Claim the period first: one email per user per period, even if two sweeps overlap.
  const claimed = await db
    .update(users)
    .set(p.kind === "weekly" ? { lastWeeklyDigest: p.key } : { lastMonthlyDigest: p.key })
    .where(
      and(
        eq(users.id, u.id),
        p.kind === "weekly" ? sql`${users.lastWeeklyDigest} IS DISTINCT FROM ${p.key}` : sql`${users.lastMonthlyDigest} IS DISTINCT FROM ${p.key}`,
      ),
    )
    .returning({ id: users.id });
  if (!claimed.length) return 0;
  // Monthly: 400 days back for the fixed/variable split's recurring detection (0017).
  const txns = await loadTxns(u.id, u.baseCurrency, p.kind === "monthly" ? addDays(p.to, -400) : p.prevFrom, p.to);
  const summary = summarizePeriod(txns, u.baseCurrency, p);
  if (!digestWorthSending(summary)) return 0;
  let fixedVariable: { fixed: number; variable: number } | undefined;
  if (p.kind === "monthly") {
    const fv = fixedVariableSplit({ txns, currency: u.baseCurrency, from: p.from, to: p.to, today });
    fixedVariable = { fixed: fv.fixed.total, variable: fv.variable.total };
  }
  const inPeriod = and(eq(alerts.userId, u.id), sql`${alerts.createdAt} >= ${p.from}::date`, sql`${alerts.createdAt} < ${p.to}::date + 1`);
  const [subs, dues, counted, rulesOwed] = await Promise.all([
    db.select({ merchant: alerts.merchant, amount: alerts.amount }).from(alerts).where(and(inPeriod, eq(alerts.kind, "new_subscription"))).limit(5),
    loadCardDues(u.id, today),
    db.select({ n: sql<number>`count(*)::int` }).from(alerts).where(inPeriod),
    savingRulesOwedTotal(u.id, u.baseCurrency, today).catch(() => 0), // a nudge, never a reason to skip the summary
  ]);
  const mail = buildPeriodDigest(
    u.email,
    u.displayName,
    summary,
    {
      newSubscriptions: subs.map((s) => ({ merchant: s.merchant ?? "A new service", amount: toNum(s.amount) })),
      upcomingDues: dues
        .filter((d) => d.dueDate && (d.status === "due_soon" || d.status === "upcoming") && (d.daysUntilDue ?? 99) <= 14)
        .map((d) => ({ label: d.label, dueDate: d.dueDate!, amount: d.minimumDue ?? d.statementBalance })),
      alertCount: counted[0]?.n ?? 0,
      rulesOwed,
      fixedVariable,
    },
    { app: `${env.WEB_ORIGIN}/dashboard`, settings: `${env.WEB_ORIGIN}/settings`, goals: `${env.WEB_ORIGIN}/goals` },
  );
  const res = await sendMail([mail], (msg) => log("mailer", { userId: u.id, detail: msg.slice(0, 120) }));
  log("period digest", { userId: u.id, kind: p.kind, delivered: res.delivered, failed: res.failed, skipped: res.skipped });
  return res.delivered;
}

// ---------------------------------------------------------------- sweep

const REMINDER_EVERY_MS = 6 * HOUR;
let lastReminderPass = 0;

/** Users who may need a reminder (card due, return window, warranty, refund, trial) even if nothing new arrived. */
async function reminderUsers(): Promise<string[]> {
  const r = await db.execute<{ user_id: string }>(sql`
    SELECT d.user_id FROM documents d JOIN users u ON u.id = d.user_id
      WHERE u.deleted_at IS NULL AND d.due_date BETWEEN current_date - 2 AND current_date + 7
    UNION SELECT r.user_id FROM receipts r JOIN users u ON u.id = r.user_id
      WHERE u.deleted_at IS NULL AND (r.purchased_on > current_date - 400 OR r.warranty_until BETWEEN current_date - 1 AND current_date + 32)
    UNION SELECT w.user_id FROM refund_watches w JOIN users u ON u.id = w.user_id
      WHERE u.deleted_at IS NULL AND w.resolved_at IS NULL AND w.returned_on > current_date - 130
    -- 0026: card statements closing soon (a cycle after a recent statement) + bonus deadlines
    UNION SELECT d.user_id FROM documents d JOIN users u ON u.id = d.user_id
      WHERE u.deleted_at IS NULL AND u.card_util_threshold IS NOT NULL AND d.kind = 'statement'
        AND d.period_end BETWEEN current_date - 40 AND current_date
    UNION SELECT b.user_id FROM card_bonuses b JOIN users u ON u.id = b.user_id
      WHERE u.deleted_at IS NULL AND b.deadline BETWEEN current_date AND current_date + 8
    LIMIT 5000`);
  return r.rows.map((x) => x.user_id);
}

export async function runInsightsSweepOnce(): Promise<{ users: number; created: number }> {
  const active = await db.execute<{ user_id: string }>(sql`
    SELECT DISTINCT t.user_id FROM transactions t JOIN users u ON u.id = t.user_id
    WHERE t.created_at > now() - interval '2 days' AND u.deleted_at IS NULL`);
  if (Date.now() - lastReminderPass >= REMINDER_EVERY_MS) {
    lastReminderPass = Date.now();
    const seen = new Set(active.rows.map((r) => r.user_id));
    for (const id of await reminderUsers()) if (!seen.has(id)) active.rows.push({ user_id: id });
  }
  let created = 0;
  for (const r of active.rows) {
    try {
      created += await recomputeAlertsForUser(r.user_id);
    } catch (err) {
      log("recompute failed", { userId: r.user_id, error: String(err).slice(0, 200) });
    }
  }
  await sendDigests();
  try {
    await sendPeriodDigests();
  } catch (err) {
    log("period digests failed", { error: String(err).slice(0, 200) });
  }
  try {
    await sendPennyNudges(); // 0013, opt-in weekly
  } catch (err) {
    log("pennyvault nudges failed", { error: String(err).slice(0, 200) });
  }
  try {
    await sendPennyPushes(); // 0015, opt-in web push (no-op without VAPID keys)
  } catch (err) {
    log("pennyvault pushes failed", { error: String(err).slice(0, 200) });
  }
  try {
    await sweepPartnerStreaks(); // 0023: streak breaks → accountability partner (no amounts)
  } catch (err) {
    log("pennyvault partner sweep failed", { error: String(err).slice(0, 200) });
  }
  try {
    // 0016 weather saving rules: yesterday's NWS observations per point. Last: it paces
    // its requests (1 s apart), so it must not delay the emails above.
    await recordWeatherDays();
  } catch (err) {
    log("weather days failed", { error: String(err).slice(0, 200) });
  }
  return { users: active.rows.length, created };
}

let started = false;
let running = false;

/** Hourly sweep (plus one run shortly after start). Timers are unref'd. Idempotent. */
export function startInsightsSweep(): void {
  if (started) return;
  started = true;
  const run = () => {
    if (running) return;
    running = true;
    runInsightsSweepOnce()
      .then((r) => log("sweep done", r))
      .catch((err) => log("sweep failed", { error: String(err).slice(0, 200) }))
      .finally(() => {
        running = false;
      });
  };
  setTimeout(run, 30_000).unref();
  setInterval(run, HOUR).unref();
}

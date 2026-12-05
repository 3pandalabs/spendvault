// Web push DB + send side (0015, PennyVault). Subscriptions are per browser
// endpoint; every query is scoped to the caller. Logs ids and counts only
// (never the payload, which can carry an amount, and never endpoints).
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { pushSubscriptions, users } from "../../db/schema.js";
import { env } from "../../env.js";
import { nudgeWeekDue } from "../insights/pennyNudge.js";
import { loadRuleSafety, loadStreakState, pennyWeekly } from "../toolsDb.js";
import { hourIn, todayFor, userTimeZone } from "../userTime.js";
import { STREAK_PUSH_LOCAL_HOUR, streakAtRisk, streakPushPayload, weeklyPushPayload, type PushPayload } from "./copy.js";
import { postPush } from "./transport.js";
import { reminderDue, reminderPushPayload } from "../pennyvault/reminder.js";
import { pennyStateSchema, stateSettings } from "../pennyvault/state.js";
import { buildPushRequest, subscriptionGone, validVapid, type Vapid } from "./webPush.js";

export const MAX_SUBSCRIPTIONS_PER_USER = 10;

const log = (msg: string, fields: Record<string, string | number> = {}) => console.log(JSON.stringify({ level: "info", component: "pennyvault-push", msg, ...fields }));

let cache: { key: string; vapid: Vapid | null } | null = null;

/** The VAPID keys when all three are set and consistent, else null (push off). */
export function vapidConfig(): Vapid | null {
  const v = { publicKey: env.VAPID_PUBLIC_KEY.trim(), privateKey: env.VAPID_PRIVATE_KEY.trim(), subject: env.VAPID_SUBJECT.trim() };
  const key = `${v.publicKey}|${v.privateKey}|${v.subject}`;
  if (cache?.key !== key) cache = { key, vapid: v.publicKey && v.privateKey && v.subject && validVapid(v) ? v : null };
  return cache.vapid;
}
export const pushEnabled = () => vapidConfig() !== null;

/** Upsert by endpoint (a browser moves to whoever subscribed it last); keeps the newest 10 per user. */
export async function saveSubscription(userId: string, endpoint: string, p256dh: string, auth: string): Promise<void> {
  await db
    .insert(pushSubscriptions)
    .values({ userId, endpoint, p256dh, auth })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId, p256dh, auth, createdAt: new Date() } });
  const mine = await db.select({ id: pushSubscriptions.id }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)).orderBy(asc(pushSubscriptions.createdAt));
  for (const old of mine.slice(0, Math.max(0, mine.length - MAX_SUBSCRIPTIONS_PER_USER))) await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, old.id));
}

/** Deletes the caller's subscription; false when it isn't theirs (→ 404). */
export async function deleteSubscription(userId: string, endpoint: string): Promise<boolean> {
  const del = await db
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)))
    .returning({ id: pushSubscriptions.id });
  return del.length > 0;
}

/** How many push subscriptions the user has. */
export async function countSubscriptions(userId: string): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
  return r?.n ?? 0;
}

// `POST /push/test` budget: ≤ 3 per user per rolling hour. In-process memory
// (one api container; resets on restart, per-replica if scaled out), no DB.
export const TEST_PUSHES_PER_HOUR = 3;
const HOUR_MS = 3_600_000;
const testLog = new Map<string, number[]>();
export function takeTestPushBudget(userId: string, now = Date.now()): boolean {
  const recent = (testLog.get(userId) ?? []).filter((t) => now - t < HOUR_MS);
  if (recent.length >= TEST_PUSHES_PER_HOUR) {
    testLog.set(userId, recent);
    return false;
  }
  testLog.set(userId, [...recent, now]);
  if (testLog.size > 10_000) for (const [k, v] of testLog) if (!v.some((t) => now - t < HOUR_MS)) testLog.delete(k);
  return true;
}
/** Tests only. */
export const resetTestPushBudget = () => testLog.clear();

/** Sends one payload to every subscription of the user; deletes the ones the service says are gone. */
export async function pushToUser(userId: string, payload: PushPayload, now: Date = new Date()): Promise<{ sent: number; gone: number; failed: number }> {
  const vapid = vapidConfig();
  const out = { sent: 0, gone: 0, failed: 0 };
  if (!vapid) return out;
  const subs = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
  for (const s of subs) {
    let status = 0;
    try {
      status = await postPush(buildPushRequest({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, payload, vapid, now));
    } catch {
      status = 0;
    }
    if (status >= 200 && status < 300) out.sent++;
    else if (subscriptionGone(status)) {
      await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.id, s.id), eq(pushSubscriptions.userId, userId)));
      out.gone++;
    } else out.failed++;
  }
  log("push", { userId, tag: payload.tag, sent: out.sent, gone: out.gone, failed: out.failed });
  return out;
}

/**
 * The worker sweep's push step (hourly). Weekly total: Sunday ≥ 5pm local, the
 * nudge email's moment and amount, its own claim (`last_push_weekly`). Streak at
 * risk: ≥ 6pm local, at most once per day (`last_push_streak`). Daily reminder
 * (0023, `lib/pennyvault/reminder.ts`): claim `last_push_reminder`. Claims happen
 * BEFORE sending, so overlapping sweeps can't double-send. Returns pushes delivered.
 */
export async function sendPennyPushes(now: Date = new Date()): Promise<number> {
  if (!pushEnabled()) return 0;
  const rows = await db
    .select({
      id: users.id,
      baseCurrency: users.baseCurrency,
      timezone: users.timezone,
      lastPushWeekly: users.lastPushWeekly,
      lastPushStreak: users.lastPushStreak,
      lastActiveAt: users.lastActiveAt,
      lastPushReminder: users.lastPushReminder,
      pennyState: sql<unknown>`(SELECT s.doc FROM pennyvault_state s WHERE s.user_id = "users"."id")`,
    })
    .from(users)
    .where(and(isNull(users.deletedAt), eq(users.pennyvaultPush, true), sql`EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = "users"."id")`))
    .limit(5000);
  let sent = 0;
  for (const u of rows) {
    try {
      // 0024: paused / low balance → no sweep push at all (nothing claimed).
      if ((await loadRuleSafety(db, u.id)).skippedReason) continue;
      const today = todayFor(u, now);
      const hour = hourIn(userTimeZone(u), now);
      const week = nudgeWeekDue({ pennyvaultNudge: true, lastPennyvaultNudge: u.lastPushWeekly }, today, hour);
      if (week) {
        const claimed = await db
          .update(users)
          .set({ lastPushWeekly: week })
          .where(and(eq(users.id, u.id), eq(users.pennyvaultPush, true), sql`${users.lastPushWeekly} IS DISTINCT FROM ${week}`))
          .returning({ id: users.id });
        if (claimed.length) {
          const { amount: total } = await pennyWeekly(u.id, u.baseCurrency, today);
          if (total > 0) sent += (await pushToUser(u.id, weeklyPushPayload(total, u.baseCurrency), now)).sent;
        }
      }
      if (hour >= STREAK_PUSH_LOCAL_HOUR && u.lastPushStreak !== today) {
        const { streak, txns } = await loadStreakState(u.id, u.baseCurrency, today);
        if (streakAtRisk(streak.current, txns, u.baseCurrency, today)) {
          const claimed = await db
            .update(users)
            .set({ lastPushStreak: today })
            .where(and(eq(users.id, u.id), eq(users.pennyvaultPush, true), sql`${users.lastPushStreak} IS DISTINCT FROM ${today}`))
            .returning({ id: users.id });
          if (claimed.length) sent += (await pushToUser(u.id, streakPushPayload(streak.current), now)).sent;
        }
      }
      // 0023 daily reminder: ~23.5 h after the last visit, 9am–9pm local, outside quiet hours, ≤ 1 per local day.
      const parsed = pennyStateSchema.safeParse(u.pennyState ?? {});
      const settings = stateSettings(parsed.success ? parsed.data : {});
      const due = reminderDue({
        enabled: settings.remindersEnabled,
        lastActiveAt: u.lastActiveAt,
        lastReminder: u.lastPushReminder,
        localToday: today,
        localHour: hour,
        quietHours: settings.quietHours,
        now,
      });
      if (due) {
        const claimed = await db
          .update(users)
          .set({ lastPushReminder: due })
          .where(and(eq(users.id, u.id), eq(users.pennyvaultPush, true), sql`${users.lastPushReminder} IS DISTINCT FROM ${due}`))
          .returning({ id: users.id });
        if (claimed.length) sent += (await pushToUser(u.id, reminderPushPayload(), now)).sent;
      }
    } catch (err) {
      log("push failed", { userId: u.id, error: String(err).slice(0, 200) });
    }
  }
  return sent;
}

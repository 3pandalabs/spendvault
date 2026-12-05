// PennyVault weekly nudge (0013), DB + mail side. Run from the worker's hourly
// insights sweep. One email per user per week: the week key is claimed in
// users.last_pennyvault_nudge BEFORE sending (same claim as the digests), so
// overlapping sweeps can't double-send. Logs ids and counts only.
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { env } from "../env.js";
import { buildNudgeMail, makeNudgeOffToken, nudgeWeekDue, PENNYVAULT_APP_URL } from "./insights/pennyNudge.js";
import { sendMail } from "./mailer.js";
import { loadRuleSafety, pennyWeekly } from "./toolsDb.js";
import { hourIn, todayFor, userTimeZone } from "./userTime.js";

const log = (msg: string, fields: Record<string, string | number> = {}) => console.log(JSON.stringify({ level: "info", component: "pennyvault-nudge", msg, ...fields }));

export const nudgeOffUrl = (userId: string) => `${env.API_ORIGIN}/pennyvault-nudge/off?t=${makeNudgeOffToken(userId, env.DATA_KEY)}`;

/** Sends due nudges; returns how many were delivered. */
export async function sendPennyNudges(now = new Date()): Promise<number> {
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      baseCurrency: users.baseCurrency,
      timezone: users.timezone,
      pennyvaultNudge: users.pennyvaultNudge,
      lastPennyvaultNudge: users.lastPennyvaultNudge,
    })
    .from(users)
    .where(and(isNull(users.deletedAt), eq(users.pennyvaultNudge, true)))
    .limit(5000);
  let sent = 0;
  for (const u of rows) {
    try {
      const today = todayFor(u, now);
      const key = nudgeWeekDue(u, today, hourIn(userTimeZone(u), now));
      if (!key) continue;
      // 0024: paused / low balance → no nudge, and the week is NOT claimed (a later sweep may still send once it clears).
      const safety = await loadRuleSafety(db, u.id);
      if (safety.skippedReason) {
        log("nudge skipped", { userId: u.id, reason: safety.skippedReason });
        continue;
      }
      const claimed = await db
        .update(users)
        .set({ lastPennyvaultNudge: key })
        .where(and(eq(users.id, u.id), eq(users.pennyvaultNudge, true), sql`${users.lastPennyvaultNudge} IS DISTINCT FROM ${key}`))
        .returning({ id: users.id });
      if (!claimed.length) continue;
      const { amount: total } = await pennyWeekly(u.id, u.baseCurrency, today);
      if (!(total > 0)) continue;
      const mail = buildNudgeMail(u.email, u.displayName, total, u.baseCurrency, { app: PENNYVAULT_APP_URL, off: nudgeOffUrl(u.id) });
      const res = await sendMail([mail], (msg) => log("mailer", { userId: u.id, detail: msg.slice(0, 120) }));
      log("nudge", { userId: u.id, delivered: res.delivered, failed: res.failed, skipped: res.skipped });
      sent += res.delivered;
    } catch (err) {
      log("nudge failed", { userId: u.id, error: String(err).slice(0, 200) });
    }
  }
  return sent;
}

/** The turn-off link's effect: pennyvault_nudge = false. */
export async function turnNudgeOff(userId: string): Promise<void> {
  await db.update(users).set({ pennyvaultNudge: false }).where(eq(users.id, userId));
}

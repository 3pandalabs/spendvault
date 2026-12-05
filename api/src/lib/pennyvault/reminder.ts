// PennyVault daily reminder timing (0023). Pure (no env/db).
// About 23.5 h after the last visit, only 9am–9pm local and outside quiet
// hours, at most once per local day, and not after ~3 days away.
import { PENNYVAULT_APP_URL } from "../insights/pennyNudge.js";
import type { PushPayload } from "../push/copy.js";

export const REMINDER_AFTER_MS = 23.5 * 3_600_000;
export const REMINDER_STOP_AFTER_MS = 72 * 3_600_000;
export const REMINDER_FROM_HOUR = 9; // inclusive
export const REMINDER_TO_HOUR = 21; // exclusive
/** POST /pennyvault/active writes at most this often per user. */
export const ACTIVE_WRITE_GAP_MS = 5 * 60_000;

export type QuietHours = { from: number; to: number } | null;

/** In quiet hours? from == to → none; from > to wraps midnight (22 → 8). */
export function inQuietHours(hour: number, q: QuietHours): boolean {
  if (!q || q.from === q.to) return false;
  return q.from < q.to ? hour >= q.from && hour < q.to : hour >= q.from || hour < q.to;
}

export type ReminderInput = {
  enabled: boolean;
  lastActiveAt: Date | null;
  lastReminder: string | null; // local date last sent
  localToday: string;
  localHour: number;
  quietHours: QuietHours;
  now: Date;
};

/** The local date to claim when a reminder is due now, else null. */
export function reminderDue(r: ReminderInput): string | null {
  if (!r.enabled || !r.lastActiveAt) return null;
  const away = r.now.getTime() - r.lastActiveAt.getTime();
  if (away < REMINDER_AFTER_MS || away >= REMINDER_STOP_AFTER_MS) return null;
  if (r.localHour < REMINDER_FROM_HOUR || r.localHour >= REMINDER_TO_HOUR) return null;
  if (inQuietHours(r.localHour, r.quietHours)) return null;
  if (r.lastReminder === r.localToday) return null;
  return r.localToday;
}

export const reminderPushPayload = (): PushPayload => ({
  title: "PennyVault",
  body: "Your PennyVault streak is waiting. Open PennyVault to keep it going.",
  url: PENNYVAULT_APP_URL,
  tag: "pennyvault-reminder",
});

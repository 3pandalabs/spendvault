// PennyVault push copy + the "streak at risk" test (0015). Pure (no env/db).
// Short and plain; never says "invest"; SpendVault never moves money.
import { PENNYVAULT_APP_URL } from "../insights/pennyNudge.js";
import { isDiscretionary } from "../insights/savingRules.js";
import { formatMoney, usable, type Txn } from "../insights/util.js";

export type PushPayload = { title: string; body: string; url: string; tag: string };

/** Streak-at-risk pushes go out from this local hour. */
export const STREAK_PUSH_LOCAL_HOUR = 18;
export const STREAK_PUSH_MIN_DAYS = 3;

export function weeklyPushPayload(total: number, currency: string): PushPayload {
  return {
    title: "PennyVault",
    body: `Your saving rules add up to ${formatMoney(total, currency)} this week. Move it to your goal account when you're ready.`,
    url: PENNYVAULT_APP_URL,
    tag: "pennyvault-weekly",
  };
}

export function streakPushPayload(days: number): PushPayload {
  return {
    title: "PennyVault",
    body: `Your ${days}-day no-spend streak is still going. Keep tonight spend-free to keep it.`,
    url: PENNYVAULT_APP_URL,
    tag: "pennyvault-streak",
  };
}

/** `POST /push/test`: fixed copy, no data. */
export const TEST_PUSH_PAYLOAD: PushPayload = { title: "PennyVault test", body: "Notifications are working.", url: PENNYVAULT_APP_URL, tag: "test" };

/** Streak ≥ 3 and no discretionary spend dated today yet (today can still keep it going). */
export function streakAtRisk(current: number, txns: readonly Txn[], currency: string, today: string): boolean {
  if (current < STREAK_PUSH_MIN_DAYS) return false;
  return !usable(txns, currency).some((t) => t.postedOn === today && isDiscretionary(t));
}

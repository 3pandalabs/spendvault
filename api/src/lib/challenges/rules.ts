// Friend challenges (0015, PennyVault): pure rules + the invite email. No env/db.
// What others see of a member is ONLY a display name, an integer percent and
// done/not done: never dollars, merchants, categories, rules or goal names.
import type { Mail } from "../mailer.js";
import { addDays, daysBetween } from "../insights/util.js";

export const CHALLENGE_KINDS = ["no_spend_days", "rule_hits", "goal_percent"] as const;
export type ChallengeKind = (typeof CHALLENGE_KINDS)[number];

export const CHALLENGE_NAME_MAX = 60;
export const CHALLENGE_MAX_DAYS = 90;
export const CHALLENGE_MAX_START_AHEAD = 30;
export const CHALLENGE_MAX_INVITES = 10;
export const CHALLENGE_MAX_OWNED = 10;
export const INVITES_PER_DAY = 20;
export const RULE_HITS_MAX_TARGET = 1000;
export const CHALLENGE_JOIN_URL = "https://pennyvault.3pandalabs.com/challenges/join";

export const KIND_LABELS: Record<ChallengeKind, string> = {
  no_spend_days: "no-spend days",
  rule_hits: "saving rule hits",
  goal_percent: "progress toward a goal",
};

/** Length in days, both ends included. */
export const challengeDays = (startsOn: string, endsOn: string) => daysBetween(startsOn, endsOn) + 1;

/** null when the dates are fine, else the error code. */
export function checkDates(startsOn: string, endsOn: string, today: string): "invalid_dates" | null {
  if (startsOn < today || startsOn > addDays(today, CHALLENGE_MAX_START_AHEAD)) return "invalid_dates";
  if (endsOn < startsOn || daysBetween(startsOn, endsOn) > CHALLENGE_MAX_DAYS) return "invalid_dates";
  return null;
}

export function validTarget(kind: ChallengeKind, target: number, startsOn: string, endsOn: string): boolean {
  if (!Number.isInteger(target) || target < 1) return false;
  if (kind === "no_spend_days") return target <= challengeDays(startsOn, endsOn);
  if (kind === "rule_hits") return target <= RULE_HITS_MAX_TARGET;
  return target <= 100;
}

/** Integer percent (0–100) and done. `value` = days / hits / goal percent. */
export function challengeProgress(value: number, target: number): { percent: number; done: boolean } {
  const v = Number.isFinite(value) && value > 0 ? value : 0;
  return { percent: Math.max(0, Math.min(100, Math.floor((100 * v) / target + 1e-9))), done: v >= target };
}

export function challengeStatus(startsOn: string, endsOn: string, today: string): "upcoming" | "active" | "ended" {
  return today < startsOn ? "upcoming" : today > endsOn ? "ended" : "active";
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim().slice(0, 120);

/**
 * The invite email: inviter's name, the challenge kind and dates, the join link.
 * No amounts; the challenge name is free text, so it is left out (shown after joining).
 */
export function challengeInviteMail(to: string, inviterName: string, c: { kind: ChallengeKind; startsOn: string; endsOn: string }, token: string): Mail {
  const who = oneLine(inviterName) || "A friend";
  const url = `${CHALLENGE_JOIN_URL}?t=${encodeURIComponent(token)}`;
  const text =
    `${who} invited you to a PennyVault challenge (${KIND_LABELS[c.kind]}, ${c.startsOn} to ${c.endsOn}). ` +
    `Friends only see each other's progress as a percent, never amounts or what you bought.`;
  const footer = "To join, sign in to PennyVault with this email address and press Join. If you weren't expecting this, ignore it. PennyVault never moves or holds money.";
  return {
    to,
    subject: `${who} invited you to a PennyVault challenge`,
    text: `${text}\n\nJoin the challenge:\n${url}\n\n${footer}`,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;max-width:520px;">
  <p style="font-size:15px;line-height:1.6;">${esc(text)}</p>
  <p style="margin:24px 0;"><a href="${esc(url)}" style="background:#047857;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block;">Join the challenge</a></p>
  <p style="font-size:13px;line-height:1.6;color:#6b7280;">Button not working? Copy this link into your browser:<br><span style="word-break:break-all;">${esc(url)}</span></p>
  <p style="font-size:13px;line-height:1.6;color:#6b7280;">${esc(footer)}</p>
</div>`,
  };
}

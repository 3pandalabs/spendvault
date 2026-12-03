// PennyVault weekly nudge (0013): an opt-in email on Sunday evening saying what
// the user's saving rules add up to this week. Pure (no env/db): the caller
// passes URLs and the key. SpendVault never moves money; the copy only says
// "move it when you're ready" and never mentions investing.

import { decrypt, encrypt } from "../crypto.js";
import type { Mail } from "../mailer.js";
import { formatMoney } from "./util.js";
import { weekStart } from "./savingRules.js";

export const PENNYVAULT_APP_URL = "https://pennyvault.3pandalabs.com/app";
/** Sent on Sunday from this local hour (the week is nearly over, so "this week" is true). */
export const NUDGE_LOCAL_HOUR = 17;

const isSunday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;

/** The week key (its Monday) when a nudge is due now, else null. */
export function nudgeWeekDue(u: { pennyvaultNudge: boolean; lastPennyvaultNudge: string | null }, today: string, localHour: number): string | null {
  if (!u.pennyvaultNudge || !isSunday(today) || localHour < NUDGE_LOCAL_HOUR) return null;
  const key = weekStart(today);
  return u.lastPennyvaultNudge === key ? null : key;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function buildNudgeMail(to: string, displayName: string, total: number, currency: string, urls: { app: string; off: string }): Mail {
  const amount = formatMoney(total, currency);
  const line = `Your saving rules add up to ${amount} this week. Move it to your goal account when you're ready.`;
  const hi = `Hi ${displayName || "there"},`;
  const footer = "You get this because the weekly PennyVault nudge is on. Turn it off:";
  return {
    to,
    subject: `Your saving rules: ${amount} this week`,
    text: `${hi}\n\n${line}\n\nOpen PennyVault:\n${urls.app}\n\nSpendVault keeps the tally; it never moves money for you.\n\n${footer} ${urls.off}`,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;max-width:560px;">
  <p style="font-size:15px;line-height:1.6;">${esc(hi)}</p>
  <p style="font-size:15px;line-height:1.6;">${esc(line)}</p>
  <p style="margin:24px 0;"><a href="${esc(urls.app)}" style="background:#047857;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block;">Open PennyVault</a></p>
  <p style="font-size:13px;line-height:1.6;color:#6b7280;">SpendVault keeps the tally; it never moves money for you.</p>
  <p style="font-size:13px;line-height:1.6;color:#6b7280;">You get this because the weekly PennyVault nudge is on. <a href="${esc(urls.off)}">Turn it off</a>.</p>
</div>`,
  };
}

// ---------------------------------------------------------------- turn-off token

const PREFIX = "nudge-off.";

/** Opaque turn-off token: AES-GCM of the user id (no expiry, like any unsubscribe link). */
export const makeNudgeOffToken = (userId: string, key: string) => encrypt(`${PREFIX}${userId}`, key).toString("base64url");

/** The user id, or null when the token is missing or forged. */
export function readNudgeOffToken(token: string | undefined, key: string): string | null {
  if (!token || token.length > 400) return null;
  try {
    const s = decrypt(Buffer.from(token, "base64url"), key).toString("utf8");
    return s.startsWith(PREFIX) && s.length > PREFIX.length ? s.slice(PREFIX.length) : null;
  } catch {
    return null;
  }
}

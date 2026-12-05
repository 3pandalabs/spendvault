// PennyVault partner + friends (0023): friend-streak math, the opaque
// unsubscribe token and every email. Pure (no env/db). Emails NEVER carry an
// amount, merchant, goal name or rule: display names and event kinds only.
import { decrypt, encrypt } from "../crypto.js";
import { addDays } from "../insights/util.js";
import type { Mail } from "../mailer.js";

export const MAX_FRIENDS = 5;
export const INVITE_TTL_MS = 14 * 24 * 3_600_000;
/** Partner + friend invite emails per user per rolling 24 h (in-process). */
export const SOCIAL_INVITES_PER_DAY = 10;
export const FRIEND_STREAK_WINDOW_DAYS = 120;

export const PARTNER_ACCEPT_URL = "https://pennyvault.3pandalabs.com/partner/accept";
export const FRIEND_JOIN_URL = "https://pennyvault.3pandalabs.com/friends/join";
export const PENNYVAULT_HOME = "https://pennyvault.3pandalabs.com/app";

export const PARTNER_EVENTS = ["streak_broken", "rules_paused", "maybuy_bought_early"] as const;
export type PartnerEvent = (typeof PARTNER_EVENTS)[number];

// ---------------------------------------------------------------- friend streak

export type FriendStreakView = { current: number; best: number; alive: boolean; meActiveToday: boolean; friendActiveToday: boolean };

/**
 * Days both people were active, counted from `since`. `current` ends today
 * when both are active today, else yesterday (today can still keep it going).
 * `meToday`/`friendToday` = each one's own local today.
 */
export function friendStreak(mine: ReadonlySet<string>, theirs: ReadonlySet<string>, since: string, meToday: string, friendToday: string): FriendStreakView {
  // The pair's "today" is the earlier of the two local dates (nobody gets a day the other hasn't reached).
  const today = meToday < friendToday ? meToday : friendToday;
  const both = (d: string) => d >= since && mine.has(d) && theirs.has(d);
  const meActiveToday = mine.has(meToday);
  const friendActiveToday = theirs.has(friendToday);
  let current = 0;
  for (let d = both(today) ? today : addDays(today, -1); both(d); d = addDays(d, -1)) current++;
  let best = current;
  let run = 0;
  const start = addDays(today, -FRIEND_STREAK_WINDOW_DAYS) > since ? addDays(today, -FRIEND_STREAK_WINDOW_DAYS) : since;
  for (let d = start; d <= today; d = addDays(d, 1)) {
    run = both(d) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return { current, best, alive: current > 0, meActiveToday, friendActiveToday };
}

/** Friend slots a user uses: pending invites they sent + accepted friendships. */
export const friendSlotsUsed = (pendingSent: number, active: number) => pendingSent + active;
export const hasFriendSlot = (pendingSent: number, active: number) => friendSlotsUsed(pendingSent, active) < MAX_FRIENDS;

// ---------------------------------------------------------------- unsubscribe token

const PREFIX = "pv-social.";
export type UnsubTarget = { kind: "partner" | "friend"; id: string };

/** Opaque, no expiry (like any unsubscribe link): AES-GCM of kind + row id. */
export const makeUnsubToken = (t: UnsubTarget, key: string) => encrypt(`${PREFIX}${t.kind}.${t.id}`, key).toString("base64url");

export function readUnsubToken(token: string | undefined, key: string): UnsubTarget | null {
  if (!token || token.length > 400) return null;
  try {
    const s = decrypt(Buffer.from(token, "base64url"), key).toString("utf8");
    const m = s.match(/^pv-social\.(partner|friend)\.([0-9a-f-]{36})$/);
    return m ? { kind: m[1] as UnsubTarget["kind"], id: m[2] } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- emails

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim().slice(0, 80);

function mail(to: string, subject: string, paragraphs: string[], button: { label: string; url: string } | null, unsubUrl: string, unsubLabel: string): Mail {
  const footer = `PennyVault never moves or holds money, and never shares amounts.`;
  const text = [...paragraphs, button ? `${button.label}:\n${button.url}` : "", `${unsubLabel}: ${unsubUrl}`, footer].filter(Boolean).join("\n\n");
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;max-width:520px;">
${paragraphs.map((p) => `  <p style="font-size:15px;line-height:1.6;">${esc(p)}</p>`).join("\n")}
${button ? `  <p style="margin:24px 0;"><a href="${esc(button.url)}" style="background:#047857;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block;">${esc(button.label)}</a></p>\n  <p style="font-size:13px;line-height:1.6;color:#6b7280;">Button not working? Copy this link into your browser:<br><span style="word-break:break-all;">${esc(button.url)}</span></p>` : ""}
  <p style="font-size:13px;line-height:1.6;color:#6b7280;">${esc(footer)} <a href="${esc(unsubUrl)}">${esc(unsubLabel)}</a>.</p>
</div>`;
  return { to, subject, text, html };
}

export function partnerInviteMail(to: string, inviterName: string, token: string, unsubUrl: string): Mail {
  const who = oneLine(inviterName) || "A friend";
  const url = `${PARTNER_ACCEPT_URL}?t=${encodeURIComponent(token)}`;
  return mail(
    to,
    `${who} asked you to be their PennyVault saving partner`,
    [
      `${who} is building a saving habit with PennyVault and asked you to cheer them on.`,
      `If you accept, we'll email you only when their saving streak breaks, when they pause a saving rule, or when they buy something on their wait-before-you-buy list early. You'll never see amounts, balances, purchases or goal names.`,
      `You don't need a PennyVault account. You can stop at any time with the link at the bottom of every email.`,
    ],
    { label: "Accept", url },
    unsubUrl,
    "Decline / unsubscribe",
  );
}

export function partnerEventMail(to: string, ownerName: string, event: PartnerEvent, unsubUrl: string): Mail {
  const who = oneLine(ownerName) || "Your friend";
  const body: Record<PartnerEvent, string> = {
    streak_broken: `${who}'s saving streak just ended. A kind word can help them start again.`,
    rules_paused: `${who} paused one of their saving rules.`,
    maybuy_bought_early: `${who} decided to buy something on their Maybuy list before the wait they set was over.`,
  };
  return mail(to, `PennyVault: news from ${who}`, [body[event], `You get this because you're ${who}'s PennyVault saving partner.`], null, unsubUrl, "Stop being their partner (unsubscribe)");
}

export function partnerPushBody(ownerName: string, event: PartnerEvent): string {
  const who = oneLine(ownerName) || "Your friend";
  return event === "streak_broken"
    ? `${who}'s saving streak just ended. Send them a kind word.`
    : event === "rules_paused"
      ? `${who} paused one of their saving rules.`
      : `${who} bought something on their Maybuy list early.`;
}

export function friendInviteMail(to: string, inviterName: string, token: string, unsubUrl: string): Mail {
  const who = oneLine(inviterName) || "A friend";
  const url = `${FRIEND_JOIN_URL}?t=${encodeURIComponent(token)}`;
  return mail(
    to,
    `${who} wants to start a PennyVault friend streak with you`,
    [
      `${who} invited you to a friend streak on PennyVault: it grows each day you both save something or log a saving habit.`,
      `Friends only see each other's display name and streak days, never amounts or what you bought.`,
      `To join, sign in to PennyVault with this email address and press Join. If you weren't expecting this, ignore it.`,
    ],
    { label: "Join", url },
    unsubUrl,
    "Decline this invite",
  );
}

// PennyVault batch 4B (0023) pure logic: state schema + merge + 16 KB cap, the
// weekly saving streak, daily weekends-off + repaired days, fresh breaks, the
// 48 h repair window and its condition, milestone tiers + the earned-freeze cap,
// the friend streak, the unsubscribe token, partner emails (no amounts) and the
// reminder timing window.
import { describe, expect, it } from "vitest";
import { checkState, mergePatch, parseIfMatch, STATE_MAX_BYTES, stateBytes, stateSettings } from "../../src/lib/pennyvault/state.js";
import {
  earnedLeft,
  freshBreak,
  grantNewTiers,
  repairConditionMet,
  repairWindow,
  tiersReached,
  weeklyFreezeTarget,
  weeklyStreak,
} from "../../src/lib/pennyvault/streaks.js";
import { friendStreak, friendInviteMail, hasFriendSlot, makeUnsubToken, MAX_FRIENDS, partnerEventMail, partnerInviteMail, PARTNER_EVENTS, readUnsubToken } from "../../src/lib/pennyvault/social.js";
import { inQuietHours, reminderDue, type ReminderInput } from "../../src/lib/pennyvault/reminder.js";
import { dailyStreakDetail, noSpendStreak } from "../../src/lib/insights/savingRules.js";
import type { Txn } from "../../src/lib/insights/util.js";

describe("state store", () => {
  it("accepts the documented shape and rejects unknown keys at every level", () => {
    const ok = checkState({
      streak: { type: "weekly", weekendsOff: true, weeklyBar: 25.5 },
      milestones: { reached: ["daily_7"] },
      quests: { items: [{ id: "first-save", progress: 1, done: true, doneOn: "2026-12-01" }] },
      points: { total: 120 },
      reminders: { enabled: true, quietHours: { from: 22, to: 7 } },
    });
    expect(ok.ok).toBe(true);
    expect(checkState({ coins: 5 }).ok).toBe(false);
    expect(checkState({ streak: { type: "daily", extra: 1 } }).ok).toBe(false);
    expect(checkState({ reminders: { quietHours: { from: 1, to: 2, x: 3 } } }).ok).toBe(false);
    expect(checkState({ points: { total: 1.5 } }).ok).toBe(false);
    expect(checkState({ points: { total: -1 } }).ok).toBe(false);
    expect(checkState({ streak: { weeklyBar: 0 } }).ok).toBe(false);
    expect(checkState({ streak: { weeklyBar: 1.234 } }).ok).toBe(false);
    expect(checkState({ streak: { type: "monthly" } }).ok).toBe(false);
    expect(checkState({ quests: { items: [{ id: "a" }, { id: "a" }] } }).ok).toBe(false);
    const bad = checkState({ streak: { nope: true } });
    expect(bad.ok === false && bad.error === "invalid_state" && bad.issues.length > 0).toBe(true);
  });

  it("enforces the 16 KB cap on the merged document", () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ id: `q${String(i).padStart(3, "0")}-${"x".repeat(35)}`, progress: 10000, done: false, doneOn: "2026-12-04" }));
    expect(stateBytes({ quests: { items } })).toBeGreaterThan(STATE_MAX_BYTES);
    const r = checkState({ quests: { items } });
    expect(r.ok === false && r.error).toBe("state_too_large");
    expect(checkState({ quests: { items: items.slice(0, 100) } }).ok).toBe(true);
  });

  it("merges like RFC 7386 (null deletes, arrays replace) and ignores prototype keys", () => {
    const doc = { streak: { type: "weekly", weeklyBar: 20 }, milestones: { reached: ["a", "b"] } };
    expect(mergePatch(doc, { streak: { weeklyBar: null, weekendsOff: true }, milestones: { reached: ["c"] } })).toEqual({
      streak: { type: "weekly", weekendsOff: true },
      milestones: { reached: ["c"] },
    });
    expect(mergePatch(doc, { streak: null })).toEqual({ milestones: { reached: ["a", "b"] } });
    const polluted = mergePatch({}, JSON.parse('{"__proto__":{"x":1}}')) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.keys(polluted)).toEqual([]);
  });

  it("parses If-Match and fills defaults", () => {
    expect(parseIfMatch(undefined)).toBeUndefined();
    expect(parseIfMatch("3")).toBe(3);
    expect(parseIfMatch('"7"')).toBe(7);
    expect(parseIfMatch('W/"2"')).toBe(2);
    expect(parseIfMatch("abc")).toBeNaN();
    expect(stateSettings({})).toEqual({ type: "daily", weekendsOff: false, weeklyBar: null, remindersEnabled: false, quietHours: null });
  });
});

// Wednesday 2026-12-09; this week = Dec 7; last complete week = Nov 30.
const TODAY = "2026-12-09";

describe("weekly saving streak", () => {
  const rows = [
    { date: "2026-11-16", amount: 30 }, // week Nov 16: 30 + 25 = 55 ≥ 50
    { date: "2026-11-18", amount: 25 },
    { date: "2026-11-24", amount: 60 }, // week Nov 23
    { date: "2026-12-01", amount: 70 }, // week Nov 30
    { date: "2026-12-02", amount: -30 }, // withdrawal → 40 < 50
    { date: "2026-12-08", amount: 50 }, // this week, met
  ];

  it("counts weeks at or over the user's own bar; the current week only adds", () => {
    const w = weeklyStreak(rows.filter((r) => r.date < "2026-12-01"), 50, TODAY);
    // Nov 16, Nov 23 met; Nov 30 has nothing → broken.
    expect(w.current).toBe(0);
    expect(w.best).toBe(2);
    expect(w.lastBreak).toEqual({ week: "2026-11-30", previousLength: 2 });
    const full = weeklyStreak(rows, 50, TODAY);
    expect(full.thisWeekMet).toBe(true);
    expect(full.thisWeekPercent).toBe(100);
    expect(full.current).toBe(1); // Nov 30 net 40 < 50 → run ended; this week counts
    expect(full.lastBreak).toEqual({ week: "2026-11-30", previousLength: 2 });
  });

  it("a frozen/repaired week counts and heals the run", () => {
    const w = weeklyStreak(rows, 50, TODAY, ["2026-11-30"]);
    expect(w.current).toBe(4);
    expect(w.lastBreak).toBeNull();
  });

  it("no bar → no weekly streak; weeks before the first contribution don't count", () => {
    expect(weeklyStreak(rows, null, TODAY)).toMatchObject({ barSet: false, current: 0, thisWeekPercent: 0 });
    const w = weeklyStreak([{ date: "2026-12-07", amount: 10 }], 50, TODAY);
    expect(w).toMatchObject({ current: 0, best: 0, thisWeekMet: false, thisWeekPercent: 20, lastBreak: null });
  });

  it("only a miss in the LAST complete week is a fresh break; short runs don't count", () => {
    const old = weeklyStreak([{ date: "2026-11-02", amount: 60 }, { date: "2026-11-09", amount: 60 }], 50, TODAY);
    expect(old.lastBreak).toBeNull(); // missed Nov 16, two weeks ago
    expect(freshBreak("weekly", { week: "2026-11-30", previousLength: 1 }, TODAY)).toBeNull();
    expect(freshBreak("weekly", { week: "2026-11-30", previousLength: 2 }, TODAY)).toEqual({ missed: "2026-11-30", previousLength: 2 });
  });

  it("weekly freeze target = latest missed complete week, else this week", () => {
    expect(weeklyFreezeTarget(rows, 50, TODAY, [])).toBe("2026-11-30");
    expect(weeklyFreezeTarget(rows, 50, TODAY, ["2026-11-30"])).toBe("2026-12-07");
    expect(weeklyFreezeTarget(rows, 50, TODAY, ["2026-11-30", "2026-12-07"])).toBeNull();
  });
});

const txn = (postedOn: string, category: string, i: number): Txn =>
  ({ id: `t${i}`, postedOn, category, amount: 10, currency: "USD", direction: "debit", merchant: "M", supersededBy: null, accountId: null }) as unknown as Txn;

describe("daily streak options", () => {
  // Sat Dec 5 has a coffee; Tue Dec 8 is the last row (essential).
  const txns = [txn("2026-11-30", "groceries", 1), txn("2026-12-05", "dining", 2), txn("2026-12-08", "groceries", 3)];

  it("matches noSpendStreak without options", () => {
    const d = dailyStreakDetail(txns, "USD", TODAY);
    expect({ current: d.current, best90: d.best90, through: d.through }).toEqual(noSpendStreak(txns, "USD", TODAY));
    expect(d.current).toBe(3); // Dec 6, 7, 8
    expect(d.lastBreak).toEqual({ day: "2026-12-05", previousLength: 5 });
  });

  it("weekendsOff skips Saturday and Sunday (spend on them never breaks)", () => {
    const d = dailyStreakDetail(txns, "USD", TODAY, { weekendsOff: true });
    expect(d.current).toBe(7); // Nov 30..Dec 4 (5) + Dec 7, 8
    expect(d.lastBreak).toBeNull();
  });

  it("a repaired day counts as spend-free", () => {
    expect(dailyStreakDetail(txns, "USD", TODAY, { frozenDays: ["2026-12-05"] }).current).toBe(9);
    expect(noSpendStreak(txns, "USD", TODAY, [], ["2026-12-05"]).current).toBe(9);
  });

  it("daily breaks are fresh for 2 days and need a run of ≥ 3", () => {
    expect(freshBreak("daily", { day: "2026-12-07", previousLength: 5 }, TODAY)).toEqual({ missed: "2026-12-07", previousLength: 5 });
    expect(freshBreak("daily", { day: "2026-12-06", previousLength: 5 }, TODAY)).toBeNull();
    expect(freshBreak("daily", { day: "2026-12-08", previousLength: 2 }, TODAY)).toBeNull();
  });
});

describe("repair window", () => {
  const brokenAt = new Date("2026-12-08T15:00:00Z");
  it("is open for 48 h from brokenAt and closed after", () => {
    expect(repairWindow(brokenAt, new Date("2026-12-10T14:59:00Z")).open).toBe(true);
    expect(repairWindow(brokenAt, new Date("2026-12-10T15:00:00Z")).open).toBe(false);
    expect(repairWindow(brokenAt, brokenAt).expiresAt.toISOString()).toBe("2026-12-10T15:00:00.000Z");
  });
  it("needs a real action since the break", () => {
    expect(repairConditionMet("daily", { contributions: [], habitLogs: 0 }, null)).toBe(false);
    expect(repairConditionMet("daily", { contributions: [-5], habitLogs: 0 }, null)).toBe(false);
    expect(repairConditionMet("daily", { contributions: [], habitLogs: 1 }, null)).toBe(true);
    expect(repairConditionMet("daily", { contributions: [3], habitLogs: 0 }, null)).toBe(true);
    expect(repairConditionMet("weekly", { contributions: [30, 19.99], habitLogs: 5 }, 50)).toBe(false);
    expect(repairConditionMet("weekly", { contributions: [30, 20], habitLogs: 0 }, 50)).toBe(true);
    expect(repairConditionMet("weekly", { contributions: [100], habitLogs: 0 }, null)).toBe(false);
  });
});

describe("milestones + earned freezes", () => {
  it("tiers by streak length", () => {
    expect(tiersReached("daily", 6)).toEqual([]);
    expect(tiersReached("daily", 30)).toEqual(["daily_7", "daily_14", "daily_30"]);
    expect(tiersReached("weekly", 13)).toEqual(["weekly_4", "weekly_8", "weekly_13"]);
  });
  it("each new tier grants one freeze while fewer than 3 are held", () => {
    expect(grantNewTiers(["daily_7", "daily_14", "daily_30", "daily_60"], 0).map((g) => g.granted)).toEqual([true, true, true, false]);
    expect(grantNewTiers(["weekly_4"], 3)[0].granted).toBe(false);
    expect(grantNewTiers(["weekly_4"], 2)[0].granted).toBe(true);
    expect(earnedLeft(5, 1)).toBe(3);
    expect(earnedLeft(2, 2)).toBe(0);
    expect(earnedLeft(1, 3)).toBe(0);
  });
});

describe("friend streak", () => {
  const set = (...d: string[]) => new Set(d);
  it("is alive while both were active each day; today extends only when both did", () => {
    const a = set("2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09");
    const b = set("2026-12-07", "2026-12-08");
    expect(friendStreak(a, b, "2026-12-01", TODAY, TODAY)).toEqual({ current: 2, best: 2, alive: true, meActiveToday: true, friendActiveToday: false });
    const b2 = set("2026-12-07", "2026-12-08", "2026-12-09");
    expect(friendStreak(a, b2, "2026-12-01", TODAY, TODAY).current).toBe(3);
    expect(friendStreak(a, set("2026-12-07"), "2026-12-01", TODAY, TODAY)).toMatchObject({ current: 0, alive: false, best: 1 });
  });
  it("counts only from the day they became friends", () => {
    const a = set("2026-12-06", "2026-12-07", "2026-12-08");
    expect(friendStreak(a, a, "2026-12-08", TODAY, TODAY).current).toBe(1);
  });
  it("caps friends at 5 (pending sent invites count)", () => {
    expect(MAX_FRIENDS).toBe(5);
    expect(hasFriendSlot(2, 2)).toBe(true);
    expect(hasFriendSlot(3, 2)).toBe(false);
    expect(hasFriendSlot(0, 5)).toBe(false);
  });
});

describe("partner + friend emails", () => {
  const key = "1".repeat(64);
  it("unsubscribe tokens round-trip and reject forgeries", () => {
    const id = "6f1c1d2e-0000-4000-8000-000000000001";
    expect(readUnsubToken(makeUnsubToken({ kind: "partner", id }, key), key)).toEqual({ kind: "partner", id });
    expect(readUnsubToken(makeUnsubToken({ kind: "friend", id }, key), "2".repeat(64))).toBeNull();
    expect(readUnsubToken("garbage", key)).toBeNull();
  });
  it("never carry amounts and always carry the unsubscribe link", () => {
    const unsub = "https://api.example/pennyvault/unsubscribe?t=abc";
    const mails = [partnerInviteMail("p@example.com", "Ana", "tok-1234567890", unsub), friendInviteMail("f@example.com", "Ana", "tok-1234567890", unsub), ...PARTNER_EVENTS.map((e) => partnerEventMail("p@example.com", "Ana", e, unsub))];
    for (const m of mails) {
      for (const body of [m.text, m.html, m.subject]) {
        expect(body).not.toMatch(/[$₹€£]/);
        expect(body).not.toMatch(/\d+\.\d{2}/);
      }
      expect(m.text).toContain(unsub);
      expect(m.html).toContain(unsub.replace(/&/g, "&amp;"));
    }
  });
});

describe("reminder timing", () => {
  const base: ReminderInput = {
    enabled: true,
    lastActiveAt: new Date("2026-12-08T15:00:00Z"),
    lastReminder: null,
    localToday: "2026-12-09",
    localHour: 10,
    quietHours: null,
    now: new Date("2026-12-09T14:30:00Z"), // 23.5 h later
  };
  it("is due ~23.5 h after the last visit, 9am–9pm, once per local day", () => {
    expect(reminderDue(base)).toBe("2026-12-09");
    expect(reminderDue({ ...base, now: new Date("2026-12-09T14:29:00Z") })).toBeNull();
    expect(reminderDue({ ...base, localHour: 8 })).toBeNull();
    expect(reminderDue({ ...base, localHour: 21 })).toBeNull();
    expect(reminderDue({ ...base, localHour: 20 })).toBe("2026-12-09");
    expect(reminderDue({ ...base, lastReminder: "2026-12-09" })).toBeNull();
    expect(reminderDue({ ...base, now: new Date("2026-12-11T15:00:00Z") })).toBeNull(); // ≥ 72 h away: stop
  });
  it("respects the switch, a missing visit and quiet hours", () => {
    expect(reminderDue({ ...base, enabled: false })).toBeNull();
    expect(reminderDue({ ...base, lastActiveAt: null })).toBeNull();
    expect(reminderDue({ ...base, quietHours: { from: 9, to: 12 } })).toBeNull();
    expect(inQuietHours(23, { from: 22, to: 7 })).toBe(true);
    expect(inQuietHours(6, { from: 22, to: 7 })).toBe(true);
    expect(inQuietHours(7, { from: 22, to: 7 })).toBe(false);
    expect(inQuietHours(10, { from: 5, to: 5 })).toBe(false);
  });
});

// PennyVault batch 4B (0023) on PGlite with every migration and the real routes:
// state store (merge, versions, validation, size), partner invite → accept →
// events (no amounts, unsubscribe link) → leave/revoke/unsubscribe, the daily and
// weekly repair window (inside, after 48 h, can't be faked), earned/monthly
// freezes, friend cap + liveness, last-active and the daily reminder push.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Mail } from "../../src/lib/mailer.js";
import type { PushRequest } from "../../src/lib/push/webPush.js";

await vi.hoisted(async () => {
  const { createECDH } = await import("node:crypto");
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.API_ORIGIN = "https://api.spendvault.test";
  process.env.BILLING = "off";
  process.env.MAILER_URL = "";
  process.env.ANTHROPIC_API_KEY = "";
  process.env.VAPID_PUBLIC_KEY = ecdh.getPublicKey().toString("base64url");
  process.env.VAPID_PRIVATE_KEY = ecdh.getPrivateKey().toString("base64url");
  process.env.VAPID_SUBJECT = "mailto:3pandas@3pandalabs.com";
});

const sent: Mail[] = [];
vi.mock("../../src/lib/mailer.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/lib/mailer.js")>();
  return {
    ...orig,
    sendMail: vi.fn(async (messages: Mail[]) => {
      sent.push(...messages);
      return { delivered: messages.length, failed: 0, skipped: 0 };
    }),
  };
});

const pushed: PushRequest[] = [];
vi.mock("../../src/lib/push/transport.js", () => ({
  postPush: vi.fn(async (req: PushRequest) => {
    pushed.push(req);
    return 201;
  }),
}));

vi.mock("../../src/db/index.js", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../../src/db/schema.js");
  const client = new PGlite();
  const db = drizzle(client, { schema });
  return { db, pool: { end: async () => client.close() }, schema };
});

import { createECDH, randomBytes } from "node:crypto";
import Fastify, { type FastifyError } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import { accounts, goalContributions, pennyvaultPartners, pennyvaultStreakBreaks, pushSubscriptions, savingRuleLogs, savingRules, savingsGoals, streakFreezes, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { addDays } from "../../src/lib/insights/util.js";
import { weekStart } from "../../src/lib/insights/savingRules.js";
import { todayFor } from "../../src/lib/userTime.js";
import { repairStreak, resetSocialInviteBudget, sweepPartnerStreaks } from "../../src/lib/pennyvault/db.js";
import { sendPennyPushes } from "../../src/lib/push/db.js";
import { pennyvaultRoutes } from "../../src/routes/pennyvault.js";
import { savingRuleRoutes } from "../../src/routes/savingRules.js";

async function buildApp() {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  app.setErrorHandler((err: FastifyError, _req, reply) => {
    if (err instanceof DomainError) return reply.code(err.status).send({ error: err.message, code: err.code });
    if (err.validation) return reply.code(400).send({ error: err.message || "invalid_request", code: "VALIDATION" });
    return reply.code(err.statusCode ?? 500).send({ error: String(err.message) });
  });
  await app.register(pennyvaultRoutes);
  await app.register(savingRuleRoutes);
  await app.ready();
  return app;
}

type Who = { id: string; email: string; goal: string; auth: Record<string, string> };
let n = 0;
async function makeUser(email: string, name: string): Promise<Who> {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: name, inboundToken: `pv4b${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  const [g] = await db.insert(savingsGoals).values({ userId: u.id, name: "Secret goal name", targetAmount: "1000", currency: "USD" }).returning();
  return { id: u.id, email, goal: g.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}
const contribute = (w: Who, amount: string, on: string, createdAt = new Date()) => db.insert(goalContributions).values({ goalId: w.goal, userId: w.id, amount, contributedOn: on, createdAt });

const today = todayFor({ timezone: "America/New_York" });
let app: Awaited<ReturnType<typeof buildApp>>;
const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, who?: Who | null, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...(who ? who.auth : {}), ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });

/** Nothing a partner/friend sees or gets may carry money, the goal name or a merchant. */
const assertNoAmounts = (s: string) => {
  expect(s).not.toMatch(/[$₹€£]/);
  expect(s).not.toMatch(/\d+\.\d{2}\b/);
  expect(s).not.toContain("Secret goal name");
  expect(s).not.toContain("Blue Bottle");
};

async function spendTimeline(w: Who) {
  // Groceries 8 days ago (essential, starts the data), coffee yesterday → a 7-day run broke yesterday.
  const [acct] = await db.insert(accounts).values({ userId: w.id, institution: "chase", kind: "credit_card", last4: "4444", currency: "USD" }).returning();
  const rows = [
    { d: addDays(today, -8), merchant: "Kroger", category: "groceries", amount: "81.23" },
    { d: addDays(today, -1), merchant: "Blue Bottle", category: "dining", amount: "6.57" },
  ];
  for (const [i, r] of rows.entries()) {
    await db.insert(transactions).values({ userId: w.id, accountId: acct.id, postedOn: r.d, descriptionRaw: r.merchant.toUpperCase(), merchant: r.merchant, amount: r.amount, currency: "USD", direction: "debit", category: r.category, fingerprint: `pv4b-${w.id}-${i}`, sourceKind: "manual" });
  }
}

let ana: Who, pal: Who, fay: Who, wes: Who, ben: Who, cy: Who, rex: Who;

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  ana = await makeUser("ana-4b@example.com", "Ana");
  pal = await makeUser("pal-4b@example.com", "Pal");
  fay = await makeUser("fay-4b@example.com", "Fay");
  wes = await makeUser("wes-4b@example.com", "Wes");
  ben = await makeUser("Ben-4b@example.com", "Ben");
  cy = await makeUser("cy-4b@example.com", "Cy");
  rex = await makeUser("rex-4b@example.com", "Rex");
  await spendTimeline(ana);
  await spendTimeline(fay);
  await db.insert(savingRules).values({ userId: ana.id, goalId: ana.goal, kind: "per_purchase", match: "Blue Bottle", amount: "2", startsOn: addDays(today, -10) });
});

describe("state store", () => {
  it("merges, versions, validates and caps the document", async () => {
    expect((await call("GET", "/pennyvault/state", wes)).json()).toEqual({ version: 0, updatedAt: null, state: {} });
    const a = await call("PATCH", "/pennyvault/state", wes, { state: { streak: { type: "weekly", weeklyBar: 40 }, points: { total: 10 } } });
    expect(a.statusCode).toBe(200);
    expect(a.json()).toMatchObject({ version: 1, state: { streak: { type: "weekly", weeklyBar: 40 }, points: { total: 10 } } });
    // Stale version → 409 with the current document.
    const stale = await call("PATCH", "/pennyvault/state", wes, { version: 0, state: { points: { total: 99 } } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: "version_conflict", version: 1, state: { points: { total: 10 } } });
    // If-Match works; null deletes; arrays replace.
    const b = await call("PATCH", "/pennyvault/state", wes, { state: { points: null, streak: { weeklyBar: 50 } } }, { "if-match": '"1"' });
    expect(b.json()).toMatchObject({ version: 2, state: { streak: { type: "weekly", weeklyBar: 50 } } });
    expect(b.json().state.points).toBeUndefined();
    expect((await call("PATCH", "/pennyvault/state", wes, { version: 2, state: {} }, { "if-match": "1" })).json().error).toBe("version_mismatch");
    // Unknown keys (top level or nested) → 400, nothing stored.
    const bad = await call("PATCH", "/pennyvault/state", wes, { state: { streak: { colour: "red" } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("invalid_state");
    expect((await call("PATCH", "/pennyvault/state", wes, { state: { prizes: 1 } })).json().error).toBe("invalid_state");
    const items = Array.from({ length: 200 }, (_, i) => ({ id: `q${String(i).padStart(3, "0")}-${"x".repeat(35)}`, progress: 10000, done: false, doneOn: "2026-12-04" }));
    const big = await call("PATCH", "/pennyvault/state", wes, { state: { quests: { items } } });
    expect(big.statusCode).toBe(400);
    expect(big.json().error).toBe("state_too_large");
    expect((await call("GET", "/pennyvault/state", wes)).json().version).toBe(2);
  });
});

describe("accountability partner", () => {
  it("invites by email, previews and accepts without auth, then links when signed in", async () => {
    resetSocialInviteBudget();
    expect((await call("POST", "/pennyvault/partner/invite", ana, { email: "ANA-4b@example.com" })).json().error).toBe("cannot_invite_self");
    const inv = await call("POST", "/pennyvault/partner/invite", ana, { email: "stranger@example.com" });
    expect(inv.statusCode).toBe(201);
    const first = sent.at(-1)!;
    assertNoAmounts(first.text + first.html + first.subject);
    expect(first.text).toContain("https://api.spendvault.test/pennyvault/unsubscribe?t=");
    // Re-invite replaces the pending one (old link dead).
    const oldToken = decodeURIComponent(inv.json().joinUrl.split("t=")[1]);
    const inv2 = await call("POST", "/pennyvault/partner/invite", ana, { email: "pal-4b@example.com" });
    expect(inv2.json().partner).toMatchObject({ email: "pal-4b@example.com", status: "invited", displayName: null });
    expect((await call("POST", "/pennyvault/partner/accept", null, { token: oldToken })).json().error).toBe("invalid_or_expired_token");
    const token = decodeURIComponent(sent.at(-1)!.text.match(/partner\/accept\?t=([^\s]+)/)![1]);
    const prev = await call("GET", `/pennyvault/partner/preview?t=${encodeURIComponent(token)}`);
    expect(prev.json()).toEqual({ ownerDisplayName: "Ana", events: ["streak_broken", "rules_paused", "maybuy_bought_early"] });
    expect((await call("POST", "/pennyvault/partner/accept", ana, { token })).json().error).toBe("cannot_accept_own");
    const acc = await call("POST", "/pennyvault/partner/accept", pal, { token });
    expect(acc.json()).toEqual({ ownerDisplayName: "Ana", linkedAccount: true });
    expect((await call("GET", "/pennyvault/partner", ana)).json().partner).toMatchObject({ status: "active", displayName: "Pal" });
    expect((await call("GET", "/pennyvault/partner", pal)).json().partnerOf).toEqual([expect.objectContaining({ ownerDisplayName: "Ana" })]);
    expect((await call("POST", "/pennyvault/partner/invite", ana, { email: "other@example.com" })).json().error).toBe("partner_exists");
  });

  it("tells the partner when a rule is paused, once per day, with no amounts", async () => {
    const [rule] = await db.select().from(savingRules).where(eq(savingRules.userId, ana.id));
    const before = sent.length;
    expect((await call("PATCH", `/saving-rules/${rule.id}`, ana, { active: false })).statusCode).toBe(200);
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    const m = sent.at(-1)!;
    expect(m.to).toBe("pal-4b@example.com");
    expect(m.text).toContain("Ana paused one of their saving rules.");
    expect(m.text).toContain("/pennyvault/unsubscribe?t=");
    assertNoAmounts(m.text + m.html + m.subject);
    await call("PATCH", `/saving-rules/${rule.id}`, ana, { active: true });
    await call("PATCH", `/saving-rules/${rule.id}`, ana, { active: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(sent.length).toBe(before + 1);
  });
});

describe("daily streak win-back", () => {
  it("records the break, tells the partner once, and repairs only after a real save", async () => {
    const before = sent.length;
    const s = (await call("GET", "/pennyvault/streaks", ana)).json();
    expect(s.daily).toMatchObject({ current: 0, best90: 7, weekendsOff: false });
    expect(s.repair).toMatchObject({ streak: "daily", missed: addDays(today, -1), previousLength: 7, conditionMet: false });
    expect(new Date(s.repair.expiresAt).getTime() - new Date(s.repair.brokenAt).getTime()).toBe(48 * 3_600_000);
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    expect(sent.at(-1)!.text).toContain("Ana's saving streak just ended");
    assertNoAmounts(sent.at(-1)!.text + sent.at(-1)!.html);
    // The sweep doesn't tell twice.
    expect(await sweepPartnerStreaks()).toBe(0);

    // The client can't claim anything: unknown body fields are rejected, and no save yet → 400.
    expect((await call("POST", "/pennyvault/streaks/repair", ana, { streak: "daily", missed: addDays(today, -1) })).statusCode).toBe(400);
    expect((await call("POST", "/pennyvault/streaks/repair", ana, { streak: "daily" })).json().error).toBe("repair_condition_not_met");
    expect((await call("POST", "/pennyvault/streaks/repair", ana, { streak: "weekly" })).json().error).toBe("no_repair_window");
    await contribute(ana, "5", today, new Date(Date.now() + 1000));
    const fixed = await call("POST", "/pennyvault/streaks/repair", ana, { streak: "daily" });
    expect(fixed.statusCode).toBe(200);
    expect(fixed.json().daily.current).toBe(8);
    expect(fixed.json().repair).toBeNull();
    expect((await call("POST", "/pennyvault/streaks/repair", ana, { streak: "daily" })).json().error).toBe("no_repair_window");
    // GET /saving-rules keeps its shape and sees the repaired day.
    const rules = (await call("GET", "/saving-rules", ana)).json();
    expect(rules.streak.current).toBe(8);
    expect(Object.keys(rules.streak).sort()).toEqual(["best90", "current", "freezesLeft", "frozenWeeks", "through"]);
  });

  it("can't be faked with an older (or backdated) save, and closes after 48 h", async () => {
    // Saved an hour BEFORE the break was seen, dated today: doesn't count.
    await contribute(fay, "20", today, new Date(Date.now() - 3_600_000));
    expect((await call("GET", "/pennyvault/streaks", fay)).json().repair).toMatchObject({ streak: "daily", conditionMet: false });
    expect((await call("POST", "/pennyvault/streaks/repair", fay, { streak: "daily" })).json().error).toBe("repair_condition_not_met");
    // A habit log after the break meets it, but not 49 h later.
    const [rule] = await db.insert(savingRules).values({ userId: fay.id, goalId: fay.goal, kind: "habit", amount: "3", maxPerDay: 1, startsOn: today }).returning();
    await db.insert(savingRuleLogs).values({ ruleId: rule.id, userId: fay.id, loggedOn: today, createdAt: new Date(Date.now() + 1000) });
    const late = new Date(Date.now() + 49 * 3_600_000);
    await expect(repairStreak(fay.id, "daily", late)).rejects.toThrow("repair_window_closed");
    const [b] = await db.select().from(pennyvaultStreakBreaks).where(eq(pennyvaultStreakBreaks.userId, fay.id));
    expect(b.repairedAt).toBeNull();
    expect((await repairStreak(fay.id, "daily")).daily.current).toBe(8);
  });
});

describe("weekly saving streak + freezes", () => {
  it("counts weeks at the user's own bar, breaks, repairs with a real make-up save", async () => {
    // wes: bar 50 (state test). Weeks W−3 and W−2 met, W−1 (last complete) missed.
    const W = weekStart(today);
    await contribute(wes, "60", addDays(W, -21), new Date(Date.now() - 7_200_000));
    await contribute(wes, "60", addDays(W, -14), new Date(Date.now() - 7_200_000));
    const s = (await call("GET", "/pennyvault/streaks", wes)).json();
    expect(s.type).toBe("weekly");
    expect(s.weekly).toMatchObject({ barSet: true, current: 0, best: 2, thisWeek: W, thisWeekMet: false });
    expect(s.repair).toMatchObject({ streak: "weekly", missed: addDays(W, -7), previousLength: 2, conditionMet: false });
    await contribute(wes, "30", today, new Date(Date.now() + 1000));
    expect((await call("POST", "/pennyvault/streaks/repair", wes, { streak: "weekly" })).json().error).toBe("repair_condition_not_met");
    await contribute(wes, "25", today, new Date(Date.now() + 2000));
    const fixed = (await call("POST", "/pennyvault/streaks/repair", wes, { streak: "weekly" })).json();
    // W−3, W−2, W−1 (repaired) + this week (55 ≥ 50).
    expect(fixed.weekly).toMatchObject({ current: 4, thisWeekMet: true, thisWeekPercent: 100 });
    expect(fixed.milestones).toEqual([expect.objectContaining({ tier: "weekly_4", streak: "weekly", length: 4, grantedFreeze: true })]);
    expect(fixed.freezes).toMatchObject({ monthlyLeft: 1, earnedLeft: 1, earnedMax: 3 });
  });

  it("uses the monthly freeze first, then an earned one, then refuses", async () => {
    const a = (await call("POST", "/pennyvault/streaks/freeze", wes, { streak: "weekly" })).json();
    expect(a.freezes).toMatchObject({ monthlyLeft: 0, earnedLeft: 1 });
    const b = (await call("POST", "/pennyvault/streaks/freeze", wes, { streak: "daily" })).json();
    expect(b.freezes).toMatchObject({ monthlyLeft: 0, earnedLeft: 0 });
    expect((await call("POST", "/pennyvault/streaks/freeze", wes, { streak: "daily" })).json().error).toMatch(/no_freezes_left|already_frozen/);
    const rows = await db.select().from(streakFreezes).where(eq(streakFreezes.userId, wes.id));
    expect(rows.map((r) => r.source).sort()).toEqual(["earned", "monthly", "repair"]);
    // The old one-per-month route still says no.
    expect((await call("POST", "/saving-rules/streak/freeze", wes)).json().error).toBe("no_freezes_left");
  });
});

describe("partner leave / revoke / unsubscribe", () => {
  it("lets the partner leave, the owner revoke, and anyone unsubscribe by link", async () => {
    const [p] = await db.select().from(pennyvaultPartners).where(eq(pennyvaultPartners.userId, ana.id));
    expect((await call("POST", `/pennyvault/partner/${p.id}/leave`, cy)).statusCode).toBe(404);
    expect((await call("POST", `/pennyvault/partner/${p.id}/leave`, pal)).statusCode).toBe(204);
    expect((await call("GET", "/pennyvault/partner", ana)).json().partner).toBeNull();
    await call("POST", "/pennyvault/partner/invite", ana, { email: "x-4b@example.com" });
    expect((await call("DELETE", "/pennyvault/partner", ana)).statusCode).toBe(204);
    expect((await call("DELETE", "/pennyvault/partner", ana)).statusCode).toBe(404);
    await call("POST", "/pennyvault/partner/invite", ana, { email: "y-4b@example.com" });
    const link = sent.at(-1)!.text.match(/https:\/\/api\.spendvault\.test(\/pennyvault\/unsubscribe\?t=[^\s]+)/)![1];
    const page = await app.inject({ method: "GET", url: link });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect((await call("GET", "/pennyvault/partner", ana)).json().partner).toBeNull();
    expect((await app.inject({ method: "POST", url: "/pennyvault/unsubscribe?t=forged" })).statusCode).toBe(400);
  });
});

describe("friend streaks", () => {
  it("caps at 5 and needs the invited email to accept", async () => {
    resetSocialInviteBudget();
    const inv = await call("POST", "/pennyvault/friends/invite", ana, { email: "ben-4b@example.com" });
    expect(inv.statusCode).toBe(201);
    assertNoAmounts(sent.at(-1)!.text + sent.at(-1)!.html);
    expect(sent.at(-1)!.text).toContain("/pennyvault/unsubscribe?t=");
    expect((await call("POST", "/pennyvault/friends/invite", ana, { email: "ben-4b@example.com" })).json().error).toBe("already_invited");
    for (const e of ["f2@example.com", "f3@example.com", "f4@example.com", "f5@example.com"]) expect((await call("POST", "/pennyvault/friends/invite", ana, { email: e })).statusCode).toBe(201);
    expect((await call("POST", "/pennyvault/friends/invite", ana, { email: "f6@example.com" })).json().error).toBe("too_many_friends");
    const token = decodeURIComponent(inv.json().joinUrl.split("t=")[1]);
    expect((await call("GET", `/pennyvault/friends/preview?t=${encodeURIComponent(token)}`, cy)).statusCode).toBe(404);
    expect((await call("GET", `/pennyvault/friends/preview?t=${encodeURIComponent(token)}`, ben)).json()).toEqual({ inviterDisplayName: "Ana" });
    expect((await call("POST", "/pennyvault/friends/accept", cy, { token })).json().error).toBe("wrong_account");
    const acc = await call("POST", "/pennyvault/friends/accept", ben, { token });
    expect(acc.statusCode).toBe(200);
    expect(acc.json().items).toEqual([expect.objectContaining({ displayName: "Ana", since: today })]);
    expect((await call("POST", "/pennyvault/friends/accept", ben, { token })).json().error).toBe("invalid_or_expired_token");
    const list = (await call("GET", "/pennyvault/friends", ana)).json();
    expect(list.max).toBe(5);
    expect(list.items).toHaveLength(1);
    expect(list.invites).toHaveLength(4);
  });

  it("is alive while both were active that day; shows no amounts", async () => {
    // Ana already saved today (repair). Ben hasn't yet.
    let f = (await call("GET", "/pennyvault/friends", ben)).json().items[0];
    expect(f.streak).toEqual({ current: 0, best: 0, alive: false, meActiveToday: false, friendActiveToday: true });
    await contribute(ben, "12.34", today);
    const body = (await call("GET", "/pennyvault/friends", ben)).body;
    f = JSON.parse(body).items[0];
    expect(f.streak).toMatchObject({ current: 1, alive: true, meActiveToday: true, friendActiveToday: true });
    assertNoAmounts(body);
    expect(body).not.toContain("12.34");
    expect(body).not.toContain("amount");
    // Either side can end it.
    expect((await call("DELETE", `/pennyvault/friends/${f.id}`, cy)).statusCode).toBe(404);
    expect((await call("DELETE", `/pennyvault/friends/${f.id}`, ben)).statusCode).toBe(204);
    expect((await call("GET", "/pennyvault/friends", ana)).json().items).toHaveLength(0);
  });
});

describe("reminder timing", () => {
  const keys = () => {
    const e = createECDH("prime256v1");
    e.generateKeys();
    return { p256dh: e.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
  };

  it("writes last_active_at at most once per 5 minutes", async () => {
    expect((await call("POST", "/pennyvault/active", rex)).statusCode).toBe(204);
    const [a] = await db.select({ t: users.lastActiveAt }).from(users).where(eq(users.id, rex.id));
    expect(a.t).not.toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect((await call("POST", "/pennyvault/active", rex)).statusCode).toBe(204);
    const [b] = await db.select({ t: users.lastActiveAt }).from(users).where(eq(users.id, rex.id));
    expect(b.t!.getTime()).toBe(a.t!.getTime());
    expect((await call("POST", "/pennyvault/active")).statusCode).toBe(401);
  });

  it("pushes ~23.5 h after the last visit, 9am–9pm local, once a day, only when enabled", async () => {
    await db.update(users).set({ pennyvaultPush: true }).where(eq(users.id, rex.id));
    const k = keys();
    await db.insert(pushSubscriptions).values({ userId: rex.id, endpoint: "https://fcm.googleapis.com/fcm/send/rex", p256dh: k.p256dh, auth: k.auth });
    const tenAm = new Date("2026-12-09T15:00:00Z"); // 10am New York
    const setActive = (d: Date) => db.update(users).set({ lastActiveAt: d, lastPushReminder: null }).where(eq(users.id, rex.id));
    const count = async (at: Date) => {
      const before = pushed.length;
      await sendPennyPushes(at);
      return pushed.length - before;
    };
    await setActive(new Date(tenAm.getTime() - 24 * 3_600_000));
    expect(await count(tenAm)).toBe(0); // reminders not enabled yet
    await call("PATCH", "/pennyvault/state", rex, { state: { reminders: { enabled: true } } });
    expect(await count(tenAm)).toBe(1);
    const [u] = await db.select({ d: users.lastPushReminder }).from(users).where(eq(users.id, rex.id));
    expect(u.d).toBe("2026-12-09");
    expect(await count(new Date(tenAm.getTime() + 3_600_000))).toBe(0); // once per local day
    await setActive(new Date(tenAm.getTime() - 20 * 3_600_000));
    expect(await count(tenAm)).toBe(0); // only 20 h away
    const tenPm = new Date("2026-12-10T03:00:00Z"); // 10pm New York
    await setActive(new Date(tenPm.getTime() - 24 * 3_600_000));
    expect(await count(tenPm)).toBe(0); // outside 9am–9pm
    await call("PATCH", "/pennyvault/state", rex, { state: { reminders: { quietHours: { from: 9, to: 12 } } } });
    await setActive(new Date(tenAm.getTime() - 24 * 3_600_000));
    expect(await count(tenAm)).toBe(0); // quiet hours
    await db.update(users).set({ pennyvaultPush: false }).where(and(eq(users.id, rex.id)));
    await call("PATCH", "/pennyvault/state", rex, { state: { reminders: { quietHours: null } } });
    expect(await count(tenAm)).toBe(0); // push opted out
  });
});

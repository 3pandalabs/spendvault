// PennyVault batch 4A (0024) on PGlite: every migration, the real routes through
// Fastify inject. Safety settings (cap / paused / low-balance floor) on GET /saving-rules,
// settle and the weekly nudge; paused rules earn nothing; round-up multiplier; goal
// kinds (maybuy decision, bill reset + next due); payday split + payday detection.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Mail } from "../../src/lib/mailer.js";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.API_ORIGIN = "https://api.spendvault.test";
  process.env.BILLING = "off";
  process.env.MAILER_URL = "";
  process.env.ANTHROPIC_API_KEY = "";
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

const partner = vi.hoisted(() => ({ calls: [] as Array<[string, string]> }));
vi.mock("../../src/lib/pennyvault/db.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/lib/pennyvault/db.js")>();
  return {
    ...orig,
    notifyPartner: vi.fn(async (userId: string, event: string) => (partner.calls.push([userId, event]), true)),
    notifyPartnerMaybuyBought: vi.fn(async (userId: string) => (partner.calls.push([userId, "maybuy_bought_early"]), true)),
  };
});

vi.mock("../../src/db/index.js", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../../src/db/schema.js");
  const client = new PGlite();
  const db = drizzle(client, { schema });
  return { db, pool: { end: async () => client.close() }, schema };
});

import Fastify, { type FastifyError } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import { accounts, bankConnections, goalContributions, savingRules, savingsGoals, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { addDays } from "../../src/lib/insights/util.js";
import { todayFor } from "../../src/lib/userTime.js";
import { sendPennyNudges } from "../../src/lib/pennyNudgeSend.js";
import { meRoutes } from "../../src/routes/me.js";
import { savingRuleRoutes } from "../../src/routes/savingRules.js";
import { toolRoutes } from "../../src/routes/tools.js";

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
  await app.register(meRoutes);
  await app.register(toolRoutes);
  await app.register(savingRuleRoutes);
  await app.ready();
  return app;
}

let app: Awaited<ReturnType<typeof buildApp>>;
let n = 0;
async function makeUser(email: string) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "Pat", inboundToken: `p4a${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}
type User = Awaited<ReturnType<typeof makeUser>>;
const today = todayFor({ timezone: "America/New_York" });

type View = {
  rules: Array<{ id: string; kind: string; multiplier: number | null; active: boolean; pausedSince: string | null; stats: { hits: number; earned: number } }>;
  owedByGoal: Array<{ goalId: string; owed: number; capped: number }>;
  capped: number;
  skippedReason: "paused" | "low_balance" | null;
  safety: { weeklyMoveCap: number | null; movedThisWeek: number; capLeft: number | null; rulesPaused: boolean; pausedSince: string | null; floorBalance: number | null };
};

const call = (who: User, method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => app.inject({ method, url, headers: who.auth, ...(payload !== undefined ? { payload: payload as object } : {}) });
const view = async (who: User) => (await call(who, "GET", "/saving-rules")).json() as View;

async function goal(who: User, name = "Trip") {
  const [g] = await db.insert(savingsGoals).values({ userId: who.id, name, targetAmount: "1000", currency: "USD" }).returning();
  return g.id;
}
const conn = async (who: User) => (await db.insert(bankConnections).values({ userId: who.id, provider: "teller", providerItemId: randomUUID() }).returning())[0].id;
let fp = 0;
async function spend(who: User, accountId: string, postedOn: string, amount: string, merchant = "DoorDash", extra: Partial<typeof transactions.$inferInsert> = {}) {
  fp += 1;
  await db.insert(transactions).values({ userId: who.id, accountId, postedOn, descriptionRaw: merchant.toUpperCase(), merchant, category: "food_delivery", amount, direction: "debit", currency: "USD", sourceKind: "statement", fingerprint: `p4a-${fp}`, ...extra });
}

let alice: User;
let bob: User;
let card: string;
let checking: string;
let bobChecking: string;
let savingsAcct: string;

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  alice = await makeUser("alice-4a@example.com");
  bob = await makeUser("bob-4a@example.com");
  [{ id: card }] = await db.insert(accounts).values({ userId: alice.id, institution: "chase", kind: "credit_card", last4: "1111", currency: "USD" }).returning();
  [{ id: checking }] = await db
    .insert(accounts)
    .values({ userId: alice.id, institution: "chase", kind: "bank", last4: "2222", currency: "USD", bankConnectionId: await conn(alice), subtype: "checking", balance: "300.00", balanceAsOf: new Date() })
    .returning();
  [{ id: savingsAcct }] = await db
    .insert(accounts)
    .values({ userId: alice.id, institution: "chase", kind: "bank", last4: "3333", currency: "USD", bankConnectionId: await conn(alice), subtype: "savings", balance: "900.00" })
    .returning();
  [{ id: bobChecking }] = await db
    .insert(accounts)
    .values({ userId: bob.id, institution: "chase", kind: "bank", last4: "4444", currency: "USD", bankConnectionId: await conn(bob), subtype: "checking", balance: "50.00" })
    .returning();
});

describe("safety settings on PATCH /me", () => {
  it("defaults, validation, floor account must be the caller's linked checking", async () => {
    const me = (await call(alice, "GET", "/me")).json();
    expect(me).toMatchObject({ weeklyMoveCap: null, rulesPaused: false, lowBalanceFloor: null, floorAccountId: null, paydaySplit: [] });
    expect((await call(alice, "PATCH", "/me", { weeklyMoveCap: 100_001 })).json().error).toBe("invalid_weekly_cap");
    expect((await call(alice, "PATCH", "/me", { lowBalanceFloor: 2_000_000 })).json().error).toBe("invalid_floor");
    expect((await call(alice, "PATCH", "/me", { floorAccountId: bobChecking })).statusCode).toBe(404);
    expect((await call(alice, "PATCH", "/me", { floorAccountId: savingsAcct })).json().error).toBe("invalid_floor_account");
    expect((await call(alice, "PATCH", "/me", { floorAccountId: card })).json().error).toBe("invalid_floor_account");
    const ok = await call(alice, "PATCH", "/me", { weeklyMoveCap: 20, lowBalanceFloor: 250, floorAccountId: checking });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ weeklyMoveCap: 20, lowBalanceFloor: 250, floorAccountId: checking, rulesPaused: false });
    // 0 clears the cap.
    expect((await call(alice, "PATCH", "/me", { weeklyMoveCap: 0 })).json().weeklyMoveCap).toBeNull();
    await call(alice, "PATCH", "/me", { weeklyMoveCap: 20 });
  });
});

describe("cap, floor, paused on GET /saving-rules + settle", () => {
  let g1: string;
  let g2: string;
  beforeAll(async () => {
    g1 = await goal(alice, "Trip");
    g2 = await goal(alice, "Car");
    expect((await call(alice, "POST", "/saving-rules", { goalId: g1, kind: "per_purchase", match: "doordash", amount: 15 })).statusCode).toBe(201);
    expect((await call(alice, "POST", "/saving-rules", { goalId: g2, kind: "per_purchase", match: "doordash", amount: 10 })).statusCode).toBe(201);
    await spend(alice, card, today, "30.00");
  });

  it("owed is capped at the weekly cap (goals in order), the rest reported as capped", async () => {
    const v = await view(alice);
    expect(v.owedByGoal).toEqual([
      { goalId: g1, owed: 15, capped: 0 },
      { goalId: g2, owed: 5, capped: 5 },
    ]);
    expect(v.capped).toBe(5);
    expect(v.safety).toMatchObject({ weeklyMoveCap: 20, movedThisWeek: 0, capLeft: 20, rulesPaused: false, pausedSince: null, floorBalance: 300 });
    expect(v.skippedReason).toBeNull();
  });

  it("settle records the capped owed; the cap is then used up (nothing_owed)", async () => {
    const res = await call(alice, "POST", "/saving-rules/settle", { goalId: g2 });
    expect(res.statusCode).toBe(200);
    const [c] = await db.select().from(goalContributions).where(eq(goalContributions.goalId, g2));
    expect(Number(c.amount)).toBe(5);
    const v = res.json() as View;
    expect(v.safety.movedThisWeek).toBe(5);
    expect(v.safety.capLeft).toBe(15);
    expect(v.owedByGoal).toEqual([
      { goalId: g1, owed: 15, capped: 0 },
      { goalId: g2, owed: 0, capped: 5 },
    ]);
    expect((await call(alice, "POST", "/saving-rules/settle", { goalId: g1 })).statusCode).toBe(200);
    const after = await view(alice);
    expect(after.safety.capLeft).toBe(0);
    expect(after.owedByGoal.map((o) => o.owed)).toEqual([0, 0]);
    expect((await call(alice, "POST", "/saving-rules/settle", { goalId: g2 })).json().error).toBe("nothing_owed");
  });

  it("low balance: stored balance below the floor → skippedReason low_balance; paused wins", async () => {
    await db.update(accounts).set({ balance: "200.00" }).where(eq(accounts.id, checking));
    expect((await view(alice)).skippedReason).toBe("low_balance");
    partner.calls.length = 0;
    const p = await call(alice, "PATCH", "/me", { rulesPaused: true });
    expect(p.json().rulesPaused).toBe(true);
    expect(partner.calls).toEqual([[alice.id, "rules_paused"]]); // 0023 partner notice
    const v = await view(alice);
    expect(v.skippedReason).toBe("paused");
    expect(v.safety.pausedSince).toBe(today);
    // Paused today: today's hits earn nothing any more.
    expect(v.rules.every((r) => r.stats.earned === 0)).toBe(true);
    // Resumed the same day: the pause is dropped, the hits count again.
    await call(alice, "PATCH", "/me", { rulesPaused: false });
    const r = await view(alice);
    expect(r.skippedReason).toBe("low_balance");
    expect(r.rules.map((x) => x.stats.earned)).toEqual([15, 10]);
    await db.update(accounts).set({ balance: "300.00" }).where(eq(accounts.id, checking));
    expect((await view(alice)).skippedReason).toBeNull();
  });
});

describe("paused rules earn nothing; round-up multiplier", () => {
  let carol: User;
  let carolCard: string;
  let g: string;
  beforeAll(async () => {
    carol = await makeUser("carol-4a@example.com");
    [{ id: carolCard }] = await db.insert(accounts).values({ userId: carol.id, institution: "chase", kind: "credit_card", last4: "5555", currency: "USD" }).returning();
    g = await goal(carol);
    await spend(carol, carolCard, today, "3.40", "Cafe");
  });

  it("multiplier 1..10 on round_up; ignored elsewhere", async () => {
    expect((await call(carol, "POST", "/saving-rules", { goalId: g, kind: "round_up", roundTo: 1, multiplier: 11 })).json().error).toBe("invalid_multiplier");
    expect((await call(carol, "POST", "/saving-rules", { goalId: g, kind: "round_up", roundTo: 1, multiplier: 1.5 })).json().error).toBe("invalid_multiplier");
    const v = (await call(carol, "POST", "/saving-rules", { goalId: g, kind: "round_up", roundTo: 1, multiplier: 3 })).json() as View;
    expect(v.rules[0]).toMatchObject({ multiplier: 3, stats: { hits: 1, earned: 1.8 } });
    const p = (await call(carol, "PATCH", `/saving-rules/${v.rules[0].id}`, { multiplier: 1 })).json() as View;
    expect(p.rules[0].stats.earned).toBe(0.6);
    const s = (await call(carol, "POST", "/saving-rules", { goalId: g, kind: "schedule", cadence: "week", amount: 5, multiplier: 4 })).json() as View;
    expect(s.rules.find((r) => r.kind === "schedule")!.multiplier).toBeNull();
  });

  it("PATCH active:false pauses from today (nothing earned today), resume same day restores", async () => {
    const id = (await view(carol)).rules.find((r) => r.kind === "round_up")!.id;
    const paused = (await call(carol, "PATCH", `/saving-rules/${id}`, { active: false })).json() as View;
    const r = paused.rules.find((x) => x.id === id)!;
    expect(r).toMatchObject({ active: false, pausedSince: today, stats: { hits: 0, earned: 0 } });
    expect(((await call(carol, "GET", "/saving-rules/hits")).json() as { items: Array<{ ruleId: string }> }).items.filter((h) => h.ruleId === id)).toEqual([]);
    const [row] = await db.select().from(savingRules).where(eq(savingRules.id, id));
    expect(row.pausedRanges).toEqual([{ from: today, to: null }]);
    const back = (await call(carol, "PATCH", `/saving-rules/${id}`, { active: true })).json() as View;
    expect(back.rules.find((x) => x.id === id)).toMatchObject({ active: true, pausedSince: null, stats: { hits: 1, earned: 0.6 } });
  });
});

describe("goal kinds", () => {
  it("maybuy: item + decideBy, decision route; not_maybuy; other user → 404", async () => {
    const res = await call(alice, "POST", "/goals", { name: "Headphones", targetAmount: 300, kind: "maybuy", item: "  Noise-cancelling headphones  ", decideBy: addDays(today, 30), recurrence: { every: "month" } });
    expect(res.statusCode).toBe(201);
    const g = res.json();
    expect(g).toMatchObject({ kind: "maybuy", item: "Noise-cancelling headphones", decideBy: addDays(today, 30), decision: null, decidedAt: null, recurrence: null, nextDueOn: null, cycles: [] });
    const d = (await call(alice, "POST", `/goals/${g.id}/decision`, { decision: "waiting" })).json();
    expect(d.decision).toBe("waiting");
    expect(typeof d.decidedAt).toBe("string");
    expect((await call(alice, "POST", `/goals/${g.id}/decision`, { decision: null })).json()).toMatchObject({ decision: null, decidedAt: null });
    // Bought before decideBy → one partner notice (0023); again "bought" → none.
    partner.calls.length = 0;
    expect((await call(alice, "POST", `/goals/${g.id}/decision`, { decision: "bought" })).json().decision).toBe("bought");
    await call(alice, "POST", `/goals/${g.id}/decision`, { decision: "bought" });
    expect(partner.calls).toEqual([[alice.id, "maybuy_bought_early"]]);
    await call(alice, "POST", `/goals/${g.id}/decision`, { decision: null });
    expect((await call(alice, "POST", `/goals/${g.id}/decision`, { decision: "maybe" })).statusCode).toBe(400);
    expect((await call(bob, "POST", `/goals/${g.id}/decision`, { decision: "bought" })).statusCode).toBe(404);
    expect((await call(alice, "PATCH", `/goals/${g.id}`, { kind: "bill" })).json().error).toBe("kind_fixed");
    expect((await call(alice, "PATCH", `/goals/${g.id}`, { item: "Earbuds" })).json().item).toBe("Earbuds");
    expect((await call(alice, "POST", "/goals", { name: "x", targetAmount: 1, kind: "maybuy", item: "a".repeat(121) })).statusCode).toBe(400);
    const std = (await call(alice, "GET", "/goals")).json().items.find((x: { name: string }) => x.name === "Trip");
    expect(std).toMatchObject({ kind: "standard", item: null, recurrence: null, cycles: [] });
    expect((await call(alice, "POST", `/goals/${std.id}/decision`, { decision: "bought" })).json().error).toBe("not_maybuy");
  });

  it("bill: validation, next due, reset keeps history and restarts progress, stale dueOn → 409", async () => {
    expect((await call(alice, "POST", "/goals", { name: "Rent", targetAmount: 100, kind: "bill" })).json().error).toBe("recurrence_required");
    expect((await call(alice, "POST", "/goals", { name: "Rent", targetAmount: 100, kind: "bill", recurrence: { every: "month" } })).json().error).toBe("due_day_required");
    expect((await call(alice, "POST", "/goals", { name: "Rent", targetAmount: 100, kind: "bill", recurrence: { every: "days" } })).json().error).toBe("invalid_recurrence");
    const first = addDays(today, 3);
    const res = await call(alice, "POST", "/goals", { name: "Phone bill", targetAmount: 100, kind: "bill", recurrence: { every: "month" }, firstDueOn: first, item: "ignored" });
    expect(res.statusCode).toBe(201);
    const g = res.json();
    expect(g).toMatchObject({ kind: "bill", item: null, recurrence: { every: "month", days: null }, dueDay: +first.slice(8, 10), nextDueOn: first, cycleStartedAt: null, cycles: [] });
    await call(alice, "POST", `/goals/${g.id}/contributions`, { amount: 40 });
    expect(((await call(alice, "GET", "/goals")).json().items.find((x: { id: string }) => x.id === g.id)).progress.saved).toBe(40);
    expect((await call(bob, "POST", `/goals/${g.id}/reset`, {})).statusCode).toBe(404);
    const reset = await call(alice, "POST", `/goals/${g.id}/reset`, { dueOn: first });
    expect(reset.statusCode).toBe(200);
    const after = reset.json();
    expect(after.cycles).toHaveLength(1);
    expect(after.cycles[0]).toMatchObject({ dueOn: first, saved: 40 });
    expect(after.progress.saved).toBe(0);
    expect(after.contributions).toHaveLength(1); // history kept
    expect(after.nextDueOn > first).toBe(true);
    expect(typeof after.cycleStartedAt).toBe("string");
    // Double tap with the old due date: nothing changes.
    const again = await call(alice, "POST", `/goals/${g.id}/reset`, { dueOn: first });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe("already_reset");
    // New money counts in the new cycle.
    expect((await call(alice, "POST", `/goals/${g.id}/contributions`, { amount: 25 })).json().progress.saved).toBe(25);
    // Every N days.
    const d = (await call(alice, "POST", "/goals", { name: "Water", targetAmount: 50, kind: "bill", recurrence: { every: "days", days: 14 }, dueDay: 9 })).json();
    expect(d).toMatchObject({ recurrence: { every: "days", days: 14 }, dueDay: null, nextDueOn: addDays(today, 14) });
    const std = (await call(alice, "GET", "/goals")).json().items.find((x: { name: string }) => x.name === "Trip");
    expect((await call(alice, "POST", `/goals/${std.id}/reset`, {})).json().error).toBe("not_bill");
  });
});

describe("payday split + payday detection", () => {
  let dave: User;
  let ga: string;
  let gb: string;
  beforeAll(async () => {
    dave = await makeUser("dave-4a@example.com");
    const [acct] = await db.insert(accounts).values({ userId: dave.id, institution: "chase", kind: "bank", last4: "6666", currency: "USD" }).returning();
    ga = await goal(dave, "A");
    gb = await goal(dave, "B");
    await spend(dave, acct.id, addDays(today, -10), "2400.00", "ACME PAYROLL", { category: "income", direction: "credit" });
    await spend(dave, acct.id, addDays(today, -3), "120.00", "ACME PAYROLL", { category: "income", direction: "credit" }); // under $200
  });

  it("GET /saving-rules/payday finds the latest pay ≥ the payday minimum", async () => {
    const v = (await call(dave, "GET", "/saving-rules/payday")).json();
    expect(v.lastPayday).toMatchObject({ date: addDays(today, -10), amount: 2400 });
    expect(typeof v.lastPayday.transactionId).toBe("string");
    expect(v.split).toEqual([]);
  });

  it("PUT validates and stores the split; planned amounts from the user's numbers", async () => {
    const put = (lines: unknown) => call(dave, "PUT", "/saving-rules/payday-split", { lines });
    expect((await put([{ goalId: ga, pct: 10, amount: 5 }])).json().error).toBe("invalid_split_line");
    expect((await put([{ goalId: ga }])).json().error).toBe("invalid_split_line");
    expect((await put([{ goalId: ga, pct: 70 }, { goalId: gb, pct: 40 }])).json().error).toBe("split_over_100");
    expect((await put([{ goalId: ga, pct: 10 }, { goalId: ga, amount: 5 }])).json().error).toBe("duplicate_goal");
    const bobGoal = await goal(bob);
    expect((await put([{ goalId: bobGoal, pct: 10 }])).statusCode).toBe(404);
    expect((await put(Array.from({ length: 21 }, () => ({ goalId: ga, pct: 1 })))).statusCode).toBe(400);
    const ok = await put([{ goalId: ga, pct: 10 }, { goalId: gb, amount: 50 }]);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().split).toEqual([
      { goalId: ga, pct: 10, amount: null, plannedAmount: 240 },
      { goalId: gb, pct: null, amount: 50, plannedAmount: 50 },
    ]);
    expect((await call(dave, "GET", "/me")).json().paydaySplit).toEqual([
      { goalId: ga, pct: 10, amount: null },
      { goalId: gb, pct: null, amount: 50 },
    ]);
    // A deleted goal drops out of the split.
    await call(dave, "POST", "/goals", { name: "tmp", targetAmount: 1 });
    expect((await app.inject({ method: "DELETE", url: `/goals/${gb}`, headers: dave.auth })).statusCode).toBe(204);
    expect((await call(dave, "GET", "/saving-rules/payday")).json().split.map((l: { goalId: string }) => l.goalId)).toEqual([ga]);
  });

  it("a payday rule's minimum is used for detection", async () => {
    await call(dave, "POST", "/saving-rules", { goalId: ga, kind: "payday", amount: 5, minAmount: 100 });
    expect((await call(dave, "GET", "/saving-rules/payday")).json().lastPayday.date).toBe(addDays(today, -3));
  });
});

describe("weekly nudge honours the safety settings", () => {
  // Sunday 2026-12-06, 18:00 New York; the week is Nov 30 .. Dec 6.
  const SUNDAY_6PM = new Date("2026-12-06T23:00:00Z");
  async function nudgeUser(email: string, patch: Partial<typeof users.$inferInsert>) {
    const u = await makeUser(email);
    await db.update(users).set({ pennyvaultNudge: true, ...patch }).where(eq(users.id, u.id));
    const g = await goal(u);
    await db.insert(savingRules).values({ userId: u.id, goalId: g, kind: "schedule", cadence: "week", amount: "12.50", startsOn: "2026-11-30" });
    return u;
  }

  it("capped amount; paused and low-balance users are skipped and not claimed", async () => {
    const capped = await nudgeUser("cap-4a@example.com", { weeklyMoveCap: "5.00" });
    const paused = await nudgeUser("paused-4a@example.com", { rulesPaused: true });
    const low = await nudgeUser("low-4a@example.com", {});
    const [acct] = await db
      .insert(accounts)
      .values({ userId: low.id, institution: "chase", kind: "bank", last4: "7777", currency: "USD", bankConnectionId: await conn(low), subtype: "checking", balance: "10.00" })
      .returning();
    await db.update(users).set({ lowBalanceFloor: "100.00", floorAccountId: acct.id }).where(eq(users.id, low.id));
    sent.length = 0;
    await sendPennyNudges(SUNDAY_6PM);
    expect(sent.map((m) => m.to)).toEqual(["cap-4a@example.com"]);
    expect(sent[0].text).toContain("add up to $5");
    expect(sent[0].text).not.toContain("12.50");
    for (const u of [paused, low]) {
      const [row] = await db.select({ last: users.lastPennyvaultNudge }).from(users).where(eq(users.id, u.id));
      expect(row.last).toBeNull();
    }
    void capped;
  });
});

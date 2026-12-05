// Saving rules (0011) end to end on PGlite: every drizzle/*.sql migration, the
// real routes through Fastify inject. Covers user scoping (other user's
// rule/goal → 404), settle recording a "rules" contribution, and the 10-rule cap.
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.BILLING = "off";
  process.env.MAILER_URL = "";
  process.env.ANTHROPIC_API_KEY = "";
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
import { accounts, goalContributions, savingRules, savingsGoals, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { addDays } from "../../src/lib/insights/util.js";
import { todayFor } from "../../src/lib/userTime.js";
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
  await app.register(toolRoutes);
  await app.register(savingRuleRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "T", inboundToken: `sr${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

let app: Awaited<ReturnType<typeof buildApp>>;
let alice: Awaited<ReturnType<typeof makeUser>>;
let bob: Awaited<ReturnType<typeof makeUser>>;
let aliceGoal: string;
let bobGoal: string;
const today = todayFor({ timezone: "America/New_York" });

type Body = { currency: string; rules: Array<{ id: string; goalId: string; stats: { hits: number; earned: number } }>; owedByGoal: Array<{ goalId: string; owed: number }>; streak: { current: number } };

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  alice = await makeUser("alice-sr@example.com");
  bob = await makeUser("bob-sr@example.com");
  [{ id: aliceGoal }] = await db.insert(savingsGoals).values({ userId: alice.id, name: "Trip", targetAmount: "1000", currency: "USD" }).returning();
  [{ id: bobGoal }] = await db.insert(savingsGoals).values({ userId: bob.id, name: "Car", targetAmount: "5000", currency: "USD" }).returning();
  const [acct] = await db.insert(accounts).values({ userId: alice.id, institution: "chase", kind: "credit_card", last4: "1111", currency: "USD" }).returning();
  const rows = [
    { d: today, merchant: "DoorDash", amount: "30.00", key: "a" },
    { d: today, merchant: "DoorDash", amount: "10.00", key: "b" }, // under the minimum
    { d: addDays(today, -40), merchant: "DoorDash", amount: "30.00", key: "c" }, // before the rule started
  ];
  for (const r of rows) {
    await db.insert(transactions).values({
      userId: alice.id,
      accountId: acct.id,
      postedOn: r.d,
      descriptionRaw: r.merchant.toUpperCase(),
      merchant: r.merchant,
      category: "food_delivery",
      amount: r.amount,
      direction: "debit",
      currency: "USD",
      sourceKind: "statement",
      fingerprint: `sr-${r.key}`,
    });
  }
});

const create = (who: { auth: Record<string, string> }, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/saving-rules", headers: who.auth, payload });

describe("saving rules routes", () => {
  let ruleId: string;

  it("creates a per-purchase rule that counts only from today", async () => {
    const res = await create(alice, { goalId: aliceGoal, kind: "per_purchase", match: "doordash", minAmount: 25, amount: 3 });
    expect(res.statusCode).toBe(201);
    const b = res.json() as Body;
    expect(b.rules).toHaveLength(1);
    ruleId = b.rules[0].id;
    expect(b.rules[0].stats).toMatchObject({ hits: 1, earned: 3 });
    expect(b.owedByGoal).toEqual([{ goalId: aliceGoal, owed: 3, capped: 0 }]); // 0024 adds capped (0 without a weekly cap)
  });

  it("validates kind-specific fields", async () => {
    expect((await create(alice, { goalId: aliceGoal, kind: "per_purchase", amount: 3 })).json().error).toBe("match_or_category_required");
    expect((await create(alice, { goalId: aliceGoal, kind: "payday", amount: 60 })).json().error).toBe("invalid_amount");
    expect((await create(alice, { goalId: aliceGoal, kind: "per_purchase", category: "income", amount: 3 })).json().error).toBe("invalid_rule_category");
  });

  it("other users' goals and rules are 404", async () => {
    expect((await create(alice, { goalId: bobGoal, kind: "per_purchase", match: "x", amount: 1 })).statusCode).toBe(404);
    expect((await app.inject({ method: "PATCH", url: `/saving-rules/${ruleId}`, headers: bob.auth, payload: { active: false } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/saving-rules/${ruleId}`, headers: bob.auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/saving-rules/settle", headers: bob.auth, payload: { goalId: aliceGoal } })).statusCode).toBe(404);
    const bobView = (await app.inject({ method: "GET", url: "/saving-rules", headers: bob.auth })).json() as Body;
    expect(bobView.rules).toEqual([]);
  });

  it("older history counts once starts_on is earlier; patch updates amount", async () => {
    await db.update(savingRules).set({ startsOn: addDays(today, -60) }).where(eq(savingRules.id, ruleId));
    const res = await app.inject({ method: "PATCH", url: `/saving-rules/${ruleId}`, headers: alice.auth, payload: { amount: 4 } });
    expect(res.statusCode).toBe(200);
    const b = res.json() as Body;
    expect(b.rules[0].stats).toMatchObject({ hits: 2, earned: 8 });
    expect(b.owedByGoal[0].owed).toBe(8);
  });

  it("hits lists each earning transaction (newest first) and matches the stats; scoped; range checked", async () => {
    const res = await app.inject({ method: "GET", url: "/saving-rules/hits", headers: alice.auth });
    expect(res.statusCode).toBe(200);
    const h = res.json() as { currency: string; from: string; to: string; items: Array<{ transactionId: string; ruleId: string; goalId: string; amount: number; postedOn: string; merchant: string; txnAmount: number }> };
    expect(h).toMatchObject({ currency: "USD", to: today, from: addDays(today, -90) });
    expect(h.items.map((i) => [i.postedOn, i.amount, i.txnAmount, i.merchant, i.ruleId, i.goalId])).toEqual([
      [today, 4, 30, "DoorDash", ruleId, aliceGoal],
      [addDays(today, -40), 4, 30, "DoorDash", ruleId, aliceGoal],
    ]);
    const narrow = (await app.inject({ method: "GET", url: `/saving-rules/hits?from=${today}&to=${today}`, headers: alice.auth })).json();
    expect(narrow.items).toHaveLength(1);
    expect((await app.inject({ method: "GET", url: "/saving-rules/hits", headers: bob.auth })).json().items).toEqual([]);
    const bad = await app.inject({ method: "GET", url: `/saving-rules/hits?from=${today}&to=${addDays(today, -1)}`, headers: alice.auth });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("invalid_range");
    expect((await app.inject({ method: "GET", url: `/saving-rules/hits?from=${addDays(today, -500)}&to=${today}`, headers: alice.auth })).statusCode).toBe(400);
  });

  it("settle records a rules contribution and zeroes what's owed; a second settle is 400", async () => {
    const res = await app.inject({ method: "POST", url: "/saving-rules/settle", headers: alice.auth, payload: { goalId: aliceGoal } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Body).owedByGoal[0].owed).toBe(0);
    const contribs = await db.select().from(goalContributions).where(eq(goalContributions.goalId, aliceGoal));
    expect(contribs).toHaveLength(1);
    expect(contribs[0]).toMatchObject({ amount: "8.00", source: "rules", note: "From saving rules", contributedOn: today });
    const again = await app.inject({ method: "POST", url: "/saving-rules/settle", headers: alice.auth, payload: { goalId: aliceGoal } });
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe("nothing_owed");
    const goals = (await app.inject({ method: "GET", url: "/goals", headers: alice.auth })).json();
    expect(goals.items[0].contributions[0].source).toBe("rules");
    expect(goals.items[0].progress.saved).toBe(8);
  });

  it("caps at 10 rules per user", async () => {
    for (let i = 0; i < 9; i++) expect((await create(alice, { goalId: aliceGoal, kind: "payday", amount: 5 })).statusCode).toBe(201);
    const res = await create(alice, { goalId: aliceGoal, kind: "payday", amount: 5 });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("too_many_rules");
  });

  it("hits carry hitId + kind (backward-compatible fields kept)", async () => {
    const h = (await app.inject({ method: "GET", url: "/saving-rules/hits", headers: alice.auth })).json();
    expect(h.items.length).toBeGreaterThan(0);
    for (const i of h.items) {
      expect(i.hitId).toBe(`${i.transactionId}:${i.ruleId}`);
      expect(i.kind).toBe("per_purchase");
    }
  });

  it("deletes the caller's rule", async () => {
    expect((await app.inject({ method: "DELETE", url: `/saving-rules/${ruleId}`, headers: alice.auth })).statusCode).toBe(204);
    const b = (await app.inject({ method: "GET", url: "/saving-rules", headers: alice.auth })).json() as Body;
    expect(b.rules.some((r) => r.id === ruleId)).toBe(false);
  });
});

// ---------------------------------------------------------------- 0013

describe("0013: new rule kinds, goal pace, streak freeze", () => {
  let carol: Awaited<ReturnType<typeof makeUser>>;
  let goalId: string;
  const post = (payload: Record<string, unknown>) => create(carol, { goalId, ...payload });
  const err = async (payload: Record<string, unknown>) => {
    const res = await post(payload);
    expect(res.statusCode).toBe(400);
    return res.json().error as string;
  };

  beforeAll(async () => {
    carol = await makeUser("carol-sr@example.com");
    const [acct] = await db.insert(accounts).values({ userId: carol.id, institution: "chase", kind: "credit_card", last4: "2222", currency: "USD" }).returning();
    const rows = [
      ...[-95, -65, -35].map((d, i) => ({ d: addDays(today, d), merchant: "Netflix", category: "subscriptions", amount: "15.49", direction: "debit" as const, key: `nf${i}` })),
      { d: addDays(today, -3), merchant: "Cafe Luna", category: "dining", amount: "4.30", direction: "debit" as const, key: "cafe" },
    ];
    for (const r of rows) {
      await db.insert(transactions).values({
        userId: carol.id,
        accountId: acct.id,
        postedOn: r.d,
        descriptionRaw: r.merchant.toUpperCase(),
        merchant: r.merchant,
        category: r.category,
        amount: r.amount,
        direction: r.direction,
        currency: "USD",
        sourceKind: "statement",
        fingerprint: `sr13-${r.key}`,
      });
    }
  });

  it("goals take emoji + template and return perWeekNeeded / onTrack", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/goals",
      headers: carol.auth,
      payload: { name: "Beach", targetAmount: 1000, targetDate: addDays(today, 27), emoji: "🏖️", template: "vacation" },
    });
    expect(res.statusCode).toBe(201);
    const g = res.json();
    goalId = g.id;
    expect(g).toMatchObject({ emoji: "🏖️", template: "vacation", perWeekNeeded: 250, onTrack: false });
    const bad = await app.inject({ method: "POST", url: "/goals", headers: carol.auth, payload: { name: "X", targetAmount: 1, template: "yacht" } });
    expect(bad.statusCode).toBe(400);
    const long = await app.inject({ method: "PATCH", url: `/goals/${goalId}`, headers: carol.auth, payload: { emoji: "123456789" } });
    expect(long.statusCode).toBe(400);
    const cleared = await app.inject({ method: "PATCH", url: `/goals/${goalId}`, headers: carol.auth, payload: { emoji: "", template: null, targetDate: null } });
    expect(cleared.json()).toMatchObject({ emoji: null, template: null, perWeekNeeded: null, onTrack: null });
    const list = (await app.inject({ method: "GET", url: "/goals", headers: carol.auth })).json();
    expect(list.items[0]).toHaveProperty("perWeekNeeded");
  });

  it("validates each kind", async () => {
    expect(await err({ kind: "schedule", cadence: "daily", amount: 5 })).toBe("invalid_cadence");
    expect(await err({ kind: "schedule", cadence: "week" })).toBe("invalid_amount");
    expect(await err({ kind: "schedule", cadence: "week", amount: 20_000 })).toBe("invalid_amount");
    expect(await err({ kind: "round_up" })).toBe("invalid_round_to");
    expect(await err({ kind: "round_up", roundTo: 3 })).toBe("invalid_round_to");
    expect(await err({ kind: "challenge_52", amount: 500 })).toBe("invalid_amount");
    expect(await err({ kind: "percent_of_purchase", match: "x", amount: 60 })).toBe("invalid_amount");
    expect(await err({ kind: "percent_of_purchase", amount: 5 })).toBe("match_or_category_required");
    expect(await err({ kind: "spend_less", cadence: "week" })).toBe("match_or_category_required");
    expect(await err({ kind: "spend_less", category: "dining", cadence: "biweek" })).toBe("invalid_cadence");
    expect(await err({ kind: "spend_less", category: "dining", cadence: "week", baseline: -1 })).toBe("invalid_baseline");
    expect(await err({ kind: "refund", amount: 150 })).toBe("invalid_amount");
    expect(await err({ kind: "cancelled_subscription" })).toBe("match_required");
    expect(await err({ kind: "cancelled_subscription", match: "hulu" })).toBe("subscription_not_found");
  });

  it("creates every kind; unused fields are stored null; hits come from the same source", async () => {
    const kinds: Array<Record<string, unknown>> = [
      { kind: "schedule", cadence: "week", amount: 5 },
      { kind: "round_up", roundTo: 1, amount: 99, match: "ignored" },
      { kind: "challenge_52" },
      { kind: "percent_of_purchase", category: "dining", amount: 10 },
      { kind: "spend_less", category: "dining", cadence: "week", baseline: 50 },
      { kind: "cancelled_subscription", match: "netflix" },
      { kind: "refund", amount: 100 },
    ];
    let body: { rules: Array<Record<string, unknown> & { id: string; kind: string; stats: { hits: number; earned: number } }>; streak: Record<string, unknown> } | null = null;
    for (const k of kinds) {
      const res = await post(k);
      expect(res.statusCode, JSON.stringify(k)).toBe(201);
      body = res.json();
    }
    const by = (kind: string) => body!.rules.find((r) => r.kind === kind)!;
    expect(by("schedule")).toMatchObject({ cadence: "week", amount: 5, roundTo: null, baseline: null, startsOn: today, stats: { hits: 1, earned: 5 } });
    expect(by("round_up")).toMatchObject({ roundTo: 1, amount: 0, match: null, cadence: null });
    expect(by("challenge_52")).toMatchObject({ amount: 1, reverse: false, stats: { hits: 1, earned: 1 } });
    expect(by("spend_less")).toMatchObject({ cadence: "week", baseline: 50, amount: 0, category: "dining" });
    expect(by("cancelled_subscription")).toMatchObject({ match: "netflix", amount: 15.49 }); // detected monthly amount
    // Rules start today: the cafe purchase (3 days ago) doesn't count.
    expect(by("round_up").stats.hits).toBe(0);

    const hits = (await app.inject({ method: "GET", url: "/saving-rules/hits", headers: carol.auth })).json();
    const sched = hits.items.find((i: { kind: string }) => i.kind === "schedule");
    expect(sched).toEqual({ hitId: `${by("schedule").id}:${today}`, kind: "schedule", transactionId: null, ruleId: by("schedule").id, goalId, amount: 5, postedOn: today, merchant: null, txnAmount: null });
    expect(hits.items.map((i: { kind: string }) => i.kind).sort()).toEqual(["challenge_52", "schedule"]);

    const view = (await app.inject({ method: "GET", url: "/saving-rules", headers: carol.auth })).json();
    expect(view.owedByGoal).toEqual([{ goalId, owed: 6, capped: 0 }]); // 0024 adds capped (0 without a weekly cap)
  });

  it("patch re-checks the merged rule", async () => {
    const view = (await app.inject({ method: "GET", url: "/saving-rules", headers: carol.auth })).json();
    const id = (kind: string) => view.rules.find((r: { kind: string }) => r.kind === kind).id;
    const patch = (rid: string, payload: Record<string, unknown>) => app.inject({ method: "PATCH", url: `/saving-rules/${rid}`, headers: carol.auth, payload });
    expect((await patch(id("round_up"), { roundTo: 3 })).json().error).toBe("invalid_round_to");
    expect((await patch(id("schedule"), { cadence: "fortnight" })).json().error).toBe("invalid_cadence");
    const ok = await patch(id("challenge_52"), { reverse: true, amount: 2 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().rules.find((r: { kind: string }) => r.kind === "challenge_52")).toMatchObject({ reverse: true, amount: 2, stats: { earned: 104 } });
    expect((await patch(id("spend_less"), { baseline: null })).json().rules.find((r: { kind: string }) => r.kind === "spend_less").baseline).toBeNull();
  });

  it("the 10-rule cap still applies", async () => {
    for (let i = 0; i < 3; i++) expect((await post({ kind: "schedule", cadence: "month", amount: 1 })).statusCode).toBe(201);
    expect(await err({ kind: "schedule", cadence: "month", amount: 1 })).toBe("too_many_rules");
  });

  it("streak freeze: one a month, covers the missed week, honoured by the streak", async () => {
    const before = (await app.inject({ method: "GET", url: "/saving-rules", headers: carol.auth })).json();
    expect(before.streak).toMatchObject({ freezesLeft: 1, frozenWeeks: [] });
    const res = await app.inject({ method: "POST", url: "/saving-rules/streak/freeze", headers: carol.auth });
    expect(res.statusCode).toBe(200);
    const after = res.json();
    const cafeWeek = (() => {
      const d = addDays(today, -3);
      const w = new Date(`${d}T00:00:00Z`).getUTCDay();
      return addDays(d, -((w + 6) % 7));
    })();
    expect(after.streak).toMatchObject({ freezesLeft: 0, frozenWeeks: [cafeWeek] });
    expect(after.streak.current).toBeGreaterThan(before.streak.current);
    const again = await app.inject({ method: "POST", url: "/saving-rules/streak/freeze", headers: carol.auth });
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe("no_freezes_left");
    // Scoped: bob still has his freeze.
    expect((await app.inject({ method: "GET", url: "/saving-rules", headers: bob.auth })).json().streak.freezesLeft).toBe(1);
  });
});

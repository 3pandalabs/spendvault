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
    expect(b.owedByGoal).toEqual([{ goalId: aliceGoal, owed: 3 }]);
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

  it("deletes the caller's rule", async () => {
    expect((await app.inject({ method: "DELETE", url: `/saving-rules/${ruleId}`, headers: alice.auth })).statusCode).toBe(204);
    const b = (await app.inject({ method: "GET", url: "/saving-rules", headers: alice.auth })).json() as Body;
    expect(b.rules.some((r) => r.id === ruleId)).toBe(false);
  });
});

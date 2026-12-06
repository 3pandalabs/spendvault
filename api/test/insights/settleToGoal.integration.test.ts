// 0027: POST /saving-rules/settle with `toGoalId` (PennyVault "move it to
// another goal") end to end on PGlite: every drizzle/*.sql migration, the real
// routes through Fastify inject. The source goal's owed is cleared, the target
// goal is credited, the target's own owed and the weekly cap are not distorted.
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
import { accounts, goalContributions, savingsGoals, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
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
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "T", inboundToken: `stg${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

type Body = {
  owedByGoal: Array<{ goalId: string; owed: number; capped: number }>;
  safety: { movedThisWeek: number; capLeft: number | null };
};

let app: Awaited<ReturnType<typeof buildApp>>;
let dana: Awaited<ReturnType<typeof makeUser>>;
let eve: Awaited<ReturnType<typeof makeUser>>;
let trip: string; // source: rule earns $3
let car: string; // target: its own rule earns $2
let rupees: string; // INR goal
let eveGoal: string;
const today = todayFor({ timezone: "America/New_York" });

const settle = (who: { auth: Record<string, string> }, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/saving-rules/settle", headers: who.auth, payload });
const view = async () => (await app.inject({ method: "GET", url: "/saving-rules", headers: dana.auth })).json() as Body;
const owedOf = (b: Body, goalId: string) => b.owedByGoal.find((g) => g.goalId === goalId);
const contribs = () => db.select().from(goalContributions).where(eq(goalContributions.userId, dana.id));

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  dana = await makeUser("dana-stg@example.com");
  eve = await makeUser("eve-stg@example.com");
  [{ id: trip }] = await db.insert(savingsGoals).values({ userId: dana.id, name: "Trip", targetAmount: "1000", currency: "USD" }).returning();
  [{ id: car }] = await db.insert(savingsGoals).values({ userId: dana.id, name: "Car", targetAmount: "5000", currency: "USD" }).returning();
  [{ id: rupees }] = await db.insert(savingsGoals).values({ userId: dana.id, name: "Rupees", targetAmount: "5000", currency: "INR" }).returning();
  [{ id: eveGoal }] = await db.insert(savingsGoals).values({ userId: eve.id, name: "Eve", targetAmount: "100", currency: "USD" }).returning();
  const [acct] = await db.insert(accounts).values({ userId: dana.id, institution: "chase", kind: "credit_card", last4: "2222", currency: "USD" }).returning();
  for (const [merchant, amount, key] of [["DoorDash", "30.00", "a"], ["Uber", "20.00", "b"]]) {
    await db.insert(transactions).values({
      userId: dana.id,
      accountId: acct.id,
      postedOn: today,
      descriptionRaw: merchant.toUpperCase(),
      merchant,
      category: "food_delivery",
      amount,
      direction: "debit",
      currency: "USD",
      sourceKind: "statement",
      fingerprint: `stg-${key}`,
    });
  }
  const mk = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/saving-rules", headers: dana.auth, payload });
  expect((await mk({ goalId: trip, kind: "per_purchase", match: "doordash", amount: 3 })).statusCode).toBe(201);
  expect((await mk({ goalId: car, kind: "per_purchase", match: "uber", amount: 2 })).statusCode).toBe(201);
});

describe("POST /saving-rules/settle with toGoalId (0027)", () => {
  it("starts with $3 owed to Trip and $2 owed to Car", async () => {
    const b = await view();
    expect(owedOf(b, trip)).toMatchObject({ owed: 3, capped: 0 });
    expect(owedOf(b, car)).toMatchObject({ owed: 2, capped: 0 });
  });

  it("400 same_goal when toGoalId == goalId", async () => {
    const res = await settle(dana, { goalId: trip, toGoalId: trip });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("same_goal");
  });

  it("404 when either goal is another user's or doesn't exist", async () => {
    const unknown = "00000000-0000-4000-8000-000000000000";
    expect((await settle(dana, { goalId: trip, toGoalId: eveGoal })).statusCode).toBe(404);
    expect((await settle(dana, { goalId: trip, toGoalId: unknown })).statusCode).toBe(404);
    expect((await settle(dana, { goalId: eveGoal, toGoalId: car })).statusCode).toBe(404);
    expect((await settle(dana, { goalId: unknown, toGoalId: car })).statusCode).toBe(404);
    expect((await settle(eve, { goalId: trip, toGoalId: eveGoal })).statusCode).toBe(404);
  });

  it("400 currency_mismatch when the two goals' currencies differ", async () => {
    const res = await settle(dana, { goalId: trip, toGoalId: rupees });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("currency_mismatch");
  });

  it("rejects unknown body fields and a non-uuid toGoalId", async () => {
    expect((await settle(dana, { goalId: trip, toGoalId: "nope" })).statusCode).toBe(400);
    expect((await settle(dana, { goalId: trip, other: car })).statusCode).toBe(400);
  });

  it("no error path recorded anything", async () => {
    expect(await contribs()).toEqual([]);
  });

  it("moves Trip's owed to Car: source owed cleared, target credited, target owed and the weekly cap undistorted", async () => {
    // Weekly cap $4: before the move Trip takes 3, Car 1 (1 capped).
    await db.update(users).set({ weeklyMoveCap: "4" }).where(eq(users.id, dana.id));
    const before = await view();
    expect(owedOf(before, trip)).toMatchObject({ owed: 3, capped: 0 });
    expect(owedOf(before, car)).toMatchObject({ owed: 1, capped: 1 });

    const res = await settle(dana, { goalId: trip, toGoalId: car });
    expect(res.statusCode).toBe(200);
    const b = res.json() as Body;
    // Moved $3 counts toward the week: capLeft 1. Trip owes nothing; Car still owes its own $2 (1 now, 1 capped).
    expect(b.safety).toMatchObject({ movedThisWeek: 3, capLeft: 1 });
    expect(owedOf(b, trip)).toMatchObject({ owed: 0, capped: 0 });
    expect(owedOf(b, car)).toMatchObject({ owed: 1, capped: 1 });
    expect(await view()).toEqual(b);

    const rows = await contribs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ goalId: car, settlesGoalId: trip, amount: "3.00", source: "rules", note: "Moved to Car", contributedOn: today });
  });

  it("the target's progress.saved goes up, the source's doesn't", async () => {
    const goals = (await app.inject({ method: "GET", url: "/goals", headers: dana.auth })).json() as { items: Array<{ id: string; progress: { saved: number }; contributions: Array<{ source: string | null; note: string | null }> }> };
    const byId = new Map(goals.items.map((g) => [g.id, g]));
    expect(byId.get(trip)!.progress.saved).toBe(0);
    expect(byId.get(trip)!.contributions).toEqual([]);
    expect(byId.get(car)!.progress.saved).toBe(3);
    expect(byId.get(car)!.contributions[0]).toMatchObject({ source: "rules", note: "Moved to Car" });
  });

  it("a second settle of the source is 400 nothing_owed (with or without toGoalId)", async () => {
    const again = await settle(dana, { goalId: trip, toGoalId: car });
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe("nothing_owed");
    const plain = await settle(dana, { goalId: trip });
    expect(plain.statusCode).toBe(400);
    expect(plain.json().error).toBe("nothing_owed");
    expect(await contribs()).toHaveLength(1);
  });

  it("without toGoalId, settle is unchanged: the target settles its own owed on itself", async () => {
    await db.update(users).set({ weeklyMoveCap: null }).where(eq(users.id, dana.id));
    expect(owedOf(await view(), car)).toMatchObject({ owed: 2, capped: 0 });
    const res = await settle(dana, { goalId: car });
    expect(res.statusCode).toBe(200);
    expect(owedOf(res.json() as Body, car)).toMatchObject({ owed: 0 });
    expect(owedOf(res.json() as Body, trip)).toMatchObject({ owed: 0 });
    const own = (await contribs()).find((c) => c.note === "From saving rules");
    expect(own).toMatchObject({ goalId: car, settlesGoalId: null, amount: "2.00", source: "rules", contributedOn: today });
  });
});

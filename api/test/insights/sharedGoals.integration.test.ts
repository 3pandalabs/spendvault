// Shared household goals (0015) on PGlite: owner-only sharing, members see only
// the allowed fields (no rules, notes or transactions), member contributions are
// recorded as source 'member' on the owner's goal, outsiders and non-shared
// goals → 404, and leaving the household removes access at once.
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

vi.mock("../../src/lib/mailer.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/lib/mailer.js")>();
  return { ...orig, sendMail: vi.fn(async (m: unknown[]) => ({ delivered: m.length, failed: 0, skipped: 0 })) };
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
import { goalContributions, householdMembers, households, savingRules, savingsGoals, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { planningRoutes } from "../../src/routes/planning.js";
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
  await app.register(planningRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string, name: string) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: name, inboundToken: `sg${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

let app: Awaited<ReturnType<typeof buildApp>>;
let ana: Awaited<ReturnType<typeof makeUser>>; // owner
let ben: Awaited<ReturnType<typeof makeUser>>; // household member
let cy: Awaited<ReturnType<typeof makeUser>>; // outsider
let trip: string; // shared
let secret: string; // not shared

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  ana = await makeUser("ana-sg@example.com", "Ana");
  ben = await makeUser("ben-sg@example.com", "Ben");
  cy = await makeUser("cy-sg@example.com", "Cy");
  [{ id: trip }] = await db.insert(savingsGoals).values({ userId: ana.id, name: "Lisbon trip", emoji: "✈️", targetAmount: "2000", targetDate: "2027-06-01", currency: "USD" }).returning();
  [{ id: secret }] = await db.insert(savingsGoals).values({ userId: ana.id, name: "Surprise gift", targetAmount: "300", currency: "USD" }).returning();
  await db.insert(goalContributions).values({ goalId: trip, userId: ana.id, amount: "250", contributedOn: "2026-11-01", note: "private note from Ana" });
  await db.insert(savingRules).values({ userId: ana.id, goalId: trip, kind: "per_purchase", match: "DoorDash", amount: "5", startsOn: "2026-11-01" });
});

describe("shared goals", () => {
  it("sharing needs a household; someone else's goal is a 404", async () => {
    const res = await app.inject({ method: "PATCH", url: `/goals/${trip}`, headers: ana.auth, payload: { shared: true } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("not_in_household");
    expect((await app.inject({ method: "PATCH", url: `/goals/${trip}`, headers: cy.auth, payload: { shared: true } })).statusCode).toBe(404);
  });

  it("the owner shares a goal with their household", async () => {
    const [h] = await db.insert(households).values({ name: "Ana household", createdBy: ana.id }).returning();
    await db.insert(householdMembers).values([
      { householdId: h.id, userId: ana.id, role: "owner" },
      { householdId: h.id, userId: ben.id, role: "member" },
    ]);
    expect((await app.inject({ method: "PATCH", url: `/goals/${trip}`, headers: ben.auth, payload: { shared: true } })).statusCode).toBe(404); // member can't share the owner's goal
    const res = await app.inject({ method: "PATCH", url: `/goals/${trip}`, headers: ana.auth, payload: { shared: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json().shared).toBe(true);
  });

  it("members see only the allowed fields of shared goals", async () => {
    const res = await app.inject({ method: "GET", url: "/household/goals", headers: ben.auth });
    expect(res.statusCode).toBe(200);
    const items = res.json().items;
    expect(items).toHaveLength(1); // the unshared goal stays private
    const g = items[0];
    expect(Object.keys(g).sort()).toEqual(["contributions", "currency", "emoji", "id", "name", "owner", "progress", "targetAmount", "targetDate"]);
    expect(g).toMatchObject({ id: trip, name: "Lisbon trip", emoji: "✈️", targetAmount: 2000, targetDate: "2027-06-01", owner: { userId: ana.id, displayName: "Ana", isMe: false } });
    expect(g.progress.saved).toBe(250);
    expect(g.contributions).toEqual([{ id: expect.any(String), amount: 250, contributedOn: "2026-11-01", member: { userId: ana.id, displayName: "Ana" } }]);
    const body = res.body;
    expect(body).not.toContain("private note");
    expect(body).not.toContain("DoorDash");
    expect(body).not.toContain("Surprise gift");
  });

  it("outsiders get nothing; non-shared or foreign goals are 404 for contributions", async () => {
    expect((await app.inject({ method: "GET", url: "/household/goals", headers: cy.auth })).json()).toEqual({ items: [] });
    expect((await app.inject({ method: "POST", url: `/household/goals/${trip}/contributions`, headers: cy.auth, payload: { amount: 10 } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/household/goals/${secret}/contributions`, headers: ben.auth, payload: { amount: 10 } })).statusCode).toBe(404);
  });

  it("a member adds a contribution (source member) the owner sees", async () => {
    const bad = await app.inject({ method: "POST", url: `/household/goals/${trip}/contributions`, headers: ben.auth, payload: { amount: -5 } });
    expect(bad.statusCode).toBe(400);
    const future = await app.inject({ method: "POST", url: `/household/goals/${trip}/contributions`, headers: ben.auth, payload: { amount: 5, date: "2099-01-01" } });
    expect(future.json().error).toBe("invalid_date");
    const res = await app.inject({ method: "POST", url: `/household/goals/${trip}/contributions`, headers: ben.auth, payload: { amount: 40, date: "2026-11-20", note: "for snacks" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().progress.saved).toBe(290);
    expect(res.json().contributions[0]).toMatchObject({ amount: 40, contributedOn: "2026-11-20", member: { userId: ben.id, displayName: "Ben" } });
    const [row] = await db.select().from(goalContributions).where(eq(goalContributions.contributorId, ben.id));
    expect(row).toMatchObject({ userId: ana.id, source: "member", goalId: trip });
    const owner = (await app.inject({ method: "GET", url: "/goals", headers: ana.auth })).json().items.find((x: { id: string }) => x.id === trip);
    expect(owner.progress.saved).toBe(290);
    expect(owner.contributions.find((c: { amount: number }) => c.amount === 40)).toMatchObject({ source: "member", note: "for snacks", contributor: { userId: ben.id, displayName: "Ben" } });
    // The member can't delete it through the owner-scoped route.
    expect((await app.inject({ method: "DELETE", url: `/goals/${trip}/contributions/${row.id}`, headers: ben.auth })).statusCode).toBe(404);
  });

  it("leaving the household removes access immediately", async () => {
    expect((await app.inject({ method: "DELETE", url: "/household/members/me", headers: ben.auth })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: "/household/goals", headers: ben.auth })).json()).toEqual({ items: [] });
    expect((await app.inject({ method: "POST", url: `/household/goals/${trip}/contributions`, headers: ben.auth, payload: { amount: 1 } })).statusCode).toBe(404);
    // Ana is alone now; her goal is still shared (she didn't leave) but nobody else can see it.
    expect((await app.inject({ method: "GET", url: "/household/goals", headers: ana.auth })).json().items.map((g: { id: string }) => g.id)).toEqual([trip]);
  });

  it("the owner leaving un-shares their goals", async () => {
    expect((await app.inject({ method: "DELETE", url: "/household/members/me", headers: ana.auth })).statusCode).toBe(204);
    const [g] = await db.select({ shared: savingsGoals.shared }).from(savingsGoals).where(eq(savingsGoals.id, trip));
    expect(g.shared).toBe(false);
  });
});

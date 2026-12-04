// 0017 research batch end to end on PGlite (every migration, real routes via inject):
// budget month on /me + /dashboard + /budgets, GET /budgets/suggestions,
// GET /reports/fixed-variable, the new alert kinds and the challenge_365 rule, each
// with another user who must never see the first user's data.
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
import { db } from "../../src/db/index.js";
import { accounts, savingsGoals, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { addDays, addMonths } from "../../src/lib/insights/util.js";
import { periodBounds, periodKeyOf, periodLabel } from "../../src/lib/insights/period.js";
import { todayFor } from "../../src/lib/userTime.js";
import { dashboardRoutes } from "../../src/routes/dashboard.js";
import { meRoutes } from "../../src/routes/me.js";
import { planningRoutes } from "../../src/routes/planning.js";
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
  await app.register(meRoutes);
  await app.register(dashboardRoutes);
  await app.register(planningRoutes);
  await app.register(savingRuleRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "T", inboundToken: `rb${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

let app: Awaited<ReturnType<typeof buildApp>>;
let alice: Awaited<ReturnType<typeof makeUser>>;
let bob: Awaited<ReturnType<typeof makeUser>>;
let aliceGoal: string;
let acctId: string;
const today = todayFor({ timezone: "America/New_York" });
const DAY = 15;
const cur = periodKeyOf(today, DAY);
let fp = 0;

async function addTxn(userId: string, postedOn: string, merchant: string, category: string, amount: number, direction: "debit" | "credit" = "debit") {
  fp += 1;
  await db.insert(transactions).values({
    userId,
    accountId: userId === alice.id ? acctId : null,
    postedOn,
    descriptionRaw: merchant.toUpperCase(),
    merchant,
    category,
    amount: amount.toFixed(2),
    direction,
    currency: "USD",
    sourceKind: "statement",
    fingerprint: `rb-${fp}`,
  });
}

const get = (who: { auth: Record<string, string> }, url: string) => app.inject({ method: "GET", url, headers: who.auth });
const patchMe = (who: { auth: Record<string, string> }, payload: Record<string, unknown>) => app.inject({ method: "PATCH", url: "/me", headers: who.auth, payload });

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  alice = await makeUser("alice-rb@example.com");
  bob = await makeUser("bob-rb@example.com");
  [{ id: acctId }] = await db.insert(accounts).values({ userId: alice.id, institution: "chase", kind: "credit_card", last4: "4242", currency: "USD" }).returning();
  [{ id: aliceGoal }] = await db.insert(savingsGoals).values({ userId: alice.id, name: "Trip", targetAmount: "1000", currency: "USD" }).returning();
  // Groceries + Netflix in each of the 3 full periods (start day 15) before the current one.
  const groceries = [400, 520, 470];
  for (let k = 1; k <= 4; k++) {
    const start = periodBounds(addMonths(cur, -k), DAY).start;
    await addTxn(alice.id, addDays(start, 2), "Netflix", "subscriptions", 15.49);
    if (k <= 3) await addTxn(alice.id, addDays(start, 3), "Whole Foods", "groceries", groceries[k - 1]);
  }
  // Spotify monthly, then charged twice (same amount, next day) a month ago.
  for (const back of [120, 90, 60, 30]) await addTxn(alice.id, addDays(today, -back), "Spotify", "subscriptions", 11.99);
  await addTxn(alice.id, addDays(today, -29), "Spotify", "subscriptions", 11.99);
});

describe("budget month (0017)", () => {
  it("defaults to calendar and validates the setting", async () => {
    const me = (await get(alice, "/me")).json();
    expect(me.monthStart).toEqual({ kind: "calendar" });
    expect(me.period).toEqual({ startDay: 1, basis: "calendar", paydayOn: null });
    expect((await patchMe(alice, { monthStart: { kind: "day", day: 29 } })).statusCode).toBe(400);
    expect((await patchMe(alice, { monthStart: { kind: "weekly" } })).statusCode).toBe(400);
    expect((await patchMe(alice, { monthStart: { kind: "payday", day: 3 } })).statusCode).toBe(400);
  });

  it("calendar dashboard is unchanged", async () => {
    const d = (await get(alice, "/dashboard")).json();
    expect(d.month).toBe(today.slice(0, 7));
    expect(d.period).toMatchObject({ month: today.slice(0, 7), startDay: 1, basis: "calendar", start: `${today.slice(0, 7)}-01` });
    expect(d.daily[0].date).toBe(`${today.slice(0, 7)}-01`);
  });

  it("a set day moves the dashboard and budgets onto periods", async () => {
    const me = (await patchMe(alice, { monthStart: { kind: "day", day: DAY } })).json();
    expect(me.monthStart).toEqual({ kind: "day", day: DAY });
    expect(me.period).toMatchObject({ startDay: DAY, basis: "day" });
    const { start, end } = periodBounds(cur, DAY);
    const d = (await get(alice, "/dashboard")).json();
    expect(d.month).toBe(cur);
    expect(d.period).toMatchObject({ month: cur, start, end, label: periodLabel(cur, DAY), startDay: DAY });
    expect(d.daily[0].date).toBe(start);
    expect(d.daily.at(-1).date).toBe(end);
    expect(d.availableMonths[0]).toBe(cur);
    // the period before: Whole Foods 400 + Netflix 15.49
    const prev = (await get(alice, `/dashboard?month=${addMonths(cur, -1)}`)).json();
    expect(prev.byCategory.find((c: { category: string }) => c.category === "groceries")?.amount).toBe(400);
    const b = (await get(alice, "/budgets")).json();
    expect(b.currentMonth).toBe(cur);
    expect(b.period).toMatchObject({ month: cur, startDay: DAY });
  });

  it("payday without an income credit falls back to calendar and says so", async () => {
    const me = (await patchMe(bob, { monthStart: { kind: "payday" } })).json();
    expect(me.period).toEqual({ startDay: 1, basis: "payday_not_found", paydayOn: null });
    const d = (await get(bob, "/dashboard")).json();
    expect(d.period).toMatchObject({ basis: "payday_not_found", startDay: 1, month: today.slice(0, 7) });
  });

  it("payday uses the latest income credit", async () => {
    const payday = addDays(today, -5);
    await addTxn(alice.id, payday, "ACME Payroll", "income", 3000, "credit");
    const me = (await patchMe(alice, { monthStart: { kind: "payday" } })).json();
    expect(me.period).toEqual({ startDay: Math.min(28, +payday.slice(8, 10)), basis: "payday", paydayOn: payday });
    // back to the fixed day for the rest of the file; bob never sees alice's payday
    await patchMe(alice, { monthStart: { kind: "day", day: DAY } });
    expect((await get(bob, "/me")).json().period.basis).toBe("payday_not_found");
  });
});

describe("GET /budgets/suggestions", () => {
  it("median of the last 3 full periods, rounded to $10", async () => {
    const r = (await get(alice, "/budgets/suggestions")).json();
    expect(r.month).toBe(cur);
    expect(r.months).toEqual([3, 2, 1].map((k) => addMonths(cur, -k)));
    expect(r.items).toContainEqual({ category: "groceries", label: "Groceries", suggested: 470, basis: "median_3m" });
  });

  it("another user gets only their own (nothing)", async () => {
    const r = (await get(bob, "/budgets/suggestions")).json();
    expect(r.items).toEqual([]);
  });
});

describe("GET /reports/fixed-variable", () => {
  it("splits a period into fixed (recurring) and variable", async () => {
    const month = addMonths(cur, -1);
    const r = (await get(alice, `/reports/fixed-variable?month=${month}`)).json();
    expect(r.month).toBe(month);
    expect(r.period).toMatchObject({ month, startDay: DAY });
    expect(r.fixed.items).toContainEqual({ merchant: "Netflix", amount: 15.49, category: "subscriptions" });
    expect(r.variable.byCategory).toContainEqual({ category: "groceries", label: "Groceries", amount: 400 });
    expect((await get(alice, "/reports/fixed-variable?month=2026-13")).statusCode).toBe(400);
  });

  it("another user sees nothing of it", async () => {
    const r = (await get(bob, `/reports/fixed-variable?month=${addMonths(cur, -1)}`)).json();
    expect(r.fixed).toEqual({ total: 0, items: [] });
    expect(r.variable).toEqual({ total: 0, byCategory: [] });
  });
});

describe("new alert kinds", () => {
  it("raises duplicate_charge for the recurring double charge, for its owner only", async () => {
    await app.inject({ method: "POST", url: "/alerts/recompute", headers: alice.auth });
    const items = (await get(alice, "/alerts")).json().items as Array<{ kind: string; merchant: string }>;
    expect(items.filter((a) => a.kind === "duplicate_charge")).toEqual([expect.objectContaining({ kind: "duplicate_charge", merchant: "Spotify" })]);
    expect(items.some((a) => a.kind === "duplicate")).toBe(false);
    await app.inject({ method: "POST", url: "/alerts/recompute", headers: bob.auth });
    expect((await get(bob, "/alerts")).json().items).toEqual([]);
  });
});

describe("challenge_365 rule", () => {
  it("creates with the default step and earns day 1 today", async () => {
    const res = await app.inject({ method: "POST", url: "/saving-rules", headers: alice.auth, payload: { goalId: aliceGoal, kind: "challenge_365" } });
    expect(res.statusCode).toBe(201);
    const rule = res.json().rules.find((r: { kind: string }) => r.kind === "challenge_365");
    expect(rule).toMatchObject({ amount: 0.01, reverse: false, startsOn: today, stats: { hits: 1, earned: 0.01 } });
    const hits = (await get(alice, "/saving-rules/hits")).json().items as Array<{ hitId: string; kind: string }>;
    expect(hits.filter((h) => h.kind === "challenge_365").map((h) => h.hitId)).toEqual([`${rule.id}:${today}`]);
  });

  it("checks the per-currency step range and the goal owner", async () => {
    const bad = await app.inject({ method: "POST", url: "/saving-rules", headers: alice.auth, payload: { goalId: aliceGoal, kind: "challenge_365", amount: 2 } });
    expect(bad.json().error).toBe("invalid_amount");
    const other = await app.inject({ method: "POST", url: "/saving-rules", headers: bob.auth, payload: { goalId: aliceGoal, kind: "challenge_365" } });
    expect(other.statusCode).toBe(404);
    const rev = await app.inject({ method: "POST", url: "/saving-rules", headers: alice.auth, payload: { goalId: aliceGoal, kind: "challenge_365", amount: 0.05, reverse: true } });
    expect(rev.json().rules.find((r: { reverse: boolean; kind: string }) => r.kind === "challenge_365" && r.reverse).stats.earned).toBe(18.25);
  });
});

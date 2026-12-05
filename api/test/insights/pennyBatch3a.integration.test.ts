// 0014 end to end on PGlite (all migrations, real routes through inject): goal
// account, detected moves (confirm/dismiss once, other user → 404), habit logs
// (daily cap, date checks, undo), and an INR user (round-up 10/50/100, limits).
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
import { accounts, goalContributions, transactions, users } from "../../src/db/schema.js";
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
async function makeUser(email: string, baseCurrency: "USD" | "INR", timezone: string | null) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "T", inboundToken: `b3a${n}${Date.now()}`, baseCurrency, timezone }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

type Who = Awaited<ReturnType<typeof makeUser>>;
type Goal = { id: string; account: null | { label: string; institutionKey: string | null; url: string | null; linkedAccountId: string | null; since: string }; contributions: Array<{ amount: number; source: string | null; note: string | null; contributedOn: string }> };
type Rules = { rules: Array<{ id: string; kind: string; maxPerDay: number | null; roundTo: number | null; minAmount: number | null; stats: { hits: number; earned: number } }>; owedByGoal: Array<{ goalId: string; owed: number }> };
type Moves = { currency: string; items: Array<{ moveId: string; goalId: string; amount: number; date: string; fromAccountId: string; toAccountId: string | null; transactionIds: string[] }> };

let app: Awaited<ReturnType<typeof buildApp>>;
let alice: Who;
let bob: Who;
let asha: Who; // INR, no timezone → Asia/Kolkata
let checking: string;
let savings: string;
let bobAccount: string;
const today = todayFor({ timezone: "America/New_York" });
const ashaToday = todayFor({ baseCurrency: "INR" });

const inject = (who: Who, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: Record<string, unknown>) => app.inject({ method, url, headers: who.auth, payload });

let fp = 0;
async function addTxn(userId: string, accountId: string | null, p: { d: string; amount: string; direction?: "debit" | "credit"; merchant?: string; category?: string; currency?: string; pending?: boolean }) {
  fp += 1;
  const [t] = await db
    .insert(transactions)
    .values({
      userId,
      accountId,
      postedOn: p.d,
      descriptionRaw: (p.merchant ?? "Transfer").toUpperCase(),
      merchant: p.merchant ?? "Transfer",
      category: p.category ?? "transfers",
      amount: p.amount,
      direction: p.direction ?? "debit",
      currency: p.currency ?? "USD",
      sourceKind: "bank",
      fingerprint: `b3a-${fp}`,
      pending: p.pending ?? false,
    })
    .returning({ id: transactions.id });
  return t.id;
}

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  alice = await makeUser("alice-b3a@example.com", "USD", "America/New_York");
  bob = await makeUser("bob-b3a@example.com", "USD", "America/New_York");
  asha = await makeUser("asha-b3a@example.com", "INR", null);
  [{ id: checking }] = await db.insert(accounts).values({ userId: alice.id, institution: "chase", kind: "bank", last4: "1111", currency: "USD" }).returning();
  [{ id: savings }] = await db.insert(accounts).values({ userId: alice.id, institution: "ally", kind: "bank", last4: "2222", currency: "USD" }).returning();
  [{ id: bobAccount }] = await db.insert(accounts).values({ userId: bob.id, institution: "chase", kind: "bank", last4: "3333", currency: "USD" }).returning();
});

describe("goal account", () => {
  let goalId: string;

  it("POST /goals stores the account; since = today", async () => {
    const res = await inject(alice, "POST", "/goals", { name: "Trip", targetAmount: 1000, account: { label: "Ally savings", institutionKey: "ally", url: "https://www.ally.com/", linkedAccountId: savings } });
    expect(res.statusCode).toBe(201);
    const g = res.json() as Goal;
    goalId = g.id;
    expect(g.account).toEqual({ label: "Ally savings", institutionKey: "ally", url: "https://www.ally.com/", linkedAccountId: savings, since: today });
  });

  it("https only; a linked account that isn't the caller's → 404", async () => {
    for (const url of ["http://ally.com", "javascript:alert(1)", "https://user:pw@ally.com", "ally.com"]) {
      const r = await inject(alice, "PATCH", `/goals/${goalId}`, { account: { label: "X", url } });
      expect(r.statusCode, url).toBe(400);
      expect(r.json().error).toBe("invalid_url");
    }
    expect((await inject(alice, "PATCH", `/goals/${goalId}`, { account: { label: "X", linkedAccountId: bobAccount } })).statusCode).toBe(404);
    expect((await inject(alice, "POST", "/goals", { name: "Y", targetAmount: 5, account: { label: "X", linkedAccountId: bobAccount } })).statusCode).toBe(404);
    expect((await inject(alice, "PATCH", `/goals/${goalId}`, { account: { label: "x".repeat(61) } })).statusCode).toBe(400);
  });

  it("other users can't patch it; null removes it; an object replaces it", async () => {
    expect((await inject(bob, "PATCH", `/goals/${goalId}`, { account: null })).statusCode).toBe(404);
    const cleared = (await inject(alice, "PATCH", `/goals/${goalId}`, { account: null })).json() as Goal;
    expect(cleared.account).toBeNull();
    const back = (await inject(alice, "PATCH", `/goals/${goalId}`, { account: { label: "Ally savings", linkedAccountId: savings } })).json() as Goal;
    expect(back.account).toEqual({ label: "Ally savings", institutionKey: null, url: null, linkedAccountId: savings, since: today });
    // Name-only patch leaves the account alone.
    const named = (await inject(alice, "PATCH", `/goals/${goalId}`, { name: "Trip 2" })).json() as Goal;
    expect(named.account?.label).toBe("Ally savings");
  });
});

describe("habit rule + detected moves", () => {
  let goalId: string;
  let habitId: string;

  beforeAll(async () => {
    const g = (await inject(alice, "POST", "/goals", { name: "Habit goal", targetAmount: 500 })).json() as Goal;
    goalId = g.id;
  });

  it("creates a habit rule (maxPerDay default 1, checked 1..10; amount ≤ 100 USD)", async () => {
    expect((await inject(alice, "POST", "/saving-rules", { goalId, kind: "habit" })).json().error).toBe("invalid_amount");
    expect((await inject(alice, "POST", "/saving-rules", { goalId, kind: "habit", amount: 101 })).json().error).toBe("invalid_amount");
    expect((await inject(alice, "POST", "/saving-rules", { goalId, kind: "habit", amount: 5, maxPerDay: 11 })).json().error).toBe("invalid_max_per_day");
    const res = await inject(alice, "POST", "/saving-rules", { goalId, kind: "habit", amount: 10, maxPerDay: 2 });
    expect(res.statusCode).toBe(201);
    const r = (res.json() as Rules).rules.find((x) => x.kind === "habit")!;
    habitId = r.id;
    expect(r.maxPerDay).toBe(2);
    const plain = (await inject(alice, "POST", "/saving-rules", { goalId, kind: "habit", amount: 1 })).json() as Rules;
    expect(plain.rules.filter((x) => x.kind === "habit").map((x) => x.maxPerDay)).toEqual([2, 1]);
  });

  it("logs up to maxPerDay per date; date checks; other user → 404; undo", async () => {
    const first = await inject(alice, "POST", `/saving-rules/${habitId}/log`, {});
    expect(first.statusCode).toBe(201);
    const b = first.json() as Rules & { log: { id: string; ruleId: string; date: string } };
    expect(b.log).toMatchObject({ ruleId: habitId, date: today });
    expect((await inject(alice, "POST", `/saving-rules/${habitId}/log`, { date: today })).statusCode).toBe(201);
    const capped = await inject(alice, "POST", `/saving-rules/${habitId}/log`);
    expect(capped.statusCode).toBe(400);
    expect(capped.json().error).toBe("daily_cap");
    expect((await inject(alice, "POST", `/saving-rules/${habitId}/log`, { date: addDays(today, 1) })).json().error).toBe("invalid_date");
    expect((await inject(alice, "POST", `/saving-rules/${habitId}/log`, { date: addDays(today, -1) })).json().error).toBe("invalid_date"); // before startsOn
    expect((await inject(bob, "POST", `/saving-rules/${habitId}/log`, {})).statusCode).toBe(404);
    expect((await inject(bob, "DELETE", `/saving-rules/${habitId}/log/${b.log.id}`)).statusCode).toBe(404);

    const view = (await inject(alice, "GET", "/saving-rules")).json() as Rules;
    expect(view.rules.find((r) => r.id === habitId)!.stats).toMatchObject({ hits: 2, earned: 20 });
    expect(view.owedByGoal.find((o) => o.goalId === goalId)!.owed).toBe(20);
    const hits = (await inject(alice, "GET", "/saving-rules/hits")).json() as { items: Array<{ hitId: string; kind: string }> };
    expect(hits.items.filter((h) => h.kind === "habit").map((h) => h.hitId)).toContain(`${habitId}:${b.log.id}`);

    expect((await inject(alice, "DELETE", `/saving-rules/${habitId}/log/${b.log.id}`)).statusCode).toBe(204);
    expect((await inject(alice, "DELETE", `/saving-rules/${habitId}/log/${b.log.id}`)).statusCode).toBe(404);
    const after = (await inject(alice, "GET", "/saving-rules")).json() as Rules;
    expect(after.owedByGoal.find((o) => o.goalId === goalId)!.owed).toBe(10);
  });

  it("a non-habit rule can't be logged", async () => {
    const r = (await inject(alice, "POST", "/saving-rules", { goalId, kind: "schedule", cadence: "week", amount: 1 })).json() as Rules;
    const sched = r.rules.find((x) => x.kind === "schedule")!;
    expect((await inject(alice, "POST", `/saving-rules/${sched.id}/log`, {})).json().error).toBe("not_habit");
    await inject(alice, "DELETE", `/saving-rules/${sched.id}`);
  });

  it("detects a pair; pending rows, other users and card debits don't count", async () => {
    await inject(alice, "PATCH", `/goals/${goalId}`, { account: { label: "Ally savings", institutionKey: "ally", linkedAccountId: savings } });
    await addTxn(alice.id, checking, { d: today, amount: "4.00" });
    await addTxn(alice.id, savings, { d: today, amount: "4.00", direction: "credit" });
    await addTxn(alice.id, checking, { d: today, amount: "9.00", pending: true });
    await addTxn(alice.id, savings, { d: today, amount: "9.00", direction: "credit" });
    const res = await inject(alice, "GET", "/saving-rules/detected-moves");
    expect(res.statusCode).toBe(200);
    const m = res.json() as Moves;
    // The earlier "Trip" goal also points at the savings account; goals are taken in creation order.
    expect(m.items).toHaveLength(1);
    expect(m.items[0]).toMatchObject({ amount: 4, date: today, fromAccountId: checking, toAccountId: savings });
    expect(m.items[0].transactionIds).toHaveLength(2);
    expect(((await inject(bob, "GET", "/saving-rules/detected-moves")).json() as Moves).items).toEqual([]);
  });

  it("confirm records a 'detected' contribution that lowers owed; decided once; other user → 404", async () => {
    const [move] = ((await inject(alice, "GET", "/saving-rules/detected-moves")).json() as Moves).items;
    expect((await inject(bob, "POST", `/saving-rules/detected-moves/${move.moveId}/confirm`)).statusCode).toBe(404);
    expect((await inject(bob, "POST", `/saving-rules/detected-moves/${move.moveId}/dismiss`)).statusCode).toBe(404);
    expect((await inject(alice, "POST", "/saving-rules/detected-moves/zzz/confirm")).statusCode).toBe(400);
    expect((await inject(alice, "POST", `/saving-rules/detected-moves/${"0".repeat(24)}/confirm`)).statusCode).toBe(404);

    const before = ((await inject(alice, "GET", "/saving-rules")).json() as Rules).owedByGoal.find((o) => o.goalId === move.goalId)?.owed ?? 0;
    const ok = await inject(alice, "POST", `/saving-rules/detected-moves/${move.moveId}/confirm`);
    expect(ok.statusCode).toBe(200);
    const after = (ok.json() as Rules).owedByGoal.find((o) => o.goalId === move.goalId)?.owed ?? 0;
    expect(after).toBe(Math.max(0, before - 4));
    const c = await db.select().from(goalContributions).where(eq(goalContributions.goalId, move.goalId));
    expect(c.filter((x) => x.source === "detected").map((x) => [x.amount, x.contributedOn, x.note])).toEqual([["4.00", today, "Detected move"]]);
    const goals = (await inject(alice, "GET", "/goals")).json() as { items: Goal[] };
    expect(goals.items.find((g) => g.id === move.goalId)!.contributions.some((x) => x.source === "detected")).toBe(true);

    const again = await inject(alice, "POST", `/saving-rules/detected-moves/${move.moveId}/confirm`);
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe("already_decided");
    expect((await inject(alice, "POST", `/saving-rules/detected-moves/${move.moveId}/dismiss`)).statusCode).toBe(409);
    expect(((await inject(alice, "GET", "/saving-rules/detected-moves")).json() as Moves).items).toEqual([]);
  });

  it("dismiss stores the decision (no contribution) and can't be repeated or confirmed", async () => {
    await addTxn(alice.id, checking, { d: today, amount: "6.00" });
    await addTxn(alice.id, savings, { d: today, amount: "6.00", direction: "credit" });
    const [move] = ((await inject(alice, "GET", "/saving-rules/detected-moves")).json() as Moves).items;
    expect(move.amount).toBe(6);
    const n0 = (await db.select().from(goalContributions).where(eq(goalContributions.userId, alice.id))).length;
    expect((await inject(alice, "POST", `/saving-rules/detected-moves/${move.moveId}/dismiss`)).statusCode).toBe(204);
    expect((await db.select().from(goalContributions).where(eq(goalContributions.userId, alice.id))).length).toBe(n0);
    expect((await inject(alice, "POST", `/saving-rules/detected-moves/${move.moveId}/dismiss`)).statusCode).toBe(409);
    expect((await inject(alice, "POST", `/saving-rules/detected-moves/${move.moveId}/confirm`)).statusCode).toBe(409);
    expect(((await inject(alice, "GET", "/saving-rules/detected-moves")).json() as Moves).items).toEqual([]);
  });
});

describe("INR user", () => {
  let goalId: string;

  beforeAll(async () => {
    const g = (await inject(asha, "POST", "/goals", { name: "Goa", targetAmount: 50000 })).json() as Goal;
    goalId = g.id;
  });

  it("round_up takes 10/50/100 (not 1/2/5) and rounds rupees", async () => {
    const bad = await inject(asha, "POST", "/saving-rules", { goalId, kind: "round_up", roundTo: 5 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("invalid_round_to");
    const res = await inject(asha, "POST", "/saving-rules", { goalId, kind: "round_up", roundTo: 100 });
    expect(res.statusCode).toBe(201);
    const [acct] = await db.insert(accounts).values({ userId: asha.id, institution: "hdfc", kind: "credit_card", last4: "4444", currency: "INR" }).returning();
    await addTxn(asha.id, acct.id, { d: ashaToday, amount: "243.00", merchant: "Swiggy", category: "food_delivery", currency: "INR" });
    const view = (await inject(asha, "GET", "/saving-rules")).json() as Rules & { currency: string };
    expect(view.currency).toBe("INR");
    const r = view.rules.find((x) => x.kind === "round_up")!;
    expect(r.roundTo).toBe(100);
    expect(r.stats).toMatchObject({ hits: 1, earned: 57 });
    expect(view.owedByGoal).toEqual([{ goalId, owed: 57, capped: 0 }]); // 0024 adds capped (0 without a weekly cap)
    // USD still refuses 100.
    const usdGoal = (await inject(bob, "POST", "/goals", { name: "Z", targetAmount: 10 })).json() as Goal;
    expect((await inject(bob, "POST", "/saving-rules", { goalId: usdGoal.id, kind: "round_up", roundTo: 100 })).json().error).toBe("invalid_round_to");
  });

  it("INR caps and payday default; habit logs use the user's (IST) today", async () => {
    const habit = await inject(asha, "POST", "/saving-rules", { goalId, kind: "habit", amount: 2000 });
    expect(habit.statusCode).toBe(201);
    expect((await inject(asha, "POST", "/saving-rules", { goalId, kind: "habit", amount: 5001 })).json().error).toBe("invalid_amount");
    expect((await inject(asha, "POST", "/saving-rules", { goalId, kind: "per_purchase", match: "zomato", amount: 20000 })).statusCode).toBe(201);
    const pay = (await inject(asha, "POST", "/saving-rules", { goalId, kind: "payday", amount: 10 })).json() as Rules;
    expect(pay.rules.find((x) => x.kind === "payday")!.minAmount).toBe(10000);
    const habitId = (habit.json() as Rules).rules.find((x) => x.kind === "habit")!.id;
    const log = (await inject(asha, "POST", `/saving-rules/${habitId}/log`, {})).json() as { log: { date: string } };
    expect(log.log.date).toBe(ashaToday);
  });
});

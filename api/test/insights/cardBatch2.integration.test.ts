// 0026 card batch 2 end to end on PGlite (every migration, real routes via inject):
// threshold on /me, GET /cards/overview, APR entry, fees per card, the balance-transfer
// calculator, the sign-up bonus tracker and the alert sweep; another user never sees or
// edits the first user's cards.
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
import { and, eq } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import { accounts, alerts, documents, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { addDays, addMonths, daysInMonth, monthOf } from "../../src/lib/insights/util.js";
import { recomputeAlertsForUser } from "../../src/lib/insights/sweep.js";
import { todayFor } from "../../src/lib/userTime.js";
import { cardToolRoutes } from "../../src/routes/cardTools.js";
import { meRoutes } from "../../src/routes/me.js";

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
  await app.register(cardToolRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "T", inboundToken: `cb${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

let app: Awaited<ReturnType<typeof buildApp>>;
let alice: Awaited<ReturnType<typeof makeUser>>;
let bob: Awaited<ReturnType<typeof makeUser>>;
let cardId: string;
const today = todayFor({ timezone: "America/New_York" });
// Statements close 3 days from now each month → the next closing is 3 days away.
const close = addDays(today, 3);
const day = Number(close.slice(8, 10));
const closeIn = (k: number) => {
  const m = addMonths(monthOf(close), k);
  return `${m}-${String(Math.min(day, daysInMonth(m))).padStart(2, "0")}`;
};
let fp = 0;

const req = (who: { auth: Record<string, string> }, method: "GET" | "PUT" | "POST" | "DELETE" | "PATCH", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: who.auth, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  alice = await makeUser("alice-cb@example.com");
  bob = await makeUser("bob-cb@example.com");
  [{ id: cardId }] = await db.insert(accounts).values({ userId: alice.id, institution: "chase", kind: "credit_card", last4: "4242", currency: "USD" }).returning();
  // Two statements, both ~60% of a $5,000 limit; the latest prints a 21.99% purchase APR.
  for (const [k, bal, apr] of [[-2, "3000.00", null], [-1, "3100.00", "21.99"]] as const) {
    fp += 1;
    await db.insert(documents).values({
      userId: alice.id,
      accountId: cardId,
      kind: "statement",
      status: "parsed",
      source: "upload",
      closingBalance: bal,
      creditLimit: "5000.00",
      purchaseApr: apr,
      periodEnd: closeIn(k),
      dueDate: addDays(closeIn(k), 25),
      mimeType: "application/pdf",
      sha256: String(fp).repeat(64).slice(0, 64),
      sizeBytes: 1,
      processedAt: new Date(),
    });
  }
  for (const [postedOn, amount, category, desc, direction] of [
    [addDays(today, -20), 120, "shopping", "SHOP", "debit"],
    [addDays(today, -40), 15, "fees_charges", "FOREIGN TRANSACTION FEE", "debit"],
    [addDays(today, -10), 200, "dining", "RESTAURANT", "debit"],
  ] as const) {
    fp += 1;
    await db.insert(transactions).values({
      userId: alice.id,
      accountId: cardId,
      postedOn,
      descriptionRaw: desc,
      merchant: desc,
      category,
      amount: amount.toFixed(2),
      direction,
      currency: "USD",
      sourceKind: "statement",
      fingerprint: `cb-${fp}`,
    });
  }
});

describe("card batch 2 (0026)", () => {
  it("threshold defaults to 30, is editable and can be switched off", async () => {
    expect((await req(alice, "GET", "/me")).json().cardUtilThreshold).toBe(30);
    expect((await req(alice, "PATCH", "/me", { cardUtilThreshold: 0 })).statusCode).toBe(400);
    expect((await req(alice, "PATCH", "/me", { cardUtilThreshold: null })).json().cardUtilThreshold).toBeNull();
    expect((await req(alice, "PATCH", "/me", { cardUtilThreshold: 30 })).json().cardUtilThreshold).toBe(30);
  });

  it("overview: closing date, utilization, statement APR, then the user's APR", async () => {
    const o = (await req(alice, "GET", "/cards/overview")).json();
    expect(o.threshold).toBe(30);
    expect(o.items).toHaveLength(1);
    const c = o.items[0];
    expect(c.closing).toMatchObject({ lastClosingDate: closeIn(-1), nextClosingDate: close, daysUntilClosing: 3, payByDate: addDays(close, -2) });
    expect(c.utilization).toMatchObject({ balance: 3100, limit: 5000, ratio: 0.62, source: "statement", overThreshold: true, statementsOver: 2, limitIncreaseHint: true });
    expect(c.interest).toMatchObject({ apr: 21.99, aprSource: "statement", statementApr: 21.99 });
    expect((await req(alice, "PUT", `/cards/${cardId}/apr`, { apr: 18.5 })).json()).toEqual({ accountId: cardId, apr: 18.5 });
    const c2 = (await req(alice, "GET", "/cards/overview")).json().items[0];
    expect(c2.interest).toMatchObject({ apr: 18.5, aprSource: "user", fullPayAvoidsMonthly: Math.round(3100 * 18.5 / 12) / 100 });
    expect((await req(bob, "GET", "/cards/overview")).json().items).toEqual([]);
    expect((await req(bob, "PUT", `/cards/${cardId}/apr`, { apr: 1 })).statusCode).toBe(404);
  });

  it("fees per card + the FX note", async () => {
    const f = (await req(alice, "GET", "/cards/fees")).json();
    expect(f.items[0]).toMatchObject({ accountId: cardId, total: 15 });
    expect(f.items[0].notes[0]).toMatch(/foreign transaction fees of \$15/);
    expect((await req(bob, "GET", "/cards/fees")).json().items).toEqual([]);
  });

  it("balance-transfer calculator validates and computes", async () => {
    const r = await req(alice, "POST", "/cards/balance-transfer", { balance: 1200, currentApr: 24, transferFeePct: 3, promoApr: 0, promoMonths: 12, monthlyPayment: 100 });
    expect(r.json().transfer).toMatchObject({ months: 13, fee: 36 });
    expect((await req(alice, "POST", "/cards/balance-transfer", { balance: 1200, currentApr: 24, transferFeePct: 30, promoApr: 0, promoMonths: 12, monthlyPayment: 100 })).statusCode).toBe(400);
    expect((await req(alice, "POST", "/cards/balance-transfer", { balance: 1, currentApr: 1, transferFeePct: 1, promoApr: 0, promoMonths: 1, monthlyPayment: 1, offer: "x" })).statusCode).toBe(400);
  });

  it("sign-up bonus: create, progress, other user 404, alert, delete", async () => {
    const body = { description: "60,000 points", spendTarget: 1000, startDate: addDays(today, -30), deadline: addDays(today, 5) };
    expect((await req(alice, "PUT", `/cards/${cardId}/bonus`, { ...body, deadline: addDays(today, -31) })).statusCode).toBe(400);
    expect((await req(bob, "PUT", `/cards/${cardId}/bonus`, body)).statusCode).toBe(404);
    const v = (await req(alice, "PUT", `/cards/${cardId}/bonus`, body)).json();
    expect(v).toMatchObject({ accountId: cardId, spent: 320, remaining: 680, status: "behind", daysLeft: 5 });
    expect((await req(alice, "GET", "/cards/bonuses")).json().items).toHaveLength(1);
    expect((await req(bob, "GET", "/cards/bonuses")).json().items).toEqual([]);
    expect((await req(bob, "DELETE", `/cards/${cardId}/bonus`)).statusCode).toBe(404);

    await recomputeAlertsForUser(alice.id);
    const kinds = (await db.select().from(alerts).where(eq(alerts.userId, alice.id))).map((a) => a.kind).sort();
    expect(kinds).toEqual(expect.arrayContaining(["card_bonus_deadline", "card_closing_soon", "card_utilization_high"]));
    // threshold off → no new utilization/closing alerts on a fresh run
    await db.delete(alerts).where(and(eq(alerts.userId, alice.id)));
    await req(alice, "PATCH", "/me", { cardUtilThreshold: null });
    await recomputeAlertsForUser(alice.id);
    const after = (await db.select().from(alerts).where(eq(alerts.userId, alice.id))).map((a) => a.kind);
    expect(after).not.toContain("card_closing_soon");
    expect(after).not.toContain("card_utilization_high");
    expect((await req(alice, "DELETE", `/cards/${cardId}/bonus`)).statusCode).toBe(204);
    expect((await req(alice, "GET", "/me/export")).json().cardAprs).toEqual([{ accountId: cardId, apr: 18.5 }]);
  });
});

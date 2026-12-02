// 0012 pending bank transactions end to end on PGlite (every migration) with the
// fake Stripe API and the real dashboard + transactions routes: pending rows are
// stored flagged, never supersede a statement line nor cover one, stay out of
// the totals but show in GET /transactions, GET /dashboard `pending` and safe to
// spend; when the same id posts the SAME row is updated (user edits kept) and
// only then supersedes the statement line; a voided pending row is deleted.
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

import { and, eq } from "drizzle-orm";
import Fastify, { type FastifyError } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { migrate } from "drizzle-orm/pglite/migrator";
import { db } from "../../src/db/index.js";
import { accounts, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { beginStripeLink, createConnection, stripeCustomerOf, syncConnection } from "../../src/lib/bank/db.js";
import { createStripeFcProvider } from "../../src/lib/bank/stripeFc.js";
import { matchCandidates } from "../../src/lib/ingest/process.js";
import { loadTxns } from "../../src/lib/insights/load.js";
import { dashboardRoutes } from "../../src/routes/dashboard.js";
import { transactionRoutes } from "../../src/routes/transactions.js";
import { CARD, SESSION_ID, fakeStripe, fcTxn } from "../fixtures/stripeFc.js";

const f = fakeStripe();
const provider = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: "whsec_x", transport: f.transport });
const lookup = (name: string) => (name === "stripe" ? provider : null);

// Everything dated "now" (UTC user) so it all lands in the current month.
const UBER = fcTxn("fctxn_Pend001", CARD.id, -4500, 0, "UBER *TRIP HELP.UBER.COM", "pending");
const CAFE = fcTxn("fctxn_Pend002", CARD.id, -2000, 0, "BLUE BOTTLE CAFE", "pending");
f.state.txns = [UBER, CAFE];

const today = new Date().toISOString().slice(0, 10);
let app: Awaited<ReturnType<typeof buildApp>>;
let userId: string;
let auth: { authorization: string };
let acctId: string;
let stmtUberId: string;
let connId: string;

async function buildApp() {
  const a = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  a.setValidatorCompiler(validatorCompiler);
  a.setSerializerCompiler(serializerCompiler);
  await a.register(authPlugin);
  a.setErrorHandler((err: FastifyError, _req, reply) => {
    if (err instanceof DomainError) return reply.code(err.status).send({ error: err.message, code: err.code });
    if (err.validation) return reply.code(400).send({ error: err.message || "invalid_request", code: "VALIDATION" });
    return reply.code(err.statusCode ?? 500).send({ error: String(err.message) });
  });
  await a.register(transactionRoutes);
  await a.register(dashboardRoutes);
  await a.ready();
  return a;
}

const bankRow = async (providerTxnId: string) =>
  (await db.select().from(transactions).where(and(eq(transactions.userId, userId), eq(transactions.providerTxnId, providerTxnId))))[0];
const stmtUber = async () => (await db.select().from(transactions).where(eq(transactions.id, stmtUberId)))[0];
const uberSide = { amount: "45.00", direction: "debit", postedOn: today, description: "UBER TRIP", merchant: "Uber" };
const dashboard = async () => (await app.inject({ method: "GET", url: "/dashboard", headers: auth })).json();

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  const [u] = await db
    .insert(users)
    .values({ email: "pending@example.com", passwordHash: "x", displayName: "P", inboundToken: "tokpend1", baseCurrency: "USD", timezone: "UTC", monthlyBudget: "1000.00" } as never)
    .returning({ id: users.id });
  userId = u.id;
  auth = { authorization: `Bearer ${signAccessToken({ sub: userId })}` };
  const [acct] = await db.insert(accounts).values({ userId, institution: "chase", kind: "credit_card", last4: "4242", currency: "USD" }).returning({ id: accounts.id });
  acctId = acct.id;
  const stmt = (fingerprint: string, descriptionRaw: string, merchant: string, category: string, amount: string) =>
    ({ userId, accountId: acctId, postedOn: today, descriptionRaw, merchant, category, amount, direction: "debit", currency: "USD", sourceKind: "statement", fingerprint }) as const;
  const [s] = await db.insert(transactions).values(stmt("stmt-pend-1", "UBER TRIP", "Uber", "transport", "45.00")).returning({ id: transactions.id });
  stmtUberId = s.id;
  await db.insert(transactions).values(stmt("stmt-pend-2", "WHOLE FOODS MARKET", "Whole Foods", "groceries", "100.00"));

  await beginStripeLink(userId, provider);
  const e = await provider.exchangeEnrollment({ sessionId: SESSION_ID }, { nonce: null, accountHolder: await stripeCustomerOf(userId) });
  connId = (await createConnection(userId, provider, e, await provider.listAccounts(e.accessToken))).id;
  expect(await syncConnection(connId, lookup)).toMatchObject({ status: "ok", added: 0 }); // first pass only subscribes
}, 120_000);

describe("pending bank transactions (0012)", () => {
  it("pending rows are stored with pending = true and supersede nothing", async () => {
    const out = await syncConnection(connId, lookup);
    expect(out).toMatchObject({ status: "ok", added: 2, posted: 0, superseded: 0 });
    const uber = await bankRow("stripe:fctxn_Pend001");
    expect(uber).toMatchObject({ pending: true, sourceKind: "bank", amount: "45.00", supersededBy: null });
    expect((await bankRow("stripe:fctxn_Pend002")).pending).toBe(true);
    // Same amount, card and day as the statement line, but a pending row never wins.
    expect((await stmtUber()).supersededBy).toBeNull();
    // ...nor covers a statement/CSV line that arrives later (coveringBankTxn in ingest/process.ts).
    expect(await matchCandidates(db, userId, ["bank"], uberSide, acctId, "chase", "4242", "statement", false)).toEqual([]);
    // Re-sync of the same refresh changes nothing.
    expect(await syncConnection(connId, lookup)).toMatchObject({ added: 0, posted: 0, superseded: 0, removed: 0 });
  });

  it("spend loaders and dashboard totals leave pending rows out; dashboard `pending` and safe to spend count them", async () => {
    const spend = await loadTxns(userId, "USD");
    expect(spend.some((t) => t.sourceKind === "bank")).toBe(false);
    const d = await dashboard();
    expect(d.totals.spend).toBe(145); // the two statement lines only
    expect(d.totals.txnCount).toBe(2);
    expect(d.pending).toEqual({ count: 2, amount: 65 });
    expect(d.safeToSpend).toMatchObject({ basis: "budget", base: 1000, spent: 145, pending: 65 });
    expect(d.safeToSpend.amount).toBe(round(1000 - 145 - 65 - d.safeToSpend.upcoming));
  });

  it("GET /transactions lists pending rows with pending: true", async () => {
    const res = await app.inject({ method: "GET", url: "/transactions", headers: auth });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<{ id: string; pending: boolean; sourceKind: string; descriptionRaw: string }>;
    expect(items).toHaveLength(4);
    expect(items.filter((t) => t.pending).map((t) => t.descriptionRaw).sort()).toEqual(["BLUE BOTTLE CAFE", "UBER *TRIP HELP.UBER.COM"]);
    expect(items.filter((t) => !t.pending).every((t) => t.sourceKind === "statement")).toBe(true);
  });

  it("pending rows: amount/date read-only, splits refused, category + note editable", async () => {
    const uber = await bankRow("stripe:fctxn_Pend001");
    const amt = await app.inject({ method: "PATCH", url: `/transactions/${uber.id}`, headers: auth, payload: { amount: 1 } });
    expect(amt.statusCode).toBe(409);
    const split = await app.inject({
      method: "PUT",
      url: `/transactions/${uber.id}/splits`,
      headers: auth,
      payload: { parts: [{ category: "transport", amount: 40 }, { category: "dining", amount: 5 }] },
    });
    expect(split.statusCode).toBe(409);
    expect(split.json().error).toBe("pending");
    const edit = await app.inject({ method: "PATCH", url: `/transactions/${uber.id}`, headers: auth, payload: { category: "travel", note: "airport ride", tags: ["trip"] } });
    expect(edit.statusCode).toBe(200);
    expect(edit.json()).toMatchObject({ pending: true, category: "travel", categoryLocked: true, note: "airport ride" });
  });

  it("when the same id posts, the SAME row is updated (edits kept) and only then supersedes the statement line", async () => {
    const before = await bankRow("stripe:fctxn_Pend001");
    (f.state.accounts.get(CARD.id)!.transaction_refresh as { id: string }).id = "fctxnref_Fake002";
    f.state.txns.push({ ...UBER, status: "posted", description: "UBER *TRIP", transaction_refresh: "fctxnref_Fake002" });
    const out = await syncConnection(connId, lookup);
    expect(out).toMatchObject({ status: "ok", added: 0, posted: 1, superseded: 1 });
    const after = await bankRow("stripe:fctxn_Pend001");
    expect(after.id).toBe(before.id);
    expect(after).toMatchObject({ pending: false, descriptionRaw: "UBER *TRIP", category: "travel", categoryLocked: true, note: "airport ride", tags: ["trip"] });
    expect((await stmtUber()).supersededBy).toBe(after.id);
    expect(await db.select().from(transactions).where(and(eq(transactions.userId, userId), eq(transactions.providerTxnId, "stripe:fctxn_Pend001")))).toHaveLength(1);
    // Posted: it now covers later lines and counts as spend (replacing the statement copy).
    expect((await matchCandidates(db, userId, ["bank"], uberSide, acctId, "chase", "4242", "csv", false)).map((c) => c.id)).toEqual([after.id]);
    const d = await dashboard();
    expect(d.totals.spend).toBe(145);
    expect(d.pending).toEqual({ count: 1, amount: 20 });
  });

  it("a pending row that is voided is deleted", async () => {
    (f.state.accounts.get(CARD.id)!.transaction_refresh as { id: string }).id = "fctxnref_Fake003";
    f.state.txns.push({ ...CAFE, status: "void", transaction_refresh: "fctxnref_Fake003" });
    const out = await syncConnection(connId, lookup);
    expect(out).toMatchObject({ status: "ok", removed: 1 });
    expect(await bankRow("stripe:fctxn_Pend002")).toBeUndefined();
    const d = await dashboard();
    expect(d.pending).toEqual({ count: 0, amount: 0 });
    expect(d.safeToSpend.pending).toBe(0);
  });
});

function round(n: number) {
  return Math.round(n * 100) / 100;
}

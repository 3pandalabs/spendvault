// Business mode end to end on a real (in-process) Postgres: PGlite runs every
// drizzle/*.sql migration, the real routes run through Fastify inject, and only
// the mailer is mocked. Covers the accountant invite email (no financial data),
// accepting with the invited email, read-only access, revoke, and the
// GET /transactions/:id read-time business-rule resolution.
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

const sent = vi.hoisted(() => [] as Array<{ to: string; subject: string; html: string; text: string }>);
vi.mock("../../src/lib/mailer.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/lib/mailer.js")>();
  return {
    ...orig,
    sendMail: vi.fn(async (messages: typeof sent) => {
      sent.push(...messages);
      return { delivered: messages.length, failed: 0, skipped: 0 };
    }),
  };
});

import Fastify, { type FastifyError } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { migrate } from "drizzle-orm/pglite/migrator";
import { db } from "../../src/db/index.js";
import { accounts, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { accountantGuard, CLIENT_HEADER } from "../../src/lib/business/access.js";
import { activeGrant, touchGrant } from "../../src/lib/business/db.js";
import { businessRoutes } from "../../src/routes/business.js";
import { receiptRoutes } from "../../src/routes/receipts.js";
import { transactionRoutes } from "../../src/routes/transactions.js";

type App = Awaited<ReturnType<typeof buildApp>>;

async function buildApp() {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  app.addHook("onRequest", accountantGuard(activeGrant, touchGrant));
  // Same mapping as src/index.ts for the errors these routes throw.
  app.setErrorHandler((err: FastifyError, _req, reply) => {
    if (err instanceof DomainError) return reply.code(err.status).send({ error: err.message, code: err.code });
    if (err.validation) return reply.code(400).send({ error: err.message || "invalid_request", code: "VALIDATION" });
    return reply.code(err.statusCode ?? 500).send({ error: String(err.message) });
  });
  await app.register(transactionRoutes);
  await app.register(receiptRoutes);
  await app.register(businessRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string, displayName: string, extra: Partial<typeof users.$inferInsert> = {}) {
  n += 1;
  const [u] = await db
    .insert(users)
    .values({ email, passwordHash: "x", displayName, inboundToken: `tok${n}${Date.now()}`, baseCurrency: "USD", ...extra })
    .returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

const MERCHANT_AMOUNT = "4321.98"; // unusual so we can prove it never reaches the email
let app: App;
let owner: Awaited<ReturnType<typeof makeUser>>;
let accountant: Awaited<ReturnType<typeof makeUser>>;
let stranger: Awaited<ReturnType<typeof makeUser>>;
const txn: Record<string, string> = {};

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  owner = await makeUser("owner@example.com", "Olivia Owner", { businessMode: true, businessName: "Olivia Design LLC" });
  accountant = await makeUser("cpa@example.com", "Casey CPA");
  stranger = await makeUser("someone@example.com", "Sam Stranger");
  const [acct] = await db.insert(accounts).values({ userId: owner.id, institution: "chase", kind: "credit_card", last4: "1234", currency: "USD" }).returning();
  const rows = [
    { key: "byRule", merchant: "Adobe", category: "software", amount: "54.99" },
    { key: "ownWins", merchant: "Adobe", category: "software", amount: "19.99", bizUse: "personal" },
    { key: "personal", merchant: "Whole Foods", category: "groceries", amount: MERCHANT_AMOUNT, bizUse: "personal" },
    { key: "unmarked", merchant: "Netflix", category: "entertainment", amount: "15.49" },
    { key: "split", merchant: "Verizon", category: "utilities", amount: "100.00", bizUse: "split", bizPct: 40 },
  ];
  for (const r of rows) {
    const [t] = await db
      .insert(transactions)
      .values({
        userId: owner.id,
        accountId: acct.id,
        postedOn: "2026-10-15",
        descriptionRaw: r.merchant.toUpperCase(),
        merchant: r.merchant,
        category: r.category,
        amount: r.amount,
        direction: "debit",
        currency: "USD",
        sourceKind: "statement",
        fingerprint: `fp-${r.key}`,
        bizUse: r.bizUse ?? null,
        bizPct: r.bizPct ?? null,
      })
      .returning();
    txn[r.key] = t.id;
  }
}, 60_000);

const get = (url: string, headers: Record<string, string>) => app.inject({ method: "GET", url, headers });

describe("GET /transactions/:id resolves business rules at read time", () => {
  it("unmarked before a rule, rule-marked after, own marker wins", async () => {
    let r = await get(`/transactions/${txn.byRule}`, owner.auth);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ bizUse: null, bizByRule: false });

    const rule = await app.inject({ method: "POST", url: "/business/rules", headers: owner.auth, payload: { merchant: "adobe", use: "business", scheduleCLine: "office" } });
    expect(rule.statusCode).toBe(201);

    r = await get(`/transactions/${txn.byRule}`, owner.auth);
    expect(r.json()).toMatchObject({ bizUse: "business", bizPct: 100, bizByRule: true });

    // Same merchant, but the row carries its own marker: the row wins.
    r = await get(`/transactions/${txn.ownWins}`, owner.auth);
    expect(r.json()).toMatchObject({ bizUse: "personal", bizPct: 0, bizByRule: false });

    // Detail agrees with the list endpoint for every row.
    const list = (await get("/transactions?limit=50", owner.auth)).json() as { items: Array<{ id: string; bizUse: string | null; bizPct: number | null; bizByRule: boolean; scheduleCLine: string | null }> };
    for (const item of list.items) {
      const d = (await get(`/transactions/${item.id}`, owner.auth)).json();
      expect({ id: item.id, bizUse: d.bizUse, bizPct: d.bizPct, bizByRule: d.bizByRule, scheduleCLine: d.scheduleCLine }).toEqual({
        id: item.id,
        bizUse: item.bizUse,
        bizPct: item.bizPct,
        bizByRule: item.bizByRule,
        scheduleCLine: item.scheduleCLine,
      });
    }
  });

  it("a rule only marks its own merchant and its own user's rows (list + detail)", async () => {
    // Another user's rule for the owner's unmarked merchant must not leak across.
    const other = await app.inject({ method: "POST", url: "/business/rules", headers: stranger.auth, payload: { merchant: "netflix", use: "business" } });
    expect(other.statusCode).toBe(201);
    const list = (await get("/transactions?limit=50", owner.auth)).json() as { items: Array<{ id: string; bizUse: string | null; bizByRule: boolean; scheduleCLine: string | null }> };
    const byId = new Map(list.items.map((i) => [i.id, i]));
    expect(byId.get(txn.unmarked)).toMatchObject({ bizUse: null, bizByRule: false });
    expect(byId.get(txn.personal)).toMatchObject({ bizUse: "personal", bizByRule: false, scheduleCLine: "supplies" });
    expect(byId.get(txn.byRule)).toMatchObject({ bizUse: "business", bizByRule: true, scheduleCLine: "office" });
    expect((await get(`/transactions/${txn.unmarked}`, owner.auth)).json()).toMatchObject({ bizUse: null, bizByRule: false });
    // biz filter agrees.
    const biz = (await get("/transactions?biz=business", owner.auth)).json().items.map((i: { id: string }) => i.id).sort();
    expect(biz).toEqual([txn.byRule, txn.split].sort());
  });

  it("the list reports hasSplit for split rows", async () => {
    const s = await app.inject({
      method: "PUT",
      url: `/transactions/${txn.split}/splits`,
      headers: owner.auth,
      payload: { parts: [{ category: "utilities", amount: 60 }, { category: "shopping", amount: 40 }] },
    });
    expect(s.statusCode).toBe(200);
    const list = (await get("/transactions?limit=50", owner.auth)).json() as { items: Array<{ id: string; hasSplit: boolean }> };
    expect(list.items.find((i) => i.id === txn.split)?.hasSplit).toBe(true);
    expect(list.items.find((i) => i.id === txn.unmarked)?.hasSplit).toBe(false);
  });

  it("PATCH returns the rule-resolved marker too", async () => {
    const r = await app.inject({ method: "PATCH", url: `/transactions/${txn.byRule}`, headers: owner.auth, payload: { note: "annual plan" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ bizUse: "business", bizByRule: true });
  });

  it("another user's transaction stays 404", async () => {
    expect((await get(`/transactions/${txn.byRule}`, stranger.auth)).statusCode).toBe(404);
  });
});

describe("accountant invite → accept → read-only → revoke", () => {
  let token = "";
  let grantId = "";

  it("sends one invite email with names and the link only", async () => {
    const r = await app.inject({ method: "POST", url: "/business/accountants", headers: owner.auth, payload: { email: "CPA@Example.com" } });
    expect(r.statusCode).toBe(201);
    const body = r.json();
    expect(body.emailed).toBe(true);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ email: "cpa@example.com", status: "pending" });
    grantId = body.items[0].id;

    expect(sent).toHaveLength(1);
    const mail = sent[0];
    expect(mail.to).toBe("cpa@example.com");
    expect(mail.subject).toContain("Olivia Owner");
    expect(mail.subject).toContain("Olivia Design LLC");
    const m = mail.text.match(/https:\/\/spendvault\.test\/business\/join\?token=([^\s]+)/);
    expect(m).not.toBeNull();
    token = decodeURIComponent(m![1]);
    expect(mail.html).toContain(`token=${m![1]}`);
    // No financial data of any kind.
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).not.toMatch(/\$\s?\d|\d+\.\d{2}/);
      for (const leak of [MERCHANT_AMOUNT, "4,321", "Whole Foods", "Adobe", "Verizon", "Netflix", "1234", "owner@example.com"]) expect(part).not.toContain(leak);
    }
  });

  it("the token is stored hashed, not in clear", async () => {
    const r = await db.execute<{ token_hash: string }>(`SELECT token_hash FROM accountant_grants` as never);
    expect(r.rows[0].token_hash).not.toBe(token);
    expect(r.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a different signed-in account cannot accept", async () => {
    const preview = (await get(`/accountant/join?token=${encodeURIComponent(token)}`, stranger.auth)).json();
    expect(preview).toMatchObject({ valid: false, code: "wrong_account", businessName: "Olivia Design LLC" });
    const r = await app.inject({ method: "POST", url: "/accountant/join", headers: stranger.auth, payload: { token } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("wrong_account");
  });

  it("the owner cannot accept their own invite", async () => {
    const r = await app.inject({ method: "POST", url: "/accountant/join", headers: owner.auth, payload: { token } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("cannot_accept_own_invite");
  });

  it("before accepting, the accountant has no access", async () => {
    const r = await get("/business/profile", { ...accountant.auth, [CLIENT_HEADER]: owner.id });
    expect(r.statusCode).toBe(404);
  });

  it("the invited email signed in accepts", async () => {
    const preview = (await get(`/accountant/join?token=${encodeURIComponent(token)}`, accountant.auth)).json();
    expect(preview).toMatchObject({ valid: true, code: null, businessName: "Olivia Design LLC", ownerName: "Olivia Owner" });
    const r = await app.inject({ method: "POST", url: "/accountant/join", headers: accountant.auth, payload: { token } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ownerId: owner.id, clients: [{ ownerId: owner.id, businessName: "Olivia Design LLC" }] });
    // Single use.
    const again = await app.inject({ method: "POST", url: "/accountant/join", headers: accountant.auth, payload: { token } });
    expect(again.statusCode).toBe(400);
    const grants = (await get("/business/accountants", owner.auth)).json();
    expect(grants.items[0]).toMatchObject({ id: grantId, status: "active", accountantName: "Casey CPA" });
  });

  it("reads only business and split rows", async () => {
    const h = { ...accountant.auth, [CLIENT_HEADER]: owner.id };
    const profile = await get("/business/profile", h);
    expect(profile.statusCode).toBe(200);
    expect(profile.json()).toMatchObject({ ownerId: owner.id, viewer: "accountant", readOnly: true });

    const list = await get("/business/transactions?year=2026&use=all", h);
    expect(list.statusCode).toBe(200);
    const ids = (list.json().items as Array<{ id: string }>).map((i) => i.id).sort();
    expect(ids).toEqual([txn.byRule, txn.split].sort());

    const summary = (await get("/business/summary?year=2026", h)).json();
    expect(summary.personal).toBeNull();
    expect(summary.unmarked).toBeNull();

    const csv = await get("/business/export/accountant.csv?year=2026&businessOnly=false", h);
    expect(csv.statusCode).toBe(200);
    expect(csv.body).toContain("Adobe");
    expect(csv.body).not.toContain("Whole Foods");
    expect(csv.body).not.toContain("Netflix");
  });

  it("every write and every non-allow-listed route is refused", async () => {
    const h = { ...accountant.auth, [CLIENT_HEADER]: owner.id };
    const writes = [
      app.inject({ method: "PUT", url: "/business/transactions/mark", headers: h, payload: { ids: [txn.unmarked], use: "business" } }),
      app.inject({ method: "POST", url: "/business/rules", headers: h, payload: { merchant: "netflix", use: "business" } }),
      app.inject({ method: "POST", url: "/business/accountants", headers: h, payload: { email: "x@example.com" } }),
      app.inject({ method: "PATCH", url: `/transactions/${txn.personal}`, headers: h, payload: { note: "x" } }),
    ];
    for (const r of await Promise.all(writes)) expect(r.json().error).toBe("accountant_read_only");
    for (const url of ["/transactions", `/transactions/${txn.personal}`, "/business/accountants", "/business/rules"]) {
      const r = await get(url, h);
      expect(r.statusCode, url).toBe(403);
      expect(r.json().error).toBe("accountant_route_not_allowed");
    }
    // Without the header the accountant is just themselves: the owner's rows are 404.
    expect((await get(`/transactions/${txn.byRule}`, accountant.auth)).statusCode).toBe(404);
    // Nothing changed.
    const [row] = await db.select({ bizUse: transactions.bizUse }).from(transactions).where((await import("drizzle-orm")).eq(transactions.id, txn.unmarked));
    expect(row.bizUse).toBeNull();
  });

  it("revoke takes effect on the next request", async () => {
    const r = await app.inject({ method: "DELETE", url: `/business/accountants/${grantId}`, headers: owner.auth });
    expect(r.statusCode).toBe(204);
    const h = { ...accountant.auth, [CLIENT_HEADER]: owner.id };
    expect((await get("/business/profile", h)).statusCode).toBe(404);
    expect((await get("/business/transactions?year=2026", h)).statusCode).toBe(404);
    expect((await get("/accountant/clients", accountant.auth)).json().items).toEqual([]);
    const grants = (await get("/business/accountants", owner.auth)).json();
    expect(grants.items[0]).toMatchObject({ id: grantId, status: "revoked" });
    // Revoking twice is a 404, and the old link can't be reused.
    expect((await app.inject({ method: "DELETE", url: `/business/accountants/${grantId}`, headers: owner.auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/accountant/join", headers: accountant.auth, payload: { token } })).statusCode).toBe(400);
  });

  it("re-inviting after revoke sends a fresh link that works", async () => {
    sent.length = 0;
    const r = await app.inject({ method: "POST", url: "/business/accountants", headers: owner.auth, payload: { email: "cpa@example.com" } });
    expect(r.statusCode).toBe(201);
    expect(sent).toHaveLength(1);
    const fresh = decodeURIComponent(sent[0].text.match(/token=([^\s]+)/)![1]);
    const ok = await app.inject({ method: "POST", url: "/accountant/join", headers: accountant.auth, payload: { token: fresh } });
    expect(ok.statusCode).toBe(200);
    expect((await get("/business/profile", { ...accountant.auth, [CLIENT_HEADER]: owner.id })).statusCode).toBe(200);
  });
});

describe("base currency only (no FX)", () => {
  it("leaves other-currency rows out of the totals and counts them", async () => {
    const before = (await get("/business/schedule-c?year=2026", owner.auth)).json();
    expect(before.otherCurrency).toEqual({ count: 0, currencies: [] });
    const [acct] = await db.insert(accounts).values({ userId: owner.id, institution: "hdfc", kind: "credit_card", last4: "9999", currency: "INR" }).returning();
    await db.insert(transactions).values({
      userId: owner.id,
      accountId: acct.id,
      postedOn: "2026-10-20",
      descriptionRaw: "AWS INDIA",
      merchant: "AWS India",
      category: "subscriptions",
      amount: "2500.00",
      direction: "debit",
      currency: "INR",
      sourceKind: "statement",
      fingerprint: "fp-inr",
      bizUse: "business",
    });
    const after = (await get("/business/schedule-c?year=2026", owner.auth)).json();
    expect(after.otherCurrency).toEqual({ count: 1, currencies: ["INR"] });
    expect(after.totalExpenses).toBe(before.totalExpenses);
    const summary = (await get("/business/summary?year=2026", owner.auth)).json();
    expect(summary.currency).toBe("USD");
    expect(summary.otherCurrency).toEqual({ count: 1, currencies: ["INR"] });
  });
});

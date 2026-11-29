// Accountant permissions against the REAL route table: every route module is
// registered (no Postgres needed: rejected requests never reach a handler, and
// the pg Pool only connects on first query).
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/never";
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret";
process.env.DATA_KEY ??= "0".repeat(64);
process.env.BILLING = "off";

const OWNER = "11111111-1111-4111-8111-111111111111";
const ACCOUNTANT = "22222222-2222-4222-8222-222222222222";
const STRANGER = "33333333-3333-4333-8333-333333333333";

let app: FastifyInstance;
let token: (sub: string) => string;
const routes: Array<{ method: string; url: string }> = [];
let ACCOUNTANT_ROUTES: ReadonlySet<string>;
const lookups: Array<[string, string]> = [];

beforeAll(async () => {
  const Fastify = (await import("fastify")).default;
  const { serializerCompiler, validatorCompiler } = await import("fastify-type-provider-zod");
  const { authPlugin } = await import("../../src/auth/plugin.js");
  const { signAccessToken } = await import("../../src/auth/jwt.js");
  const access = await import("../../src/lib/business/access.js");
  ACCOUNTANT_ROUTES = access.ACCOUNTANT_ROUTES;
  token = (sub) => signAccessToken({ sub });
  app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onRoute", (r) => {
    for (const m of [r.method].flat()) if (m !== "HEAD" && m !== "OPTIONS") routes.push({ method: m, url: r.url });
  });
  await app.register(authPlugin);
  // Only OWNER → ACCOUNTANT has a grant.
  app.addHook(
    "onRequest",
    access.accountantGuard(
      async (owner, acct) => (lookups.push([owner, acct]), owner === OWNER && acct === ACCOUNTANT ? { id: "g1" } : null),
      async () => undefined,
    ),
  );
  const mods = await Promise.all([
    import("../../src/routes/auth.js"),
    import("../../src/routes/me.js"),
    import("../../src/routes/documents.js"),
    import("../../src/routes/transactions.js"),
    import("../../src/routes/receipts.js"),
    import("../../src/routes/dashboard.js"),
    import("../../src/routes/planning.js"),
    import("../../src/routes/tools.js"),
    import("../../src/routes/billing.js"),
    import("../../src/routes/bank.js"),
    import("../../src/routes/business.js"),
    import("../../src/routes/calculators.js"),
    import("../../src/routes/whatsapp.js"),
    import("../../src/routes/dealsDb.js"),
  ]);
  for (const m of mods) for (const [k, fn] of Object.entries(m)) if (k.endsWith("Routes") && typeof fn === "function") await app.register(fn as never);
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  const { pool } = await import("../../src/db/index.js");
  await pool.end().catch(() => undefined);
});

const fill = (url: string) => url.replace(/:[A-Za-z]+/g, "0f8fad5b-d9cb-469f-a165-70867728950e");
const asAccountant = (method: string, url: string, client = OWNER) =>
  app.inject({ method: method as never, url: fill(url), headers: { authorization: `Bearer ${token(ACCOUNTANT)}`, "x-spendvault-client": client, "content-type": "application/json" }, payload: method === "GET" || method === "DELETE" ? undefined : "{}" });

describe("accountant guard on the real route table", () => {
  it("registered the business routes and every allow-listed route exists as a GET", () => {
    expect(routes.length).toBeGreaterThan(60);
    for (const r of ACCOUNTANT_ROUTES) expect(routes.some((x) => x.method === "GET" && x.url === r)).toBe(true);
  });

  it("every write (POST/PUT/PATCH/DELETE) with the client header is 403 accountant_read_only", async () => {
    const writes = routes.filter((r) => r.method !== "GET");
    expect(writes.length).toBeGreaterThan(40);
    for (const w of writes) {
      const res = await asAccountant(w.method, w.url);
      expect({ route: `${w.method} ${w.url}`, status: res.statusCode, error: res.json().error }).toEqual({ route: `${w.method} ${w.url}`, status: 403, error: "accountant_read_only" });
    }
    // Writes are refused before any grant lookup.
    expect(lookups).toHaveLength(0);
  });

  it("key owner writes are named explicitly", async () => {
    for (const [m, u] of [
      ["PUT", "/business/transactions/mark"],
      ["PATCH", "/transactions/:id"],
      ["POST", "/business/rules"],
      ["POST", "/business/accountants"],
      ["DELETE", "/business/accountants/:id"],
      ["PATCH", "/receipts/:id"],
      ["DELETE", "/me"],
    ]) {
      const res = await asAccountant(m, u);
      expect(res.statusCode).toBe(403);
    }
  });

  it("every GET outside the allow-list (statements, passwords, personal views) is 403", async () => {
    const reads = routes.filter((r) => r.method === "GET" && !ACCOUNTANT_ROUTES.has(r.url));
    for (const path of ["/documents", "/pdf-passwords", "/transactions", "/me", "/me/export", "/dashboard", "/receipts/:id/image"]) {
      expect(reads.some((r) => r.url === path)).toBe(true);
    }
    for (const r of reads) {
      const res = await asAccountant("GET", r.url);
      expect({ route: r.url, status: res.statusCode, error: res.json().error }).toEqual({ route: r.url, status: 403, error: "accountant_route_not_allowed" });
    }
  });

  it("an allow-listed read without a grant is 404 (another owner, a stranger, or yourself)", async () => {
    const res = await asAccountant("GET", "/business/schedule-c", STRANGER);
    expect(res.statusCode).toBe(404);
    const self = await asAccountant("GET", "/business/schedule-c", ACCOUNTANT);
    expect(self.statusCode).toBe(404);
    const bad = await asAccountant("GET", "/business/schedule-c", "not-a-uuid");
    expect(bad.statusCode).toBe(404);
    const anon = await app.inject({ method: "GET", url: "/business/schedule-c", headers: { "x-spendvault-client": OWNER } });
    expect(anon.statusCode).toBe(401);
  });

  it("the header can't be used to write even with a valid grant", async () => {
    const res = await asAccountant("PUT", "/business/transactions/mark", OWNER);
    expect(res.statusCode).toBe(403);
  });
});

describe("accountants never see personal or unmarked rows", () => {
  it("loadBizRows forces business/split in SQL and filters the result", async () => {
    vi.resetModules();
    const queries: string[] = [];
    const params: unknown[][] = [];
    vi.doMock("../../src/db/index.js", () => ({
      pool: { end: async () => undefined },
      db: {
        execute: async (q: { queryChunks?: unknown[] }) => {
          const { PgDialect } = await import("drizzle-orm/pg-core");
          const built = new PgDialect().sqlToQuery(q as never);
          queries.push(built.sql);
          params.push(built.params);
          const base = { posted_on: "2026-03-01", merchant: "M", description_raw: "M", amount: "10.00", direction: "debit", category: "shopping", currency: "USD", schedule_c_line: null, rule_line: null, receipt_id: null, note: null, tags: [], parts: null, source_kind: "statement", account_id: null, rule_use: null, rule_pct: null };
          // Even if the database returned personal/unmarked rows, they must not come out.
          return {
            rows: [
              { ...base, id: "a", biz_use: "business", biz_pct: null },
              { ...base, id: "b", biz_use: "personal", biz_pct: null },
              { ...base, id: "c", biz_use: null, biz_pct: null },
              { ...base, id: "d", biz_use: "split", biz_pct: 40 },
              { ...base, id: "e", biz_use: null, biz_pct: null, rule_use: "business" },
              { ...base, id: "f", biz_use: "personal", biz_pct: null, rule_use: "business" },
            ],
          };
        },
      },
    }));
    const { loadBizRows } = await import("../../src/lib/business/db.js");
    const acct = { role: "accountant" as const, userId: ACCOUNTANT, ownerId: OWNER, grantId: "g1" };
    for (const use of [undefined, "personal", "unmarked", "business"] as const) {
      const rows = await loadBizRows(acct, { from: "2026-01-01", to: "2026-12-31", use });
      expect(rows.map((r) => r.id)).toEqual(["a", "d", "e"]);
      expect(rows.every((r) => r.use === "business" || r.use === "split")).toBe(true);
    }
    for (let i = 0; i < queries.length; i++) {
      expect(queries[i]).toContain("IN ('business','split')");
      expect(params[i]).toContain(OWNER); // the owner's rows, scoped by user id
      expect(params[i]).not.toContain(ACCOUNTANT);
    }
    // The owner asking for personal rows gets them.
    const own = await loadBizRows({ role: "owner", userId: OWNER }, { from: "2026-01-01", to: "2026-12-31", use: "personal" });
    expect(own.map((r) => r.id)).toContain("b");
    vi.doUnmock("../../src/db/index.js");
  });

  it("visibleUses / canSee", async () => {
    const { canSee, visibleUses } = await import("../../src/lib/business/access.js");
    const acct = { role: "accountant" as const, userId: ACCOUNTANT, ownerId: OWNER, grantId: "g1" };
    expect(visibleUses(acct)).toEqual(["business", "split"]);
    expect(canSee(acct, "personal")).toBe(false);
    expect(canSee(acct, null)).toBe(false);
    expect(canSee(acct, "split")).toBe(true);
    expect(canSee({ role: "owner", userId: OWNER }, "personal")).toBe(true);
  });
});

describe("invites", () => {
  it("checkAccountantInvite and grantStatus", async () => {
    const { checkAccountantInvite, grantStatus, accountantInviteMail } = await import("../../src/lib/business/access.js");
    const now = new Date("2026-11-28T00:00:00Z");
    const g = { email: "cpa@example.com", ownerId: OWNER, expiresAt: new Date("2026-12-01T00:00:00Z"), acceptedAt: null, revokedAt: null };
    expect(checkAccountantInvite(g, { id: ACCOUNTANT, email: "CPA@example.com" }, now)).toEqual({ ok: true });
    expect(checkAccountantInvite(g, { id: ACCOUNTANT, email: "other@example.com" }, now)).toEqual({ ok: false, code: "wrong_account" });
    expect(checkAccountantInvite({ ...g, email: "o@x.com" }, { id: OWNER, email: "o@x.com" }, now)).toEqual({ ok: false, code: "cannot_accept_own_invite" });
    expect(checkAccountantInvite({ ...g, revokedAt: now }, { id: ACCOUNTANT, email: "cpa@example.com" }, now).ok).toBe(false);
    expect(checkAccountantInvite(g, { id: ACCOUNTANT, email: "cpa@example.com" }, new Date("2026-12-02T00:00:00Z")).ok).toBe(false);
    expect(grantStatus({ acceptedAt: null, revokedAt: null, expiresAt: g.expiresAt }, now)).toBe("pending");
    expect(grantStatus({ acceptedAt: now, revokedAt: now, expiresAt: g.expiresAt }, now)).toBe("revoked");
    const mail = accountantInviteMail("cpa@example.com", "Dana <b>", "Dana's Salon", "https://x.test/business/join?token=abc");
    expect(mail.html).not.toContain("<b>Dana <b>");
    expect(mail.text).toContain("read-only");
    expect(mail.text).not.toMatch(/\$\d/);
  });
});

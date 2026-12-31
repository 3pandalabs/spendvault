// 0028 savings offers end to end on PGlite (every migration, real routes via inject):
// flag off → 404, ops auth (503/401), upsert by slug + validation, ranking by APY only
// (never by commission/network), stale (> 30 days) and inactive offers hidden, kind filter.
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
import { users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { dbSavingsOffersStore } from "../../src/lib/savingsOffers/db.js";
import { minusDays, rankSavingsOffers } from "../../src/lib/savingsOffers/rank.js";
import { savingsOffersRoutesWith } from "../../src/routes/savingsOffers.js";

const TOKEN = "ops-token-ops-token";
const NOW = new Date("2026-12-05T15:00:00Z");
const TODAY = "2026-12-05";

async function buildApp(cfg: { enabled: boolean; adminToken: string }) {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  app.setErrorHandler((err: FastifyError, _req, reply) => {
    if (err.validation) return reply.code(400).send({ error: err.message || "invalid_request", code: "VALIDATION" });
    return reply.code(err.statusCode ?? 500).send({ error: String(err.message) });
  });
  const currencyOf = async (id: string) => (await db.select({ c: users.baseCurrency }).from(users).where(eq(users.id, id)).limit(1))[0]?.c ?? null;
  await app.register(savingsOffersRoutesWith(dbSavingsOffersStore, { ...cfg, now: () => NOW, currencyOf }));
  await app.ready();
  return app;
}

type App = Awaited<ReturnType<typeof buildApp>>;
let on: App;
let off: App;
let noToken: App;
let auth: Record<string, string>;
let authIndia: Record<string, string>;
const ops = { authorization: `Bearer ${TOKEN}` };

const offer = (slug: string, o: Record<string, unknown> = {}) => ({
  slug,
  kind: "hysa",
  provider: `Bank ${slug}`,
  product: "High-Yield Savings",
  apy: 4,
  apyAsOf: minusDays(TODAY, 2),
  insurer: "fdic",
  providerUrl: `https://example.com/${slug}`,
  ...o,
});
const put = (app: App, body: unknown, headers: Record<string, string> = ops) =>
  app.inject({ method: "PUT", url: "/ops/savings-offers", headers, payload: body as Record<string, unknown> });

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  on = await buildApp({ enabled: true, adminToken: TOKEN });
  off = await buildApp({ enabled: false, adminToken: TOKEN });
  noToken = await buildApp({ enabled: true, adminToken: "" });
  const [u] = await db.insert(users).values({ email: "so@example.com", passwordHash: "x", displayName: "T", inboundToken: `so${Date.now()}`, baseCurrency: "USD" }).returning();
  auth = { authorization: `Bearer ${signAccessToken({ sub: u.id })}` };
  const [inr] = await db.insert(users).values({ email: "so-in@example.com", passwordHash: "x", displayName: "T", inboundToken: `soin${Date.now()}`, baseCurrency: "INR" }).returning();
  authIndia = { authorization: `Bearer ${signAccessToken({ sub: inr.id })}` };
});

describe("savings offers", () => {
  it("works with zero offers", async () => {
    const r = await on.inject({ method: "GET", url: "/savings-offers", headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ today: TODAY, maxAgeDays: 30, items: [] });
  });

  it("flag off → 404 for the user route (even signed out), ops still works", async () => {
    expect((await off.inject({ method: "GET", url: "/savings-offers", headers: auth })).statusCode).toBe(404);
    expect((await off.inject({ method: "GET", url: "/savings-offers" })).statusCode).toBe(404);
    const r = await off.inject({ method: "GET", url: "/ops/savings-offers", headers: ops });
    expect(r.statusCode).toBe(200);
    expect(r.json().enabled).toBe(false);
  });

  it("India users (INR) get 404: US accounts only", async () => {
    expect((await on.inject({ method: "GET", url: "/savings-offers", headers: authIndia })).statusCode).toBe(404);
  });

  it("flag on still needs a signed-in user", async () => {
    expect((await on.inject({ method: "GET", url: "/savings-offers" })).statusCode).toBe(401);
  });

  it("ops auth: 503 without a configured token, 401 on a wrong or missing token", async () => {
    expect((await noToken.inject({ method: "GET", url: "/ops/savings-offers", headers: ops })).statusCode).toBe(503);
    expect((await put(noToken, offer("x1"))).statusCode).toBe(503);
    expect((await on.inject({ method: "GET", url: "/ops/savings-offers" })).statusCode).toBe(401);
    expect((await on.inject({ method: "GET", url: "/ops/savings-offers", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
    expect((await put(on, offer("x1"), { authorization: "Bearer nope" })).statusCode).toBe(401);
    // A user's bearer token is not the ops token.
    expect((await put(on, offer("x1"), auth)).statusCode).toBe(401);
  });

  it("upsert creates, then updates by slug; validation", async () => {
    const r1 = await put(on, offer("alpha", { apy: 4.1 }));
    expect(r1.statusCode).toBe(200);
    const a = r1.json();
    expect(a).toMatchObject({ slug: "alpha", kind: "hysa", apy: 4.1, minDeposit: 0, monthlyFee: 0, insured: true, insurer: "fdic", termMonths: null, affiliateUrl: null, network: "none", disclosure: true, active: true });
    const r2 = await put(on, offer("alpha", { apy: 4.25, minDeposit: 100, affiliateUrl: "https://aff.example.com/a", network: "impact" }));
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toMatchObject({ id: a.id, apy: 4.25, minDeposit: 100, affiliateUrl: "https://aff.example.com/a", network: "impact" });
    const list = (await on.inject({ method: "GET", url: "/ops/savings-offers", headers: ops })).json();
    expect(list.items.filter((o: { slug: string }) => o.slug === "alpha")).toHaveLength(1);

    expect((await put(on, offer("bad", { providerUrl: "http://example.com" }))).statusCode).toBe(400);
    expect((await put(on, offer("bad", { apy: 0 }))).statusCode).toBe(400);
    expect((await put(on, offer("bad", { extra: 1 }))).statusCode).toBe(400);
    expect((await put(on, offer("bad", { kind: "cd" }))).json()).toMatchObject({ error: "term_months" });
    expect((await put(on, offer("bad", { termMonths: 12 }))).statusCode).toBe(400);
    expect((await put(on, offer("cd-12", { kind: "cd", termMonths: 12, apy: 4.0, insurer: "ncua" }))).statusCode).toBe(200);
  });

  it("ranks by APY only, hides stale and inactive offers, filters by kind", async () => {
    // Highest commission signals on the lowest APY: must not move it up.
    await put(on, offer("paid-most", { apy: 3.5, affiliateUrl: "https://aff.example.com/p", network: "engine" }));
    await put(on, offer("top", { apy: 4.6 }));
    await put(on, offer("tie-low-min", { apy: 4.25, minDeposit: 0, provider: "Zed Bank" }));
    await put(on, offer("stale", { apy: 5.5, apyAsOf: minusDays(TODAY, 31) }));
    await put(on, offer("edge", { apy: 3.0, apyAsOf: minusDays(TODAY, 30) }));
    await put(on, offer("future", { apy: 6, apyAsOf: "2026-12-06" }));
    await put(on, offer("retired", { apy: 5.9, active: false }));

    const r = await on.inject({ method: "GET", url: "/savings-offers", headers: auth });
    expect(r.statusCode).toBe(200);
    const slugs = r.json().items.map((o: { slug: string }) => o.slug);
    // alpha (4.25, min 100) after tie-low-min (4.25, min 0).
    expect(slugs).toEqual(["top", "tie-low-min", "alpha", "cd-12", "paid-most", "edge"]);
    expect(slugs).not.toContain("stale");

    const hysa = (await on.inject({ method: "GET", url: "/savings-offers?kind=cd", headers: auth })).json();
    expect(hysa.items.map((o: { slug: string }) => o.slug)).toEqual(["cd-12"]);
    expect((await on.inject({ method: "GET", url: "/savings-offers?kind=stocks", headers: auth })).statusCode).toBe(400);

    // Ops list keeps everything, stale and inactive included.
    const all = (await on.inject({ method: "GET", url: "/ops/savings-offers", headers: ops })).json();
    expect(all.items.map((o: { slug: string }) => o.slug)).toEqual(expect.arrayContaining(["stale", "retired", "future"]));
  });

  it("commission fields never change the order (pure ranker)", () => {
    const base = { kind: "hysa" as const, apyAsOf: TODAY, minDeposit: 0, active: true };
    const a = { ...base, slug: "a", provider: "A", apy: 4, network: "none", affiliateUrl: null, disclosure: false };
    const b = { ...base, slug: "b", provider: "B", apy: 3, network: "impact", affiliateUrl: "https://x.example", disclosure: true };
    expect(rankSavingsOffers([b, a], { today: TODAY }).map((o) => o.slug)).toEqual(["a", "b"]);
    expect(rankSavingsOffers([{ ...a, network: "impact" }, { ...b, network: "none" }], { today: TODAY }).map((o) => o.slug)).toEqual(["a", "b"]);
  });
});

// 0016 weather rule on PGlite (all migrations, real routes through inject):
// PATCH /me weatherLocation (rounding, non-US → 400, null clears), rule create
// (location_required, condition/threshold checks), hits from weather_days for
// the user's point only, other user → 404, and the worker recording days with a
// mocked NWS client (no network).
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
import { savingRules, users, weatherDays } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { addDays } from "../../src/lib/insights/util.js";
import { todayFor } from "../../src/lib/userTime.js";
import { meRoutes } from "../../src/routes/me.js";
import { savingRuleRoutes } from "../../src/routes/savingRules.js";
import { toolRoutes } from "../../src/routes/tools.js";
import { NwsClient, type FetchLike } from "../../src/lib/weather/nws.js";
import { recordWeatherDays, setNwsClient } from "../../src/lib/weather/record.js";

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
  await app.register(toolRoutes);
  await app.register(savingRuleRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "T", inboundToken: `wx${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}
type Who = Awaited<ReturnType<typeof makeUser>>;
type Rules = { rules: Array<{ id: string; kind: string; condition: string | null; threshold: number | null; amount: number; startsOn: string; stats: { hits: number; earned: number } }>; owedByGoal: Array<{ goalId: string; owed: number }> };

let app: Awaited<ReturnType<typeof buildApp>>;
let alice: Who;
let bob: Who;
let goalId: string;
const today = todayFor({ timezone: "America/New_York" });
const inject = (who: Who, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: Record<string, unknown>) => app.inject({ method, url, headers: who.auth, payload });

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  alice = await makeUser("alice-wx@example.com");
  bob = await makeUser("bob-wx@example.com");
  const g = await inject(alice, "POST", "/goals", { name: "Rainy day", targetAmount: 500 });
  expect(g.statusCode).toBe(201);
  goalId = g.json().id;
});

describe("PATCH /me weatherLocation", () => {
  it("Me starts with null", async () => {
    expect((await inject(alice, "GET", "/me")).json().weatherLocation).toBeNull();
  });

  it("non-US → 400 unsupported_location; bad shapes → 400", async () => {
    for (const loc of [{ lat: 51.5072, lon: -0.1276, place: "London" }, { lat: 19.076, lon: 72.8777, place: "Mumbai" }]) {
      const r = await inject(alice, "PATCH", "/me", { weatherLocation: loc });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("unsupported_location");
    }
    expect((await inject(alice, "PATCH", "/me", { weatherLocation: { lat: 40.7, lon: -74, place: "" } })).statusCode).toBe(400);
    expect((await inject(alice, "PATCH", "/me", { weatherLocation: { lat: 40.7, lon: -74, place: "x".repeat(81) } })).statusCode).toBe(400);
    expect((await inject(alice, "PATCH", "/me", { weatherLocation: { lat: 400, lon: -74, place: "X" } })).statusCode).toBe(400);
  });

  it("stores rounded to 2 decimals; null clears", async () => {
    const r = await inject(alice, "PATCH", "/me", { weatherLocation: { lat: 40.712776, lon: -74.005974, place: "  New York  " } });
    expect(r.statusCode).toBe(200);
    expect(r.json().weatherLocation).toEqual({ lat: 40.71, lon: -74.01, place: "New York" });
    expect((await inject(alice, "PATCH", "/me", { weatherLocation: null })).json().weatherLocation).toBeNull();
    const [u] = await db.select().from(users).where(eq(users.id, alice.id));
    expect([u.weatherLat, u.weatherLon, u.weatherPlace]).toEqual([null, null, null]);
  });
});

describe("weather rules", () => {
  let ruleId: string;

  it("location_required without a saved place", async () => {
    const r = await inject(alice, "POST", "/saving-rules", { goalId, kind: "weather", condition: "rain", amount: 2 });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("location_required");
  });

  it("condition / threshold / amount checks", async () => {
    await inject(alice, "PATCH", "/me", { weatherLocation: { lat: 40.712776, lon: -74.005974, place: "New York" } });
    const bad = async (body: Record<string, unknown>, error: string) => {
      const r = await inject(alice, "POST", "/saving-rules", { goalId, kind: "weather", ...body });
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
      expect(r.json().error).toBe(error);
    };
    await bad({ condition: "hail", amount: 2 }, "invalid_condition");
    await bad({ amount: 2 }, "invalid_condition");
    await bad({ condition: "temp_above", amount: 2 }, "invalid_threshold");
    await bad({ condition: "temp_below", threshold: 200, amount: 2 }, "invalid_threshold");
    await bad({ condition: "rain", amount: 101 }, "invalid_amount");
    await bad({ condition: "rain" }, "invalid_amount");
  });

  it("creates; threshold only kept for temp conditions", async () => {
    const r = await inject(alice, "POST", "/saving-rules", { goalId, kind: "weather", condition: "rain", threshold: 50, amount: 2 });
    expect(r.statusCode).toBe(201);
    const rule = (r.json() as Rules).rules.find((x) => x.kind === "weather")!;
    expect(rule).toMatchObject({ condition: "rain", threshold: null, amount: 2, startsOn: today });
    ruleId = rule.id;
    const t = await inject(alice, "POST", "/saving-rules", { goalId, kind: "weather", condition: "temp_below", threshold: 32, amount: 1 });
    expect((t.json() as Rules).rules.find((x) => x.condition === "temp_below")!.threshold).toBe(32);
  });

  it("hits come from weather_days at the user's point, before today, on/after startsOn", async () => {
    // startsOn = today; move it back so recorded days count.
    const start = addDays(today, -5);
    await db.update(savingRules).set({ startsOn: start }).where(eq(savingRules.userId, alice.id));
    await db.insert(weatherDays).values([
      { lat2: "40.71", lon2: "-74.01", date: addDays(today, -6), conditions: "rain" }, // before startsOn
      { lat2: "40.71", lon2: "-74.01", date: addDays(today, -3), conditions: "rain", tminC: "5" },
      { lat2: "40.71", lon2: "-74.01", date: addDays(today, -2), precipMm: "0.1", tminC: "-3" },
      { lat2: "40.71", lon2: "-74.01", date: addDays(today, -1), precipMm: "4.00", snowMm: "0" },
      { lat2: "40.71", lon2: "-74.01", date: today, conditions: "rain" }, // today: not counted
      { lat2: "41.00", lon2: "-74.01", date: addDays(today, -1), conditions: "rain" }, // other point
    ]);
    const body = (await inject(alice, "GET", "/saving-rules")).json() as Rules;
    const rain = body.rules.find((x) => x.id === ruleId)!;
    expect(rain.stats).toMatchObject({ hits: 2, earned: 4 });
    const cold = body.rules.find((x) => x.condition === "temp_below")!;
    expect(cold.stats).toMatchObject({ hits: 1, earned: 1 });
    const hits = (await inject(alice, "GET", "/saving-rules/hits")).json().items as Array<{ hitId: string; kind: string; postedOn: string; transactionId: string | null }>;
    expect(hits.filter((h) => h.kind === "weather").map((h) => h.hitId).sort()).toEqual([`${ruleId}:${addDays(today, -3)}`, `${ruleId}:${addDays(today, -1)}`, `${cold.id}:${addDays(today, -2)}`].sort());
    expect(hits.every((h) => h.transactionId === null)).toBe(true);
  });

  it("PATCH keeps checks; other user → 404; clearing location → no hits", async () => {
    expect((await inject(alice, "PATCH", `/saving-rules/${ruleId}`, { condition: "fog" })).json().error).toBe("invalid_condition");
    expect((await inject(bob, "PATCH", `/saving-rules/${ruleId}`, { amount: 3 })).statusCode).toBe(404);
    expect((await inject(bob, "DELETE", `/saving-rules/${ruleId}`)).statusCode).toBe(404);
    await inject(alice, "PATCH", "/me", { weatherLocation: null });
    const body = (await inject(alice, "GET", "/saving-rules")).json() as Rules;
    expect(body.rules.find((x) => x.id === ruleId)!.stats.hits).toBe(0);
    await inject(alice, "PATCH", "/me", { weatherLocation: { lat: 40.71, lon: -74.01, place: "New York" } });
  });

  it("export carries condition/threshold", async () => {
    const ex = (await inject(alice, "GET", "/me/export")).json();
    expect(ex.savingRules.find((r: { kind: string; condition: string }) => r.kind === "weather" && r.condition === "temp_below").threshold).toBe(32);
  });
});

describe("worker: recordWeatherDays with a mocked NWS", () => {
  it("records missing days for active points only, no user id sent, once per day", async () => {
    // Bob: a weather rule in Seattle, created "3 days ago".
    await inject(bob, "PATCH", "/me", { weatherLocation: { lat: 47.6062, lon: -122.3321, place: "Seattle" } });
    const g = await inject(bob, "POST", "/goals", { name: "B", targetAmount: 100 });
    await inject(bob, "POST", "/saving-rules", { goalId: g.json().id, kind: "weather", condition: "rain", amount: 1 });
    const nowNy = new Date();
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push(url);
      expect(init.headers["User-Agent"]).toBe("PennyVault (3pandas@3pandalabs.com)");
      const u = new URL(url);
      const json = (b: unknown) => ({ ok: true, status: 200, json: async () => b });
      if (u.pathname.startsWith("/points/")) return json({ properties: { timeZone: "America/New_York", observationStations: `https://api.weather.gov/x${u.pathname.slice(8)}/stations` } });
      if (u.pathname.endsWith("/stations")) return json({ features: [{ properties: { stationIdentifier: "KAAA" } }] });
      const start = u.searchParams.get("start")!;
      const ts = new Date(Date.parse(start) + 3 * 3_600_000).toISOString();
      return json({ features: [{ properties: { timestamp: ts, textDescription: "Light Rain", temperature: { unitCode: "wmoUnit:degC", value: 7 }, precipitationLastHour: { unitCode: "wmoUnit:mm", value: 0.8 } } }] });
    };
    setNwsClient(new NwsClient(fetchImpl, async () => {}, Date.now, 0));
    // A local time after 01:00 (noon UTC is 07:00 in New York).
    const at = new Date(`${todayFor({ timezone: "America/New_York" }, nowNy)}T12:00:00Z`);
    const r1 = await recordWeatherDays(at);
    expect(r1.points).toBe(2);
    expect(r1.failed).toBe(0);
    expect(calls.every((c) => !c.includes(alice.id) && !c.includes(bob.id))).toBe(true);
    expect(calls.some((c) => c.includes("/points/47.61,-122.33"))).toBe(true);
    const seattle = await db.select().from(weatherDays).where(eq(weatherDays.lat2, "47.61"));
    // Bob's rule starts today → nothing before it (no backfill).
    expect(seattle.length).toBe(0);
    // Alice's earliest start is 5 days back: the 2 days (−5, −4) not yet in the table are recorded.
    expect(r1.recorded).toBe(2);
    const ny = await db.select().from(weatherDays).where(eq(weatherDays.lat2, "40.71"));
    expect(ny.map((d) => d.date).sort()).toEqual([-6, -5, -4, -3, -2, -1, 0].map((k) => addDays(today, k)));
    const fresh = ny.find((d) => d.date === addDays(today, -4))!;
    expect(fresh.conditions).toBe("rain");
    expect(Number(fresh.precipMm)).toBe(0.8);
    // Second run: nothing due, no observation calls.
    const before = calls.length;
    const r2 = await recordWeatherDays(at);
    expect(r2.recorded).toBe(0);
    expect(calls.slice(before).some((c) => c.includes("/observations"))).toBe(false);
  });
});

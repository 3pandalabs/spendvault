// POST /coach (0015) on PGlite with a mocked Anthropic client (never the real
// API): tools read only the caller's goals, usage is stored as token counts with
// feature = 'coach' (separate from Ask's 20/day), pre-check refusals don't
// count, 10/day → 429, no key → 503.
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

type Params = { system: string; messages: Array<{ role: string; content: unknown }> };
const calls: Params[] = [];
let llmOn = true;
vi.mock("../../src/lib/ask/client.js", () => ({
  askClient: () =>
    llmOn
      ? {
          messages: {
            create: vi.fn(async (p: Params) => {
              calls.push(JSON.parse(JSON.stringify(p)));
              const lastUser = p.messages[p.messages.length - 1];
              if (typeof lastUser.content === "string") {
                return { content: [{ type: "tool_use", id: `t${calls.length}`, name: "coach_goals", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 50, output_tokens: 10 } };
              }
              return { content: [{ type: "text", text: "Add a small weekly rule to stay on pace." }], stop_reason: "end_turn", usage: { input_tokens: 70, output_tokens: 12 } };
            }),
          },
        }
      : null,
}));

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
import { askUsage, savingsGoals, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { COACH_DAILY_LIMIT, COACH_REDIRECT } from "../../src/lib/ask/coach.js";
import { coachRoutes } from "../../src/routes/coach.js";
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
  await app.register(coachRoutes);
  await app.register(toolRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "T", inboundToken: `co${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

let app: Awaited<ReturnType<typeof buildApp>>;
let ana: Awaited<ReturnType<typeof makeUser>>;
let bob: Awaited<ReturnType<typeof makeUser>>;
const coach = (who: { auth: Record<string, string> }, question: string) => app.inject({ method: "POST", url: "/coach", headers: who.auth, payload: { question } });
const coachRows = async (userId: string) => db.select().from(askUsage).where(and(eq(askUsage.userId, userId), eq(askUsage.feature, "coach")));

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  ana = await makeUser("ana-co@example.com");
  bob = await makeUser("bob-co@example.com");
  await db.insert(savingsGoals).values({ userId: ana.id, name: "Ana trip", targetAmount: "1000", currency: "USD" });
  await db.insert(savingsGoals).values({ userId: bob.id, name: "Bob private goal", targetAmount: "5000", currency: "USD" });
});

describe("POST /coach", () => {
  it("answers with the caller's own data only and stores token counts (no text)", async () => {
    const res = await coach(ana, "Am I on pace for my goal?");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ answer: "Add a small weekly rule to stay on pace.", refused: false, usage: { used: 1, limit: COACH_DAILY_LIMIT } });
    const toolResult = JSON.stringify(calls[1].messages[calls[1].messages.length - 1].content);
    expect(toolResult).toContain("Ana trip");
    expect(toolResult).not.toContain("Bob private goal");
    const rows = await coachRows(ana.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ inputTokens: 120, outputTokens: 22, toolCalls: 1, ok: true, feature: "coach" });
    expect(JSON.stringify(rows[0])).not.toContain("pace");
    // Ask's own counter is untouched.
    expect((await app.inject({ method: "GET", url: "/ask/usage", headers: ana.auth })).json().used).toBe(0);
  });

  it("refuses off-topic questions with the fixed redirect, without the model or a usage row", async () => {
    const before = calls.length;
    const res = await coach(ana, "Should I invest my round-ups in crypto?");
    expect(res.json()).toEqual({ answer: COACH_REDIRECT, refused: true, usage: { used: 1, limit: COACH_DAILY_LIMIT } });
    expect(calls.length).toBe(before);
    expect(await coachRows(ana.id)).toHaveLength(1);
  });

  it("validates the question", async () => {
    expect((await coach(ana, "x")).statusCode).toBe(400);
    expect((await coach(ana, "y".repeat(501))).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/coach", headers: ana.auth, payload: { question: "hello there", history: [] } })).statusCode).toBe(400);
  });

  it("10 questions per 24 h, separate from Ask", async () => {
    await db.insert(askUsage).values(Array.from({ length: 25 }, () => ({ userId: bob.id, model: "m", feature: "ask" })));
    expect((await coach(bob, "How is my streak?")).statusCode).toBe(200); // Ask usage doesn't count
    await db.insert(askUsage).values(Array.from({ length: COACH_DAILY_LIMIT }, () => ({ userId: bob.id, model: "m", feature: "coach" })));
    const res = await coach(bob, "How is my streak?");
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe("coach_limit_reached");
  });

  it("503 without an API key", async () => {
    llmOn = false;
    try {
      const res = await coach(ana, "How is my streak?");
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe("llm_unavailable");
    } finally {
      llmOn = true;
    }
  });
});

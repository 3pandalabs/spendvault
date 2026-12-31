// POST /ask/report with injected deps: validation, strict body, 204, per-user
// rate limit, the email never carries question/answer text, alerts "off".
// No Postgres, no real mailer.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Mail } from "../../src/lib/mailer.js";
import { askReportMail } from "../../src/lib/askReport.js";

process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/never";
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret";
process.env.DATA_KEY ??= "0".repeat(64);

const USER = "11111111-1111-4111-8111-111111111111";
const USER2 = "22222222-2222-4222-8222-222222222222";
const TO = "inbox@example.test";

let on: FastifyInstance;
let off: FastifyInstance;
let sent: Mail[] = [];
let offSends = 0;
let auth: (sub: string) => { authorization: string };

async function build(to: string | null, onSend: (m: Mail[]) => void) {
  const Fastify = (await import("fastify")).default;
  const { serializerCompiler, validatorCompiler } = await import("fastify-type-provider-zod");
  const { authPlugin } = await import("../../src/auth/plugin.js");
  const { askReportRoutesWith } = await import("../../src/routes/askReport.js");
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  await app.register(
    askReportRoutesWith({
      to,
      configured: () => true,
      send: async (m) => {
        onSend(m);
        return { delivered: m.length, failed: 0, skipped: 0 };
      },
    }),
  );
  await app.ready();
  return app;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const post = (app: FastifyInstance, payload: unknown, sub = USER) => app.inject({ method: "POST", url: "/ask/report", headers: auth(sub), payload: payload as object });

beforeAll(async () => {
  const { signAccessToken } = await import("../../src/auth/jwt.js");
  auth = (sub) => ({ authorization: `Bearer ${signAccessToken({ sub })}` });
  on = await build(TO, (m) => sent.push(...m));
  off = await build(null, () => (offSends += 1));
});
afterAll(async () => {
  await on?.close();
  await off?.close();
});

describe("POST /ask/report", () => {
  it("401 without auth", async () => {
    expect((await on.inject({ method: "POST", url: "/ask/report", payload: { reason: "wrong" } })).statusCode).toBe(401);
  });

  it("validates reason, comment length and feature", async () => {
    expect((await post(on, {}, USER2)).statusCode).toBe(400);
    expect((await post(on, { reason: "spam" }, USER2)).statusCode).toBe(400);
    expect((await post(on, { reason: "wrong", comment: "x".repeat(501) }, USER2)).statusCode).toBe(400);
    expect((await post(on, { reason: "wrong", feature: "dashboard" }, USER2)).statusCode).toBe(400);
  });

  it("strict body: unknown fields (e.g. the question/answer) are rejected", async () => {
    expect((await post(on, { reason: "wrong", question: "how much on coffee?" }, USER2)).statusCode).toBe(400);
    expect((await post(on, { reason: "wrong", answer: "$42.10" }, USER2)).statusCode).toBe(400);
  });

  it("204 and one email with reason, feature, user id and comment only", async () => {
    sent = [];
    const res = await post(on, { reason: "offensive", comment: "  rude tone  ", feature: "coach" });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");
    await flush();
    expect(sent).toHaveLength(1);
    const m = sent[0]!;
    expect(m.to).toBe(TO);
    expect(m.subject).toBe("SpendVault Ask report");
    expect(m.text).toContain("Feature: Habit coach");
    expect(m.text).toContain("Reason: Offensive");
    expect(m.text).toContain(`User id: ${USER}`);
    expect(m.text).toContain("rude tone");
    expect(m.text).toMatch(/Reported: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(m.text).not.toMatch(/question|answer:/i);
  });

  it("feature defaults to ask; no comment → (none)", async () => {
    sent = [];
    expect((await post(on, { reason: "wrong" })).statusCode).toBe(204);
    await flush();
    expect(sent[0]!.text).toContain("Feature: Ask SpendVault");
    expect(sent[0]!.text).toContain("(none)");
  });

  it("rate limits at 10 per user per day", async () => {
    const u = "33333333-3333-4333-8333-333333333333";
    for (let i = 0; i < 10; i++) expect((await post(on, { reason: "other" }, u)).statusCode).toBe(204);
    const r = await post(on, { reason: "other" }, u);
    expect(r.statusCode).toBe(429);
    expect(r.json()).toEqual({ error: "rate_limited" });
  });

  it("alerts off: still 204, nothing sent", async () => {
    expect((await post(off, { reason: "unsafe", comment: "bad tip" })).statusCode).toBe(204);
    await flush();
    expect(offSends).toBe(0);
  });
});

describe("askReportMail", () => {
  it("escapes HTML in the comment", () => {
    const m = askReportMail(TO, { userId: USER, reason: "other", feature: "ask", comment: "<script>x</script>", at: new Date("2026-12-30T10:00:00Z") });
    expect(m.html).not.toContain("<script>");
    expect(m.html).toContain("&lt;script&gt;");
    expect(m.text).toContain("Reported: 2026-12-30 10:00 UTC");
  });
});

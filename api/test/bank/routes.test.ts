// Bank routes with injected deps: no Postgres, Temporal or Teller.
import { createHmac } from "node:crypto";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/never";
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret";
process.env.DATA_KEY ??= "0".repeat(64);
process.env.BILLING = "off";
process.env.TELLER_WEBHOOK_SECRET = "whsec_fake_secret";

import { decryptString, encrypt } from "../../src/lib/crypto.js";
import { bankLinkingAllowed, bankMode, checkNonce, connectionView, makeNonce, parseAllowlist, type BankMode } from "../../src/lib/bank/gate.js";
import { createTellerProvider } from "../../src/lib/bank/teller.js";
import type { Transport } from "../../src/lib/bank/types.js";
import { ACCOUNTS, CONNECT_SUCCESS, WEBHOOK_TXNS } from "../fixtures/teller.js";

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const INDIA = "33333333-3333-4333-8333-333333333333";
const ALICE_CONN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECRET = "test-secret-test-secret-test-secret";
const TOKEN = CONNECT_SUCCESS.accessToken;
const DATA_KEY = "1".repeat(64);

describe("gate: flag, allowlist, nonce", () => {
  it("BANK_LINKING defaults to off; only pilot/on switch it", () => {
    expect(bankMode(undefined)).toBe("off");
    expect(bankMode("")).toBe("off");
    expect(bankMode("true")).toBe("off");
    expect(bankMode(" Pilot ")).toBe("pilot");
    expect(bankMode("on")).toBe("on");
  });

  it("pilot allows only listed ids or emails", () => {
    const list = parseAllowlist(`${ALICE}, Bob@Example.com`);
    expect(bankLinkingAllowed("pilot", list, { id: ALICE, email: "a@x.com" })).toBe(true);
    expect(bankLinkingAllowed("pilot", list, { id: BOB, email: "bob@example.com" })).toBe(true);
    expect(bankLinkingAllowed("pilot", list, { id: "33333333-3333-4333-8333-333333333333", email: "c@x.com" })).toBe(false);
    expect(bankLinkingAllowed("off", list, { id: ALICE, email: null })).toBe(false);
    expect(bankLinkingAllowed("on", new Set(), { id: BOB, email: null })).toBe(true);
  });

  it("nonces are bound to the user and expire", () => {
    const now = 1_796_500_000_000;
    const n = makeNonce(SECRET, ALICE, now);
    expect(checkNonce(SECRET, ALICE, n, now + 60_000)).toBe(true);
    expect(checkNonce(SECRET, BOB, n, now + 60_000)).toBe(false);
    expect(checkNonce(SECRET, ALICE, n, now + 31 * 60_000)).toBe(false);
    expect(checkNonce("other-secret-other-secret", ALICE, n, now)).toBe(false);
    const tampered = `${n.slice(0, -1)}${n.endsWith("0") ? "1" : "0"}`;
    expect(checkNonce(SECRET, ALICE, tampered, now)).toBe(false);
  });
});

describe("token at rest", () => {
  it("encrypts round-trip; ciphertext and the public view never contain the token", () => {
    const enc = encrypt(TOKEN, DATA_KEY);
    expect(decryptString(enc, DATA_KEY)).toBe(TOKEN);
    expect(enc.toString("utf8")).not.toContain(TOKEN);
    expect(enc.toString("base64")).not.toContain(Buffer.from(TOKEN).toString("base64"));
    expect(() => decryptString(enc, "2".repeat(64))).toThrow();
    const view = connectionView({ id: ALICE_CONN, provider: "teller", institutionName: "Chase", status: "active", lastSyncedAt: null, error: null, createdAt: new Date(), accessTokenEnc: enc, cursor: "2026-11-28", providerItemId: "enr_fake001" });
    const json = JSON.stringify(view);
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain("enr_fake001");
    expect(Object.keys(view)).not.toContain("accessTokenEnc");
  });
});

// ---------------------------------------------------------------- routes

const fakeTransport: Transport = async (req) =>
  req.url.endsWith("/accounts") && req.method === "GET" ? { status: 200, body: JSON.stringify(ACCOUNTS) } : { status: 204, body: "" };

type State = { mode: BankMode; allow: Set<string>; created: number; removed: string[]; enqueued: string[]; reauth: number };
const state: State = { mode: "off", allow: new Set(), created: 0, removed: [], enqueued: [], reauth: 0 };
const conn = { id: ALICE_CONN, userId: ALICE, provider: "teller", providerItemId: "enr_fake001", institutionName: "Chase", status: "active", lastSyncedAt: null, error: null, createdAt: new Date(), accessTokenEnc: encrypt(TOKEN, DATA_KEY), cursor: null };
const logs: string[] = [];

let app: FastifyInstance;
let token: (sub: string) => string;

beforeAll(async () => {
  const Fastify = (await import("fastify")).default;
  const { serializerCompiler, validatorCompiler } = await import("fastify-type-provider-zod");
  const { authPlugin } = await import("../../src/auth/plugin.js");
  const { signAccessToken } = await import("../../src/auth/jwt.js");
  const { makeBankRoutes } = await import("../../src/routes/bank.js");
  token = (sub) => signAccessToken({ sub });
  const provider = createTellerProvider({ applicationId: "app_fake", environment: "sandbox", webhookSecrets: ["whsec_fake_secret"], transport: fakeTransport });
  app = Fastify({ logger: { level: "info", stream: new Writable({ write: (c, _e, cb) => (logs.push(String(c)), cb()) }) } });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  await app.register(
    makeBankRoutes({
      mode: () => state.mode,
      allowed: (u) => bankLinkingAllowed(state.mode, state.allow, u),
      gateUser: async (id) => ({ id, email: `${id}@x.com`, baseCurrency: id === INDIA ? "INR" : "USD" }),
      hasBankSync: async () => true,
      provider: () => provider,
      providerFor: (name) => (name === "teller" ? provider : null),
      connectConfig: () => ({ provider: "teller", applicationId: "", environment: "sandbox", products: ["transactions"], connectJs: "https://cdn.teller.io/connect/connect.js" }),
      accountHolder: async () => null,
      beginLink: async () => {
        throw new Error("not stripe");
      },
      webhookSecretSet: () => true,
      nonceSecret: SECRET,
      list: async (userId) => (userId === ALICE ? [connectionView(conn)] : []),
      get: async (userId, id) => (userId === conn.userId && id === conn.id ? (conn as never) : null),
      create: async (userId) => (state.created++, { ...conn, userId } as never),
      remove: async (_u, c) => (state.removed.push(c.id), { providerRevoked: true }),
      enqueue: async (id) => void state.enqueued.push(id),
      claimEvent: async (id) => id !== "wh_dupe",
      idsForItem: async (_p, item) => (item === "enr_fake001" ? [ALICE_CONN] : []),
      markReauth: async () => ++state.reauth,
      linkedAccounts: async () => [],
      refreshBalances: async () => [],
      nextManualRefreshAt: async () => null,
      enqueueBalance: async () => undefined,
    }),
  );
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  const { pool } = await import("../../src/db/index.js");
  await pool.end().catch(() => undefined);
});

const as = (user: string) => ({ authorization: `Bearer ${token(user)}` });
const webhook = (body: string, secret = "whsec_fake_secret") => {
  const t = Math.floor(Date.now() / 1000);
  return app.inject({ method: "POST", url: "/webhooks/teller", headers: { "content-type": "application/json", "teller-signature": `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}` }, payload: body });
};

describe("bank routes", () => {
  it("flag off → every route 404s, even with a valid signature", async () => {
    state.mode = "off";
    for (const [method, url] of [
      ["GET", "/bank/config"],
      ["GET", "/bank/connections"],
      ["DELETE", `/bank/connections/${ALICE_CONN}`],
    ] as const) {
      expect((await app.inject({ method, url, headers: as(ALICE) })).statusCode).toBe(404);
    }
    expect((await app.inject({ method: "POST", url: "/bank/enroll", headers: as(ALICE), payload: { provider: "teller", nonce: "x", enrollment: {} } })).statusCode).toBe(404);
    expect((await webhook(JSON.stringify(WEBHOOK_TXNS))).statusCode).toBe(404);
    // Anonymous and malformed requests too: the routes don't exist while dark (no 401/400 leak).
    expect((await app.inject({ method: "GET", url: "/bank/connections" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/bank/enroll", payload: { junk: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: "/bank/connections/not-a-uuid" })).statusCode).toBe(404);
  });

  it("anonymous → 401; pilot without the allowlist → 404", async () => {
    state.mode = "pilot";
    state.allow = new Set([ALICE]);
    expect((await app.inject({ method: "GET", url: "/bank/connections" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/bank/connections", headers: as(BOB) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/bank/connections", headers: as(ALICE) })).statusCode).toBe(200);
  });

  it("India users (INR) → 404 in every mode, even allowlisted (Financial Connections is US only)", async () => {
    state.mode = "pilot";
    state.allow = new Set([INDIA]);
    expect((await app.inject({ method: "GET", url: "/bank/connections", headers: as(INDIA) })).statusCode).toBe(404);
    state.mode = "on";
    expect((await app.inject({ method: "GET", url: "/bank/connections", headers: as(INDIA) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/bank/config", headers: as(INDIA) })).statusCode).toBe(404);
  });

  it("another user's connection → 404 (scoped by user id), own → revoked", async () => {
    state.mode = "on";
    expect((await app.inject({ method: "DELETE", url: `/bank/connections/${ALICE_CONN}`, headers: as(BOB) })).statusCode).toBe(404);
    expect(state.removed).toEqual([]);
    const bobList = await app.inject({ method: "GET", url: "/bank/connections", headers: as(BOB) });
    expect(bobList.json()).toEqual({ connections: [] });
    const own = await app.inject({ method: "DELETE", url: `/bank/connections/${ALICE_CONN}`, headers: as(ALICE) });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toEqual({ providerRevoked: true });
    expect(state.removed).toEqual([ALICE_CONN]);
  });

  it("enroll: needs this user's nonce; stores and queues a sync; never logs or returns the token", async () => {
    state.mode = "on";
    const cfg = await app.inject({ method: "GET", url: "/bank/config", headers: as(ALICE) });
    expect(cfg.statusCode).toBe(200);
    const { nonce, applicationId, environment, connectJs } = cfg.json();
    expect({ applicationId, environment, connectJs }).toEqual({ applicationId: "", environment: "sandbox", connectJs: "https://cdn.teller.io/connect/connect.js" });
    const bobTry = await app.inject({ method: "POST", url: "/bank/enroll", headers: as(BOB), payload: { provider: "teller", nonce, enrollment: CONNECT_SUCCESS } });
    expect(bobTry.statusCode).toBe(400);
    const res = await app.inject({ method: "POST", url: "/bank/enroll", headers: as(ALICE), payload: { provider: "teller", nonce, enrollment: CONNECT_SUCCESS } });
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain(TOKEN);
    expect(state.created).toBe(1);
    expect(state.enqueued).toContain(ALICE_CONN);
    expect(logs.join("")).not.toContain(TOKEN);
  });

  it("webhook: forged → 400, good → sync queued, duplicate → ignored", async () => {
    state.mode = "on";
    state.enqueued = [];
    const body = JSON.stringify(WEBHOOK_TXNS);
    expect((await webhook(body, "attacker")).statusCode).toBe(400);
    expect(state.enqueued).toEqual([]);
    const ok = await webhook(body);
    expect(ok.statusCode).toBe(200);
    expect(state.enqueued).toEqual([ALICE_CONN]);
    const dupe = await webhook(JSON.stringify({ ...WEBHOOK_TXNS, id: "wh_dupe" }));
    expect(dupe.json()).toMatchObject({ outcome: "duplicate" });
    const dis = await webhook(JSON.stringify({ id: "wh_9", type: "enrollment.disconnected", payload: { enrollment_id: "enr_fake001", reason: "disconnected.mfa_required" } }));
    expect(dis.json()).toMatchObject({ outcome: "reauth" });
    expect(state.reauth).toBe(1);
  });
});

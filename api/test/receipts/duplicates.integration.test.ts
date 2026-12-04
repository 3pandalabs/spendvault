// 0018 receipt content duplicates end to end on PGlite (every migration, the real
// receipt pipeline with a mocked Claude client, real routes via inject). Replays
// the 2026-12-04 production case: three photos of one paper receipt, each read
// with a different merchant name.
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
import { documents, receipts, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import type { LlmClient } from "../../src/lib/ingest/llm.js";
import { processReceipt } from "../../src/lib/receipts/process.js";
import { loadItemizedTxns, receiptCounts } from "../../src/lib/receipts/db.js";
import { receiptRoutes } from "../../src/routes/receipts.js";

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
  await app.register(receiptRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string) {
  n += 1;
  const [u] = await db
    .insert(users)
    .values({ email, passwordHash: "x", displayName: "T", inboundToken: `dup${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York", deleteOriginals: false })
    .returning();
  return { row: u, id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}
type User = Awaited<ReturnType<typeof makeUser>>;

function client(merchant: string, lines = [12.99, 6.98]): LlmClient {
  const input = {
    isReceipt: true,
    merchant,
    date: "2026-12-03",
    currency: "USD",
    subtotal: 19.97,
    tax: 1.33,
    total: 21.3,
    items: lines.map((lineTotal, i) => ({ name: `Item ${i + 1}`, quantity: 1, unitPrice: lineTotal, lineTotal, category: "dining" })),
  };
  const create = vi.fn(async () => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "record_receipt", input }] }));
  return { messages: { create } } as unknown as LlmClient;
}

let docN = 0;
/** Upload (a distinct photo) + extraction, like the worker does. Returns the receipt id. */
async function snap(u: User, merchant: string, lines?: number[]): Promise<string> {
  docN += 1;
  const [doc] = await db
    .insert(documents)
    .values({ userId: u.id, source: "upload", kind: "receipt", mimeType: "image/jpeg", sha256: `sha-${docN}-${Date.now()}`, sizeBytes: 100, status: "processing" })
    .returning();
  await processReceipt(doc, Buffer.from(`photo ${docN}`), u.row, client(merchant, lines), "test-model", { type: "image" });
  const [r] = await db.select({ id: receipts.id }).from(receipts).where(eq(receipts.documentId, doc.id));
  return r.id;
}

let app: Awaited<ReturnType<typeof buildApp>>;
let alice: User;
let bob: User;
let txnId: string;
let a: string;
let b: string;
let c: string;

const get = (who: User, url: string) => app.inject({ method: "GET", url, headers: who.auth });
const post = (who: User, url: string, payload?: Record<string, unknown>) => app.inject({ method: "POST", url, headers: who.auth, ...(payload ? { payload } : {}) });

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  alice = await makeUser("alice-dup@example.com");
  bob = await makeUser("bob-dup@example.com");
  const [t] = await db
    .insert(transactions)
    .values({
      userId: alice.id,
      postedOn: "2026-12-03",
      descriptionRaw: "CAFE CURRY SECAUCUS",
      merchant: "Cafe Curry",
      category: "dining",
      amount: "21.30",
      direction: "debit",
      currency: "USD",
      sourceKind: "statement",
      fingerprint: "dup-1",
    })
    .returning();
  txnId = t.id;
  a = await snap(alice, "Cafe Curry");
  b = await snap(alice, "Cafe Kurry Secaucus Supermarket");
  c = await snap(alice, "Gateway of India (Secaucus Supermarket)");
});

describe("receipt content duplicates (0018)", () => {
  it("keeps the first photo as the original, matched to the charge; the others are flagged, unmatched", async () => {
    const res = await get(alice, "/receipts");
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<{ id: string; merchant: string; transactionId: string | null; duplicateOf: { id: string; merchant: string; purchasedOn: string; total: number } | null }>;
    const byId = new Map(items.map((r) => [r.id, r]));
    expect(byId.get(a)).toMatchObject({ merchant: "Cafe Curry", transactionId: txnId, duplicateOf: null });
    for (const id of [b, c]) {
      expect(byId.get(id)?.transactionId).toBeNull();
      expect(byId.get(id)?.duplicateOf).toEqual({ id: a, merchant: "Cafe Curry", purchasedOn: "2026-12-03", total: 21.3 });
    }
    // The older receipt is never overwritten.
    const detail = (await get(alice, `/receipts/${a}`)).json();
    expect(detail.merchant).toBe("Cafe Curry");
  });

  it("leaves duplicates out of counts and item splits", async () => {
    expect(await receiptCounts(alice.id)).toMatchObject({ total: 1, matched: 1, unmatched: 0, duplicates: 2 });
    const itemized = await loadItemizedTxns(alice.id, "2026-12-01", "2026-12-31");
    expect([...itemized.keys()]).toEqual([txnId]);
    expect(itemized.get(txnId)?.items).toHaveLength(2);
  });

  it("refuses a manual link while flagged", async () => {
    const res = await post(alice, `/receipts/${b}/link`, { transactionId: txnId });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("duplicate_unresolved");
  });

  it("never flags against another user's receipt, and other users get 404", async () => {
    const mine = await snap(bob, "Cafe Curry");
    expect((await get(bob, `/receipts/${mine}`)).json().duplicateOf).toBeNull();
    expect((await post(bob, `/receipts/${b}/keep`)).statusCode).toBe(404);
  });

  it("keep both clears the flag for good, even after the receipt is read again", async () => {
    const res = await post(alice, `/receipts/${c}/keep`);
    expect(res.statusCode).toBe(200);
    expect(res.json().duplicateOf).toBeNull();
    const again = await app.inject({ method: "PATCH", url: `/receipts/${c}`, headers: alice.auth, payload: { total: 21.3 } });
    expect(again.json().duplicateOf).toBeNull();
    // Kept receipts count like any other again.
    expect((await receiptCounts(alice.id)).duplicates).toBe(1);
  });

  it("deleting the original re-checks its duplicates: the next oldest takes over and gets matched", async () => {
    const del = await app.inject({ method: "DELETE", url: `/receipts/${a}`, headers: alice.auth });
    expect(del.statusCode).toBe(204);
    // b (flagged against a) is re-checked: nothing older is left, so it becomes an original and takes the charge.
    const rb = (await get(alice, `/receipts/${b}`)).json();
    expect(rb).toMatchObject({ duplicateOf: null, transactionId: txnId });
    // c was kept earlier (the charge was a's then) and stays unflagged.
    expect((await get(alice, `/receipts/${c}`)).json()).toMatchObject({ duplicateOf: null, transactionId: null });
  });

  it("flags a newer photo that was read before the original (any processing order)", async () => {
    // Two receipts for a new purchase: the newer one is read first.
    const u = await makeUser("carol-dup@example.com");
    const mk = async () => {
      docN += 1;
      const [doc] = await db
        .insert(documents)
        .values({ userId: u.id, source: "upload", kind: "receipt", mimeType: "image/jpeg", sha256: `sha-o-${docN}`, sizeBytes: 100, status: "processing" })
        .returning();
      return doc;
    };
    const first = await mk();
    const second = await mk();
    // Create both receipt rows in upload order, then read the second one first.
    const { ensureReceipt } = await import("../../src/lib/receipts/db.js");
    const r1 = await ensureReceipt(db, first, "USD");
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await ensureReceipt(db, second, "USD");
    await processReceipt(second, Buffer.from("2"), u.row, client("Cafe Kurry"), "m", { type: "image" });
    expect((await db.select().from(receipts).where(eq(receipts.id, r2.id)))[0].duplicateOf).toBeNull();
    await processReceipt(first, Buffer.from("1"), u.row, client("Cafe Curry"), "m", { type: "image" });
    expect((await db.select().from(receipts).where(eq(receipts.id, r1.id)))[0].duplicateOf).toBeNull();
    expect((await db.select().from(receipts).where(eq(receipts.id, r2.id)))[0].duplicateOf).toBe(r1.id);
  });
});

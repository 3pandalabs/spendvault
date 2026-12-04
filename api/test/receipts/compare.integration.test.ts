// GET /receipts/:id/compare end to end on PGlite (every migration incl. 0019, the
// real receipt pipeline with a mocked Claude client, real routes via inject).
// BILLING is on here, so the Plus gate (same as /receipts/prices) is exercised.
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.BILLING = "on";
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
import { documents, receiptItems, receipts, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import type { LlmClient } from "../../src/lib/ingest/llm.js";
import { processReceipt } from "../../src/lib/receipts/process.js";
import { addDays } from "../../src/lib/insights/util.js";
import { todayFor } from "../../src/lib/userTime.js";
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
async function makeUser(email: string, plus: boolean) {
  n += 1;
  const [u] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "x",
      displayName: "T",
      inboundToken: `cmp${n}${Date.now()}`,
      baseCurrency: "USD",
      timezone: "America/New_York",
      deleteOriginals: false,
      ...(plus ? { plan: "plus", planStatus: "active" } : {}),
    })
    .returning();
  return { row: u, id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}
type User = Awaited<ReturnType<typeof makeUser>>;

type Line = { name: string; quantity?: number; lineTotal: number; canonicalName?: string; sizeValue?: number; sizeUnit?: string };
function client(merchant: string, date: string, total: number, lines: Line[]): LlmClient {
  const input = {
    isReceipt: true,
    merchant,
    date,
    currency: "USD",
    total,
    items: lines.map((l) => ({ quantity: 1, category: "groceries", ...l })),
  };
  const create = vi.fn(async () => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "record_receipt", input }] }));
  return { messages: { create } } as unknown as LlmClient;
}

let docN = 0;
async function snap(u: User, merchant: string, date: string, total: number, lines: Line[]): Promise<string> {
  docN += 1;
  const [doc] = await db
    .insert(documents)
    .values({ userId: u.id, source: "upload", kind: "receipt", mimeType: "image/jpeg", sha256: `cmp-${docN}-${Date.now()}`, sizeBytes: 100, status: "processing" })
    .returning();
  await processReceipt(doc, Buffer.from(`photo ${docN}`), u.row, client(merchant, date, total, lines), "test-model", { type: "image" });
  const [r] = await db.select({ id: receipts.id }).from(receipts).where(eq(receipts.documentId, doc.id));
  return r.id;
}

let app: Awaited<ReturnType<typeof buildApp>>;
let plus: User;
let free: User;
let here: string;
const today = todayFor({ timezone: "America/New_York" });
const day = (n: number) => addDays(today, -n);
const get = (who: User, url: string) => app.inject({ method: "GET", url, headers: who.auth });

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  plus = await makeUser("plus-cmp@example.com", true);
  free = await makeUser("free-cmp@example.com", false);
  // Old-style rows (no AI key) at Aldi 10 days ago.
  await snap(plus, "Aldi", day(10), 5.37, [
    { name: "ORG BNNA 3LB", lineTotal: 3.87 },
    { name: "Bread", lineTotal: 1.5 },
  ]);
  // A duplicate photo of a cheaper receipt must never count: same date + total as an older receipt.
  await snap(plus, "Costco", day(5), 9.99, [{ name: "Bread", lineTotal: 9.99 }]);
  await snap(plus, "Costco Wholesale", day(5), 9.99, [{ name: "Bread", lineTotal: 0.99 }]);
  // Outside the 90-day window.
  await snap(plus, "Target", day(120), 1, [{ name: "Bread", lineTotal: 1 }]);
  here = await snap(plus, "Walmart", day(1), 6.98, [
    { name: "BANANAS ORGANIC", lineTotal: 3.98, canonicalName: "bananas, organic", sizeValue: 2, sizeUnit: "lb" },
    { name: "BREAD", lineTotal: 3 },
  ]);
});

describe("GET /receipts/:id/compare", () => {
  it("stores the AI item key (0019)", async () => {
    const rows = await db.select().from(receiptItems).where(eq(receiptItems.receiptId, here));
    const ban = rows.find((r) => r.name === "BANANAS ORGANIC")!;
    expect(ban).toMatchObject({ canonicalName: "bananas, organic", sizeValue: "2.000", sizeUnit: "lb" });
    expect(rows.find((r) => r.name === "BREAD")).toMatchObject({ canonicalName: null, sizeValue: null, sizeUnit: null });
  });

  it("is Plus-only like the price tracker (402 plus_required)", async () => {
    const mine = await snap(free, "Walmart", day(1), 3, [{ name: "Bread", lineTotal: 3 }]);
    const res = await get(free, `/receipts/${mine}/compare`);
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ error: "plus_required", feature: "price_tracker" });
    expect((await get(free, "/receipts/prices")).statusCode).toBe(402);
  });

  it("compares with the user's own receipts: unit price, basket, window, duplicates left out", async () => {
    const res = await get(plus, `/receipts/${here}/compare`);
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b).toMatchObject({ receiptId: here, currency: "USD", store: "Walmart", status: "ok", itemsTotal: 2, comparedItems: 2, windowDays: 90 });
    // Bananas: $1.29/lb at Aldi → $2.58 for 2 lb. Bread: Aldi $1.50 (the $0.99 duplicate and the 120-day-old $1 don't count;
    // Costco's original $9.99 is dearer).
    const byName = Object.fromEntries(b.items.map((i: { name: string }) => [i.name, i]));
    expect(byName["BANANAS ORGANIC"].cheaper).toMatchObject({ store: "Aldi", price: 2.58, date: day(10) });
    expect(byName.BREAD.cheaper).toMatchObject({ store: "Aldi", price: 1.5 });
    expect(b.basket).toMatchObject({ store: "Aldi", itemsCompared: 2, itemsTotal: 2, paidHere: 6.98, priceThere: 4.08, saving: 2.9 });
    expect(b.split).toBeNull(); // same as the basket line
    expect(b.note).toMatch(/Estimates/);
  });

  it("another user's receipt is a 404", async () => {
    const other = await makeUser("other-cmp@example.com", true);
    expect((await get(other, `/receipts/${here}/compare`)).statusCode).toBe(404);
  });

  it("a flagged duplicate gets status duplicate", async () => {
    const [dup] = await db.select({ id: receipts.id, d: receipts.duplicateOf }).from(receipts).where(eq(receipts.merchant, "Costco Wholesale"));
    expect(dup.d).not.toBeNull();
    expect((await get(plus, `/receipts/${dup.id}/compare`)).json()).toMatchObject({ status: "duplicate", items: [] });
  });
});

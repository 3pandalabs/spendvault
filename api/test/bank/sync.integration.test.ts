// Bank sync end to end on an in-process Postgres (PGlite runs every migration,
// 0008 included) with a fake Teller transport: rows land as source_kind 'bank',
// the matching statement row is superseded (and its locked category carried
// over), manual rows are untouched, re-sync is idempotent, the token is only
// ever stored encrypted, and disconnect deletes it.
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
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
import { migrate } from "drizzle-orm/pglite/migrator";
import { db } from "../../src/db/index.js";
import { accounts, bankConnections, transactions, users } from "../../src/db/schema.js";
import { decryptString } from "../../src/lib/crypto.js";
import { createConnection, deleteConnection, listConnections, syncConnection } from "../../src/lib/bank/db.js";
import { createTellerProvider } from "../../src/lib/bank/teller.js";
import type { HttpRequest, Transport } from "../../src/lib/bank/types.js";
import { ACCOUNTS, CARD_TXNS, CONNECT_SUCCESS } from "../fixtures/teller.js";

const TOKEN = CONNECT_SUCCESS.accessToken;
const calls: HttpRequest[] = [];
const transport: Transport = async (req) => {
  calls.push(req);
  const path = new URL(req.url).pathname;
  if (req.method === "DELETE") return { status: 204, body: "" };
  if (path === "/accounts") return { status: 200, body: JSON.stringify(ACCOUNTS) };
  if (path === "/accounts/acc_fake001/transactions") return { status: 200, body: JSON.stringify(CARD_TXNS) };
  return { status: 200, body: "[]" };
};
const provider = createTellerProvider({ applicationId: "app_fake", environment: "sandbox", webhookSecrets: ["s"], transport });

let userId: string;
let otherId: string;
let stmtId: string;
let manualId: string;
let connId: string;
const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  // Recent dates so the sync window (today − 365 days) covers them.
  CARD_TXNS[0].date = daysAgo(3);
  CARD_TXNS[1].date = daysAgo(2);
  CARD_TXNS[2].date = daysAgo(1);
  const [u] = await db.insert(users).values({ email: "bank@example.com", passwordHash: "x", displayName: "B", inboundToken: "tokbank1", baseCurrency: "USD" } as never).returning({ id: users.id });
  const [o] = await db.insert(users).values({ email: "other@example.com", passwordHash: "x", displayName: "O", inboundToken: "tokbank2", baseCurrency: "USD" } as never).returning({ id: users.id });
  userId = u.id;
  otherId = o.id;
  // The same card, already known from a statement, with the Starbucks line the user re-categorized.
  const [acct] = await db.insert(accounts).values({ userId, institution: "chase", kind: "credit_card", last4: "4242", currency: "USD" }).returning({ id: accounts.id });
  const [s] = await db
    .insert(transactions)
    .values({ userId, accountId: acct.id, postedOn: daysAgo(2), descriptionRaw: "STARBUCKS #01234 SEATTLE WA", merchant: "Starbucks", category: "travel", categoryLocked: true, tags: ["trip"], amount: "86.46", direction: "debit", currency: "USD", sourceKind: "statement", fingerprint: "stmt-fp-1" })
    .returning({ id: transactions.id });
  stmtId = s.id;
  const [m] = await db
    .insert(transactions)
    .values({ userId, accountId: acct.id, postedOn: daysAgo(2), descriptionRaw: "Amazon", merchant: "Amazon", category: "shopping", amount: "42.47", direction: "debit", currency: "USD", sourceKind: "manual", fingerprint: "manual:x" })
    .returning({ id: transactions.id });
  manualId = m.id;
}, 120_000);

describe("bank sync (PGlite)", () => {
  it("enroll stores the token encrypted and reuses the statement account", async () => {
    const e = await provider.exchangeEnrollment(CONNECT_SUCCESS, { nonce: null });
    const row = await createConnection(userId, provider, e, await provider.listAccounts(TOKEN));
    connId = row.id;
    const enc = Buffer.from(row.accessTokenEnc!);
    expect(enc.length).toBe(28 + TOKEN.length); // IV + tag + ciphertext
    expect(enc.toString("utf8")).not.toContain(TOKEN);
    expect(decryptString(enc, "0".repeat(64))).toBe(TOKEN);
    const accts = await db.select().from(accounts).where(eq(accounts.userId, userId));
    const card = accts.filter((a) => a.kind === "credit_card" && a.last4 === "4242");
    expect(card).toHaveLength(1);
    expect(card[0].bankConnectionId).toBe(connId);
    expect(card[0].providerAccountId).toBe("acc_fake001");
    const list = await listConnections(userId);
    expect(JSON.stringify(list)).not.toContain(TOKEN);
    expect(await listConnections(otherId)).toEqual([]);
  });

  it("sync inserts bank rows (pending flagged), supersedes the statement line, never the manual row", async () => {
    const out = await syncConnection(connId, provider);
    expect(out).toMatchObject({ status: "ok", added: 4, superseded: 1 });
    const rows = await db.select().from(transactions).where(eq(transactions.userId, userId));
    const bank = rows.filter((r) => r.sourceKind === "bank");
    expect(bank.map((r) => r.providerTxnId).sort()).toEqual(["teller:txn_fake101", "teller:txn_fake102", "teller:txn_fake103", "teller:txn_fake104"]);
    // 0012: the pending Uber ride is stored, flagged, and supersedes nothing.
    expect(bank.filter((r) => r.pending).map((r) => r.providerTxnId)).toEqual(["teller:txn_fake104"]);
    const coffee = bank.find((r) => r.providerTxnId === "teller:txn_fake101")!;
    expect(rows.find((r) => r.id === stmtId)!.supersededBy).toBe(coffee.id);
    // The user's locked category and tag moved to the bank row.
    expect(coffee).toMatchObject({ category: "travel", categoryLocked: true, tags: ["trip"] });
    expect(rows.find((r) => r.id === manualId)!.supersededBy).toBeNull();
    const [c] = await db.select().from(bankConnections).where(eq(bankConnections.id, connId));
    expect(c).toMatchObject({ status: "active", cursor: today, error: null });
  });

  it("re-sync is idempotent", async () => {
    const out = await syncConnection(connId, provider);
    expect(out).toMatchObject({ status: "ok", added: 0, removed: 0 });
    const bank = await db.select().from(transactions).where(and(eq(transactions.userId, userId), eq(transactions.sourceKind, "bank")));
    expect(bank).toHaveLength(4);
  });

  it("disconnect revokes at Teller and deletes the token; transactions stay", async () => {
    const [c] = await db.select().from(bankConnections).where(eq(bankConnections.id, connId));
    calls.length = 0;
    expect(await deleteConnection(userId, c, provider)).toEqual({ providerRevoked: true });
    expect(calls.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual(["DELETE /accounts"]);
    expect(await db.select().from(bankConnections).where(eq(bankConnections.id, connId))).toEqual([]);
    const bank = await db.select().from(transactions).where(and(eq(transactions.userId, userId), eq(transactions.sourceKind, "bank")));
    expect(bank).toHaveLength(4);
  });
});

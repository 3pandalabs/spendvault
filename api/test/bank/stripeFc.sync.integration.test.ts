// Stripe FC sync end to end on PGlite (every migration) with a fake Stripe API:
// the customer id is saved for the user, accounts map onto statement accounts,
// subscribe → list → rows as source_kind 'bank' superseding the statement line,
// webhooks naming an ACCOUNT find the connection, voided rows go away, and
// disconnect unsubscribes before deleting.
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
import { beginStripeLink, connectionIdsForItem, createConnection, markReauth, revokeAllForUser, stripeCustomerOf, syncConnection } from "../../src/lib/bank/db.js";
import { createStripeFcProvider } from "../../src/lib/bank/stripeFc.js";
import { CARD, CARD_TXNS, CUSTOMER, INVEST, SESSION_ID, fakeStripe } from "../fixtures/stripeFc.js";

const f = fakeStripe();
const provider = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: "whsec_x", transport: f.transport });
const lookup = (name: string) => (name === "stripe" ? provider : null);

let userId: string;
let otherId: string;
let stmtId: string;
let connId: string;
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  const [u] = await db.insert(users).values({ email: "admin@example.com", passwordHash: "x", displayName: "A", inboundToken: "tokfc1", baseCurrency: "USD" } as never).returning({ id: users.id });
  const [o] = await db.insert(users).values({ email: "other@example.com", passwordHash: "x", displayName: "O", inboundToken: "tokfc2", baseCurrency: "USD" } as never).returning({ id: users.id });
  userId = u.id;
  otherId = o.id;
  const [acct] = await db.insert(accounts).values({ userId, institution: "chase", kind: "credit_card", last4: "4242", currency: "USD" }).returning({ id: accounts.id });
  const [s] = await db
    .insert(transactions)
    .values({ userId, accountId: acct.id, postedOn: CARD_TXNS[0] ? new Date(CARD_TXNS[0].transacted_at * 1000).toISOString().slice(0, 10) : daysAgo(2), descriptionRaw: "STARBUCKS #01234 SEATTLE WA", merchant: "Starbucks", category: "travel", categoryLocked: true, amount: "86.46", direction: "debit", currency: "USD", sourceKind: "statement", fingerprint: "stmt-fc-1" })
    .returning({ id: transactions.id });
  stmtId = s.id;
}, 120_000);

describe("Stripe FC sync (PGlite)", () => {
  it("link session saves the new customer id on the user; a second one reuses it", async () => {
    expect(await stripeCustomerOf(userId)).toBeNull();
    await beginStripeLink(userId, provider);
    expect(await stripeCustomerOf(userId)).toBe(CUSTOMER);
    await beginStripeLink(userId, provider);
    expect(f.state.customersCreated).toBe(1);
    expect(await stripeCustomerOf(otherId)).toBeNull();
  });

  it("enroll + first sync subscribes; the refresh webhook (by account id) finds the connection; next sync adds rows", async () => {
    const e = await provider.exchangeEnrollment({ sessionId: SESSION_ID }, { nonce: null, accountHolder: await stripeCustomerOf(userId) });
    const row = await createConnection(userId, provider, e, await provider.listAccounts(e.accessToken));
    connId = row.id;
    expect(row.provider).toBe("stripe");
    const card = (await db.select().from(accounts).where(and(eq(accounts.userId, userId), eq(accounts.kind, "credit_card"))))[0];
    expect(card).toMatchObject({ bankConnectionId: connId, providerAccountId: CARD.id });

    const first = await syncConnection(connId, lookup);
    expect(first).toMatchObject({ status: "ok", added: 0 });
    // Investment accounts are balance-only: never subscribed to transactions (billed).
    expect(f.calls.filter((c) => c.url.endsWith("/subscribe"))).toHaveLength(2);
    expect(f.calls.some((c) => c.url.includes(`${INVEST.id}/subscribe`))).toBe(false);

    expect(await connectionIdsForItem("stripe", CARD.id)).toEqual([connId]);
    expect(await connectionIdsForItem("stripe", "fca_Unknown01")).toEqual([]);
    expect(await connectionIdsForItem("teller", CARD.id)).toEqual([]);

    const second = await syncConnection(connId, lookup);
    expect(second).toMatchObject({ status: "ok", added: 4, superseded: 1 });
    const rows = await db.select().from(transactions).where(eq(transactions.userId, userId));
    const bank = rows.filter((r) => r.sourceKind === "bank");
    expect(bank.map((r) => r.providerTxnId).sort()).toEqual(["stripe:fctxn_Fake101", "stripe:fctxn_Fake102", "stripe:fctxn_Fake103", "stripe:fctxn_Fake104"]);
    expect(bank.find((r) => r.providerTxnId === "stripe:fctxn_Fake104")!.pending).toBe(true);
    const coffee = bank.find((r) => r.providerTxnId === "stripe:fctxn_Fake101")!;
    expect(rows.find((r) => r.id === stmtId)!.supersededBy).toBe(coffee.id);
    expect(coffee).toMatchObject({ category: "travel", categoryLocked: true, fingerprint: "bank:stripe:fctxn_Fake101" });
    expect(await db.select().from(transactions).where(eq(transactions.userId, otherId))).toEqual([]);
  });

  it("a voided charge in a later refresh is removed", async () => {
    (f.state.accounts.get(CARD.id)!.transaction_refresh as { id: string }).id = "fctxnref_Fake002";
    f.state.txns.push({ ...CARD_TXNS[1], status: "void", transaction_refresh: "fctxnref_Fake002" });
    const out = await syncConnection(connId, lookup);
    expect(out).toMatchObject({ status: "ok", added: 0, removed: 1 });
    const bank = await db.select().from(transactions).where(and(eq(transactions.userId, userId), eq(transactions.sourceKind, "bank")));
    expect(bank.map((r) => r.providerTxnId).sort()).toEqual(["stripe:fctxn_Fake101", "stripe:fctxn_Fake103", "stripe:fctxn_Fake104"]);
  });

  it("disconnected webhook marks reauth by account id", async () => {
    expect(await markReauth("stripe", CARD.id, "disconnected")).toBe(1);
    const [c] = await db.select().from(bankConnections).where(eq(bankConnections.id, connId));
    expect(c.status).toBe("reauth");
  });

  it("account deletion revokes: unsubscribe + disconnect every account, row gone, rows stay", async () => {
    f.calls.length = 0;
    expect(await revokeAllForUser(userId, lookup)).toBe(1);
    const paths = f.calls.map((c) => new URL(c.url).pathname.split("/").pop());
    // Card + checking + the balance-only investment account (0009) all carried by the token.
    expect(paths.filter((p) => p === "unsubscribe")).toHaveLength(3);
    expect(paths.filter((p) => p === "disconnect")).toHaveLength(3);
    expect(paths.indexOf("unsubscribe")).toBeLessThan(paths.indexOf("disconnect"));
    expect(await db.select().from(bankConnections).where(eq(bankConnections.userId, userId))).toEqual([]);
    const bank = await db.select().from(transactions).where(and(eq(transactions.userId, userId), eq(transactions.sourceKind, "bank")));
    expect(bank).toHaveLength(3);
  });
});

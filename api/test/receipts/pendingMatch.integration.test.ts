// Receipts ↔ pending bank charges (0012) end to end on PGlite (every migration)
// with the fake Stripe FC API and the real bank sync. Replays the 2026-12-04
// production case (a $21.30 "Cafe Curry" receipt from yesterday vs a pending
// "Grocery Square" $21.30 charge today) and the pending lifecycle: post with a
// tip (link kept), post far above the total (auto link cleared, confirmed link
// kept), void (receipt back to unmatched), duplicates never matched, and no
// double counting on the dashboard while the charge is pending.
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

import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/pglite/migrator";
import { db } from "../../src/db/index.js";
import { documents, receiptItems, receipts, transactions, users } from "../../src/db/schema.js";
import { beginStripeLink, createConnection, stripeCustomerOf, syncConnection } from "../../src/lib/bank/db.js";
import { createStripeFcProvider } from "../../src/lib/bank/stripeFc.js";
import { loadItemizedTxns, matchReceipt, rematchReceiptsForUser } from "../../src/lib/receipts/db.js";
import { CARD, SESSION_ID, fakeStripe, fcTxn } from "../fixtures/stripeFc.js";

const f = fakeStripe();
const provider = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: "whsec_x", transport: f.transport });
const lookup = (name: string) => (name === "stripe" ? provider : null);

// Charges dated today (fake API: daysAgo 0); receipts dated yesterday.
const CURRY = fcTxn("fctxn_Rc001", CARD.id, -2130, 0, "GROCERY SQUARE", "pending"); // production case
const BISTRO = fcTxn("fctxn_Rc002", CARD.id, -4000, 0, "BISTRO NINE NYC", "pending"); // posts with a tip
const DELI = fcTxn("fctxn_Rc003", CARD.id, -1575, 0, "CORNER DELI", "pending"); // voided
const TAXI = fcTxn("fctxn_Rc004", CARD.id, -1500, 0, "TAXI CO", "pending"); // posts at double
const BOOKS = fcTxn("fctxn_Rc005", CARD.id, -1200, 0, "BOOK NOOK", "pending"); // confirmed, posts at double
const PAPER = fcTxn("fctxn_Rc006", CARD.id, -999, 0, "PAPER STORE", "pending"); // only a duplicate receipt fits
f.state.txns = [CURRY, BISTRO, DELI, TAXI, BOOKS, PAPER];

const DAY = 86_400_000;
const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
let userId: string;
let connId: string;
let refreshN = 1;
const ids: Record<string, string> = {};

let docN = 0;
async function receipt(merchant: string, total: string, extra: Partial<typeof receipts.$inferInsert> = {}) {
  docN += 1;
  const [doc] = await db
    .insert(documents)
    .values({ userId, source: "upload", kind: "receipt", mimeType: "image/jpeg", sha256: `sha-pend-${docN}`, sizeBytes: 100, status: "parsed" })
    .returning();
  const [r] = await db
    .insert(receipts)
    .values({ userId, documentId: doc.id, status: "extracted", merchant, purchasedOn: yesterday, total, currency: "USD", itemsReconciled: true, ...extra })
    .returning();
  await db.insert(receiptItems).values({ receiptId: r.id, userId, position: 0, name: "Thing", lineTotal: total, category: "dining" });
  return r.id;
}
const rec = async (id: string) => (await db.select().from(receipts).where(eq(receipts.id, id)))[0];
const bankRow = async (t: string) => (await db.select().from(transactions).where(and(eq(transactions.userId, userId), eq(transactions.providerTxnId, `stripe:${t}`))))[0];

/** The bank changes some rows: a new refresh id the next sync lists after the cursor. */
async function bankUpdates(rows: Array<Record<string, unknown>>) {
  refreshN += 1;
  const ref = `fctxnref_Fake${String(refreshN).padStart(3, "0")}`;
  (f.state.accounts.get(CARD.id)!.transaction_refresh as { id: string }).id = ref;
  for (const r of rows) f.state.txns.push({ ...r, transaction_refresh: ref });
  return syncConnection(connId, lookup);
}

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  const [u] = await db
    .insert(users)
    .values({ email: "rcpt-pending@example.com", passwordHash: "x", displayName: "R", inboundToken: "tokrcptpend1", baseCurrency: "USD", timezone: "UTC" } as never)
    .returning({ id: users.id });
  userId = u.id;
  // Receipts exist BEFORE any bank row: the sync itself must match them.
  ids.curry = await receipt("Cafe Curry", "21.30");
  ids.bistro = await receipt("Bistro Nine", "40.00");
  ids.deli = await receipt("Corner Deli", "15.75");
  ids.taxi = await receipt("Taxi Co", "15.00");
  ids.books = await receipt("Book Nook", "12.00");
  ids.paperDup = await receipt("Paper Store", "9.99", { duplicateOf: ids.curry });

  await beginStripeLink(userId, provider);
  const e = await provider.exchangeEnrollment({ sessionId: SESSION_ID }, { nonce: null, accountHolder: await stripeCustomerOf(userId) });
  connId = (await createConnection(userId, provider, e, await provider.listAccounts(e.accessToken))).id;
  expect(await syncConnection(connId, lookup)).toMatchObject({ status: "ok", added: 0 }); // first pass only subscribes
}, 120_000);

describe("receipts match pending bank charges (0012)", () => {
  it("the next bank sync adds pending rows and auto-matches the waiting receipts (production case included)", async () => {
    expect(await syncConnection(connId, lookup)).toMatchObject({ status: "ok", added: 6, posted: 0 });
    const curry = await rec(ids.curry);
    const charge = await bankRow("fctxn_Rc001");
    expect(charge).toMatchObject({ pending: true, amount: "21.30" });
    expect(curry).toMatchObject({ transactionId: charge.id, matchStatus: "auto" });
    for (const [k, t] of [["bistro", "fctxn_Rc002"], ["deli", "fctxn_Rc003"], ["taxi", "fctxn_Rc004"], ["books", "fctxn_Rc005"]] as const) {
      expect((await rec(ids[k])).transactionId).toBe((await bankRow(t)).id);
    }
  });

  it("a duplicate receipt is never matched, even with a free fitting charge", async () => {
    expect(await matchReceipt(userId, ids.paperDup)).toBe(false);
    await rematchReceiptsForUser(userId);
    expect(await rec(ids.paperDup)).toMatchObject({ transactionId: null, matchStatus: "unmatched" });
  });

  it("a receipt linked to a pending charge adds no item split while pending (nothing counted twice)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const split = await loadItemizedTxns(userId, yesterday, today);
    expect(split.size).toBe(0);
  });

  it("posting with a tip keeps the link; posting far above the total clears an auto link but never a confirmed one", async () => {
    await db.update(receipts).set({ matchStatus: "confirmed" }).where(eq(receipts.id, ids.books));
    const out = await bankUpdates([
      { ...BISTRO, status: "posted", amount: -4800, description: "BISTRO NINE NYC" }, // 20% tip
      { ...TAXI, status: "posted", amount: -3000 },
      { ...BOOKS, status: "posted", amount: -2400 },
    ]);
    expect(out).toMatchObject({ status: "ok", added: 0, posted: 3 });
    const bistro = await bankRow("fctxn_Rc002");
    expect(bistro).toMatchObject({ pending: false, amount: "48.00" });
    expect(await rec(ids.bistro)).toMatchObject({ transactionId: bistro.id, matchStatus: "auto" });
    expect(await rec(ids.taxi)).toMatchObject({ transactionId: null, matchStatus: "unmatched", matchedAt: null });
    expect(await rec(ids.books)).toMatchObject({ transactionId: (await bankRow("fctxn_Rc005")).id, matchStatus: "confirmed" });
    // Posted now: the bistro split counts once, on the transaction's own (tipped) amount.
    const today = new Date().toISOString().slice(0, 10);
    const split = await loadItemizedTxns(userId, yesterday, today);
    expect([...split.keys()]).toEqual(expect.arrayContaining([bistro.id]));
    expect(split.get(bistro.id)?.amount).toBe(48);
  });

  it("a voided pending charge puts its receipt back to unmatched; a later fitting charge matches it again", async () => {
    const out = await bankUpdates([{ ...DELI, status: "void" }]);
    expect(out).toMatchObject({ status: "ok", removed: 1 });
    expect(await bankRow("fctxn_Rc003")).toBeUndefined();
    expect(await rec(ids.deli)).toMatchObject({ transactionId: null, matchStatus: "unmatched", matchedAt: null });
    // The bank re-issues the charge under a new id (posted): matched again on that sync.
    await bankUpdates([fcTxn("fctxn_Rc007", CARD.id, -1575, 0, "CORNER DELI")]);
    expect(await rec(ids.deli)).toMatchObject({ transactionId: (await bankRow("fctxn_Rc007")).id, matchStatus: "auto" });
  });
});

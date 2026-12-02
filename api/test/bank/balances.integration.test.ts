// 0009 linked balances end to end on PGlite (every migration) with a fake Stripe API:
// enrollment stores the free balance + institution name, the paid refresh is claimed per
// account (a second manual click inside 6 h pays nothing), the re-read stores the new
// balance, the weekly sweep finds only due connections, net worth uses the newer
// balance, and the migration backfills institution_name for pre-0009 rows.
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

import { readFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/pglite/migrator";
import { db } from "../../src/db/index.js";
import { accounts, bankConnections, documents, users } from "../../src/db/schema.js";
import {
  connectionsDueWeeklyBalance,
  createConnection,
  linkedAccountsOf,
  MANUAL_REFRESH_MS,
  nextManualRefreshAt,
  readConnectionBalances,
  refreshBalancesForUser,
  syncConnection,
} from "../../src/lib/bank/db.js";
import { encrypt } from "../../src/lib/crypto.js";
import { loadCheckingBalances, loadNetWorthInputs } from "../../src/lib/insights/load.js";
import { computeNetWorth } from "../../src/lib/insights/networth.js";
import { createStripeFcProvider, tokenFor } from "../../src/lib/bank/stripeFc.js";
import { CARD, CHECKING, CUSTOMER, INVEST, SESSION_ID, completeBalanceRefresh, fakeStripe } from "../fixtures/stripeFc.js";

const f = fakeStripe();
// Robinhood-like: an institution outside lib/institutions.ts.
for (const a of f.state.accounts.values()) a.institution_name = "Robinhood";
f.state.session = { ...f.state.session, accounts: { object: "list", data: [...f.state.accounts.values()], has_more: false } };
const provider = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: "whsec_x", transport: f.transport });
const lookup = (name: string) => (name === "stripe" ? provider : null);

let userId: string;
let otherId: string;
let connId: string;

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  const [u] = await db.insert(users).values({ email: "bal@example.com", passwordHash: "x", displayName: "A", inboundToken: "tokbal1", baseCurrency: "USD", stripeCustomerId: CUSTOMER } as never).returning({ id: users.id });
  const [o] = await db.insert(users).values({ email: "bal2@example.com", passwordHash: "x", displayName: "O", inboundToken: "tokbal2", baseCurrency: "USD" } as never).returning({ id: users.id });
  userId = u.id;
  otherId = o.id;
}, 120_000);

const mine = () => db.select().from(accounts).where(eq(accounts.userId, userId));

describe("linked balances (PGlite)", () => {
  it("enroll stores kinds, the provider's institution name and the balance it already has (free)", async () => {
    const e = await provider.exchangeEnrollment({ sessionId: SESSION_ID }, { nonce: null, accountHolder: CUSTOMER });
    connId = (await createConnection(userId, provider, e, await provider.listAccounts(e.accessToken))).id;
    const rows = await mine();
    expect(rows.map((r) => r.kind).sort()).toEqual(["bank", "credit_card", "investment"]);
    for (const r of rows) expect(r).toMatchObject({ institution: "x_robinhood", institutionName: "Robinhood" });
    const card = rows.find((r) => r.kind === "credit_card")!;
    // 0010: the provider's sub-type is kept; only checking feeds the idle-cash tip.
    expect(rows.find((r) => r.kind === "bank")!.subtype).toBe("checking");
    expect(await loadCheckingBalances(userId, "USD")).toHaveLength(1);
    expect(await loadCheckingBalances(otherId, "USD")).toEqual([]);
    expect(Number(card.balance)).toBe(-86.46);
    expect(card.balanceAsOf).toBeInstanceOf(Date);
    expect(f.state.balanceRefreshes).toEqual([]); // nothing paid yet
  });

  it("net worth uses linked balances when there is no statement (card = liability, investment = asset)", async () => {
    const n = computeNetWorth({ currency: "USD", ...(await loadNetWorthInputs(userId)) });
    expect(n).toMatchObject({ hasData: true, assets: 2500, liabilities: 86.46, netWorth: 2413.54 });
    expect(n.accounts.find((a) => a.kind === "investment")!.label).toBe("Brokerage");
  });

  it("transaction sync never subscribes the investment account", async () => {
    await syncConnection(connId, lookup);
    expect(f.calls.some((c) => c.url.includes(`${INVEST.id}/subscribe`))).toBe(false);
  });

  it("manual refresh: one paid refresh per account; a second click inside 6 h pays nothing", async () => {
    expect(await nextManualRefreshAt(userId)).toBeNull();
    const first = await refreshBalancesForUser(userId, lookup);
    expect(first).toEqual([{ connectionId: connId, started: 3, skipped: 0 }]);
    expect(f.state.balanceRefreshes.sort()).toEqual([CARD.id, CHECKING.id, INVEST.id].sort());
    const next = await nextManualRefreshAt(userId);
    expect(next).not.toBeNull();
    expect(Date.parse(next!) - Date.now()).toBeGreaterThan(MANUAL_REFRESH_MS - 60_000);
    const second = await refreshBalancesForUser(userId, lookup);
    expect(second).toEqual([{ connectionId: connId, started: 0, skipped: 0 }]);
    expect(f.state.balanceRefreshes).toHaveLength(3);
    expect((await mine()).every((r) => r.balanceRefreshStatus === "pending")).toBe(true);
    // Another user can't refresh (or see) these accounts.
    expect(await refreshBalancesForUser(otherId, lookup)).toEqual([]);
    expect(await linkedAccountsOf(otherId)).toEqual([]);
  });

  it("the free re-read stores the new balance once Stripe finishes", async () => {
    expect((await readConnectionBalances(connId, lookup)).pending).toBe(3);
    completeBalanceRefresh(f.state, CARD.id, -50000);
    completeBalanceRefresh(f.state, CHECKING.id, 300000);
    completeBalanceRefresh(f.state, INVEST.id, 1234567);
    expect(await readConnectionBalances(connId, lookup)).toEqual({ status: "ok", pending: 0 });
    const list = await linkedAccountsOf(userId);
    expect(list).toHaveLength(3);
    expect(Object.fromEntries(list.map((a) => [a.kind, a.balance]))).toEqual({ credit_card: -500, bank: 3000, investment: 12345.67 });
    expect(list.every((a) => a.institutionName === "Robinhood" && a.refreshStatus === "succeeded" && a.canRefresh)).toBe(true);
    expect(JSON.stringify(list)).not.toContain("fca_");
    const n = computeNetWorth({ currency: "USD", ...(await loadNetWorthInputs(userId)) });
    expect(n).toMatchObject({ assets: 15345.67, liabilities: 500, netWorth: 14845.67 });
  });

  it("an older balance never overwrites a newer one", async () => {
    const before = (await mine()).find((r) => r.kind === "bank")!;
    const a = f.state.accounts.get(CHECKING.id)!;
    a.balance = { as_of: Math.floor(Date.now() / 1000) - 30 * 86400, current: { usd: 1 }, type: "cash" };
    await readConnectionBalances(connId, lookup);
    const after = (await mine()).find((r) => r.kind === "bank")!;
    expect(after.balance).toBe(before.balance);
  });

  it("a newer statement closing balance wins over an older linked balance", async () => {
    const card = (await mine()).find((r) => r.kind === "credit_card")!;
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    await db.insert(documents).values({ userId, accountId: card.id, kind: "statement", status: "parsed", source: "upload", closingBalance: "777.00", periodEnd: tomorrow, mimeType: "application/pdf", sha256: "f".repeat(64), sizeBytes: 1 } as never);
    const n = computeNetWorth({ currency: "USD", ...(await loadNetWorthInputs(userId)) });
    expect(n.accounts.find((a) => a.accountId === card.id)).toMatchObject({ source: "statement", balance: 777 });
  });

  it("weekly sweep: only connections with an account not asked for in ~7 days", async () => {
    expect(await connectionsDueWeeklyBalance()).toEqual([]);
    await db.update(accounts).set({ balanceRequestedAt: new Date(Date.now() - 8 * 86_400_000) }).where(and(eq(accounts.userId, userId), eq(accounts.kind, "investment")));
    expect(await connectionsDueWeeklyBalance()).toEqual([connId]);
    await db.update(bankConnections).set({ status: "reauth" }).where(eq(bankConnections.id, connId));
    expect(await connectionsDueWeeklyBalance()).toEqual([]);
    await db.update(bankConnections).set({ status: "active" }).where(eq(bankConnections.id, connId));
  });

  it("an account switched off in net worth is never refreshed (weekly or manual)", async () => {
    const invest = and(eq(accounts.userId, userId), eq(accounts.kind, "investment"));
    const old = new Date(Date.now() - 8 * 86_400_000);
    // Only the investment account is due; switch it off → nothing is due.
    await db.update(accounts).set({ balanceRequestedAt: new Date() }).where(eq(accounts.userId, userId));
    await db.update(accounts).set({ balanceRequestedAt: old, includeInNetWorth: false }).where(invest);
    expect(await connectionsDueWeeklyBalance()).toEqual([]);
    expect(await nextManualRefreshAt(userId)).not.toBeNull();
    const paidBefore = f.state.balanceRefreshes.length;
    expect(await refreshBalancesForUser(userId, lookup)).toEqual([{ connectionId: connId, started: 0, skipped: 0 }]);
    expect(f.state.balanceRefreshes).toHaveLength(paidBefore);
    const list = await linkedAccountsOf(userId);
    expect(list.find((a) => a.kind === "investment")!.canRefresh).toBe(false);
    // Switched back on → due again.
    await db.update(accounts).set({ includeInNetWorth: true }).where(invest);
    expect(await connectionsDueWeeklyBalance()).toEqual([connId]);
  });

  it("pre-0009 'unknown' rows are updated in place (no duplicate) and the migration backfills institution_name", async () => {
    const [legacy] = await db
      .insert(bankConnections)
      .values({ userId: otherId, provider: "stripe", providerItemId: "fcsess_Legacy01", providerUserId: CUSTOMER, institutionName: "Fidelity Investments", accessTokenEnc: encrypt(tokenFor([CHECKING.id]), "0".repeat(64)), status: "active" })
      .returning();
    await db.insert(accounts).values({ userId: otherId, institution: "unknown", kind: "bank", last4: "0099", currency: "USD", bankConnectionId: legacy.id, providerAccountId: CHECKING.id });
    // Re-run the 0009 backfill statement (idempotent; the whole file runs on every start).
    const backfill = readFileSync("./drizzle/0009_linked_balances.sql", "utf8")
      .split("--> statement-breakpoint")
      .find((s) => s.includes("UPDATE \"accounts\""))!;
    await db.execute(sql.raw(backfill));
    let rows = await db.select().from(accounts).where(eq(accounts.userId, otherId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ institution: "unknown", institutionName: "Fidelity Investments" });
    await readConnectionBalances(legacy.id, lookup);
    rows = await db.select().from(accounts).where(eq(accounts.userId, otherId));
    expect(rows).toHaveLength(1); // matched by provider account id, not re-inserted under x_robinhood
    expect((await linkedAccountsOf(otherId))[0].institutionName).toBe("Fidelity Investments");
  });
});

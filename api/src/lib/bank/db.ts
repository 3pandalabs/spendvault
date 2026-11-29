// DB side of bank linking: connections (token encrypted with DATA_KEY), account
// mapping, the sync itself and webhook bookkeeping. The ONLY module that ever
// decrypts an access token; it never logs, returns or throws one.
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { accounts, bankConnections, bankEvents, transactions, users } from "../../db/schema.js";
import { env } from "../../env.js";
import { decryptString, encrypt } from "../crypto.js";
import { institutionByKey, institutionFromText } from "../institutions.js";
import { BANK_COVERED_KINDS } from "../manualTxn.js";
import { toDbAmount } from "../money.js";
import { recomputeAlertsForUser } from "../insights/sweep.js";
import { rematchReceiptsForUser } from "../receipts/db.js";
import { categorizeAll, matchCandidates } from "../ingest/process.js";
import { errKind, ingestLog } from "../ingest/log.js";
import { BANK_KIND, bankFingerprint, inheritEdits, pickBankSupersedes } from "./dedupe.js";
import { connectionView } from "./gate.js";
import type { LinkSession, StripeFcProvider } from "./stripeFc.js";
import { BankProviderError, type BankAccount, type BankProvider, type Enrollment } from "./types.js";

/** A provider, or a lookup by bank_connections.provider (several providers can be live at once). */
export type ProviderSource = BankProvider | null | ((name: string) => BankProvider | null);
const resolve = (src: ProviderSource, name: string): BankProvider | null => {
  const p = typeof src === "function" ? src(name) : src;
  return p && p.name === name ? p : null;
};

type ConnRow = typeof bankConnections.$inferSelect;

export class BankConflictError extends Error {}

export async function gateUser(userId: string): Promise<{ id: string; email: string | null } | null> {
  const [u] = await db.select({ id: users.id, email: users.email }).from(users).where(and(eq(users.id, userId), isNull(users.deletedAt))).limit(1);
  return u ?? null;
}

async function accountsOf(userId: string, connectionIds: string[]) {
  if (!connectionIds.length) return [];
  return db
    .select({ id: accounts.id, label: accounts.label, kind: accounts.kind, last4: accounts.last4, connectionId: accounts.bankConnectionId })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), inArray(accounts.bankConnectionId, connectionIds)));
}

export async function listConnections(userId: string) {
  const rows = await db.select().from(bankConnections).where(eq(bankConnections.userId, userId)).orderBy(bankConnections.createdAt);
  const accts = await accountsOf(
    userId,
    rows.map((r) => r.id),
  );
  return rows.map((r) =>
    connectionView(
      r,
      accts.filter((a) => a.connectionId === r.id),
    ),
  );
}

/** The caller's connection, or null (another user's id → null → 404). */
export async function connectionOf(userId: string, id: string): Promise<ConnRow | null> {
  const [r] = await db
    .select()
    .from(bankConnections)
    .where(and(eq(bankConnections.id, id), eq(bankConnections.userId, userId)))
    .limit(1);
  return r ?? null;
}

const instKeyOf = (a: { institutionId: string | null; institutionName: string | null }) =>
  institutionByKey(a.institutionId)?.key ?? institutionFromText(a.institutionName)?.key ?? "unknown";

/** Maps provider accounts onto accounts rows: one already known from statements (institution + kind + last4) is reused. */
async function mapAccounts(userId: string, connectionId: string, list: BankAccount[]) {
  for (const a of list) {
    await db
      .insert(accounts)
      .values({ userId, institution: instKeyOf(a), kind: a.kind, last4: a.last4, label: a.name.slice(0, 80), currency: a.currency, bankConnectionId: connectionId, providerAccountId: a.id })
      .onConflictDoUpdate({
        target: [accounts.userId, accounts.institution, accounts.kind, accounts.last4],
        set: { bankConnectionId: connectionId, providerAccountId: a.id, currency: a.currency },
      });
  }
}

/** Stores a new enrollment (token encrypted). The same enrollment for ANOTHER user is refused. */
export async function createConnection(userId: string, provider: BankProvider, e: Enrollment, list: BankAccount[]) {
  const [existing] = await db
    .select({ id: bankConnections.id, userId: bankConnections.userId })
    .from(bankConnections)
    .where(and(eq(bankConnections.provider, provider.name), eq(bankConnections.providerItemId, e.itemId)))
    .limit(1);
  if (existing && existing.userId !== userId) throw new BankConflictError("enrollment belongs to another user");
  const institutionName = e.institutionName ?? list[0]?.institutionName ?? null;
  const values = {
    userId,
    provider: provider.name,
    providerItemId: e.itemId,
    providerUserId: e.providerUserId,
    institutionId: list[0]?.institutionId ?? null,
    institutionName: institutionName?.slice(0, 200) ?? null,
    accessTokenEnc: encrypt(e.accessToken, env.DATA_KEY),
    keyVersion: 1,
    status: "active" as const,
    error: null,
  };
  const [row] = existing
    ? await db.update(bankConnections).set(values).where(eq(bankConnections.id, existing.id)).returning()
    : await db.insert(bankConnections).values(values).returning();
  await mapAccounts(userId, row.id, list);
  return row;
}

/** Revokes at the provider (best effort) and deletes our row, so the token is gone either way. Synced transactions stay. */
export async function deleteConnection(userId: string, conn: ConnRow, source: ProviderSource): Promise<{ providerRevoked: boolean }> {
  let providerRevoked = false;
  const provider = resolve(source, conn.provider);
  if (conn.accessTokenEnc && provider) {
    try {
      await provider.revoke(decryptString(conn.accessTokenEnc, env.DATA_KEY));
      providerRevoked = true;
    } catch (err) {
      ingestLog.warn({ userId, connectionId: conn.id, err: errKind(err) }, "bank revoke failed; token deleted anyway");
    }
  }
  await db.update(accounts).set({ bankConnectionId: null, providerAccountId: null }).where(and(eq(accounts.userId, userId), eq(accounts.bankConnectionId, conn.id)));
  await db.delete(bankConnections).where(and(eq(bankConnections.id, conn.id), eq(bankConnections.userId, userId)));
  ingestLog.info({ userId, connectionId: conn.id, providerRevoked }, "bank connection deleted");
  return { providerRevoked };
}

// ---------------------------------------------------------------- sync

export type SyncOutcome = { status: "ok" | "skipped" | "reauth" | "error"; added: number; superseded: number; removed: number };

const todayUtc = () => new Date().toISOString().slice(0, 10);

export async function syncConnection(connectionId: string, source: ProviderSource): Promise<SyncOutcome> {
  const none: SyncOutcome = { status: "skipped", added: 0, superseded: 0, removed: 0 };
  const [conn] = await db.select().from(bankConnections).where(eq(bankConnections.id, connectionId)).limit(1);
  const provider = conn ? resolve(source, conn.provider) : null;
  if (!conn || !conn.accessTokenEnc || conn.status === "revoked" || !provider) return none;
  const userId = conn.userId;
  const token = decryptString(conn.accessTokenEnc, env.DATA_KEY);
  let list: BankAccount[];
  let res: Awaited<ReturnType<BankProvider["syncTransactions"]>>;
  try {
    list = await provider.listAccounts(token);
    res = await provider.syncTransactions(token, conn.cursor, todayUtc(), list);
  } catch (err) {
    if (err instanceof BankProviderError) {
      const reauth = err.kind === "reauth";
      await db
        .update(bankConnections)
        .set({ status: reauth ? "reauth" : conn.status === "reauth" ? "reauth" : "error", error: (err.code ?? err.kind).slice(0, 120) })
        .where(eq(bankConnections.id, conn.id));
      ingestLog.warn({ userId, connectionId: conn.id, kind: err.kind, status: err.status }, "bank sync failed");
      if (reauth || err.kind === "unauthorized" || err.kind === "bad_request") return { ...none, status: reauth ? "reauth" : "error" };
    }
    throw err; // transient: Temporal retries
  }
  await mapAccounts(userId, conn.id, list);

  const acctRows = await db
    .select({ id: accounts.id, institution: accounts.institution, last4: accounts.last4, currency: accounts.currency, providerAccountId: accounts.providerAccountId })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.bankConnectionId, conn.id)));
  const byProvider = new Map(acctRows.map((a) => [a.providerAccountId ?? "", a]));
  const txns = res.transactions.filter((t) => byProvider.has(t.accountId));
  const cats = txns.length
    ? await categorizeAll(userId, { txns: txns.map((t) => ({ postedOn: t.postedOn, description: t.description, amount: t.amount, direction: t.direction, categoryHint: t.categoryHint })) })
    : [];

  let added = 0;
  let superseded = 0;
  let removed = 0;
  await db.transaction(async (tx) => {
    for (let i = 0; i < txns.length; i++) {
      const t = txns[i];
      const a = byProvider.get(t.accountId)!;
      const merchant = (t.merchant || cats[i].merchant).slice(0, 80) || "Unknown";
      const amount = toDbAmount(t.amount);
      const [ins] = await tx
        .insert(transactions)
        .values({
          userId,
          accountId: a.id,
          documentId: null,
          postedOn: t.postedOn,
          descriptionRaw: t.description,
          merchant,
          category: cats[i].category,
          amount,
          direction: t.direction,
          currency: a.currency,
          sourceKind: BANK_KIND,
          fingerprint: bankFingerprint(provider.name, t.id),
          providerTxnId: `${provider.name}:${t.id}`,
        })
        .onConflictDoNothing({ target: [transactions.userId, transactions.fingerprint] })
        .returning({ id: transactions.id, category: transactions.category });
      if (!ins) continue;
      added++;
      // The bank row wins: supersede the matching live alert / statement / CSV row (never manual).
      const side = { amount, direction: t.direction, postedOn: t.postedOn, description: t.description, merchant };
      const cands = await matchCandidates(tx, userId, BANK_COVERED_KINDS, side, a.id, a.institution, a.last4, null, true);
      const hits = pickBankSupersedes({ postedOn: t.postedOn, description: t.description, merchant, last4: a.last4 || null }, cands);
      if (!hits.length) continue;
      const old = await tx
        .select({ category: transactions.category, categoryLocked: transactions.categoryLocked, tags: transactions.tags, note: transactions.note, bizUse: transactions.bizUse, bizPct: transactions.bizPct, scheduleCLine: transactions.scheduleCLine })
        .from(transactions)
        .where(and(eq(transactions.userId, userId), inArray(transactions.id, hits)));
      const merged = inheritEdits({ category: ins.category, categoryLocked: false, tags: [], note: null, bizUse: null, bizPct: null, scheduleCLine: null }, old);
      await tx.update(transactions).set(merged).where(and(eq(transactions.id, ins.id), eq(transactions.userId, userId)));
      const upd = await tx
        .update(transactions)
        .set({ supersededBy: ins.id })
        .where(and(eq(transactions.userId, userId), inArray(transactions.id, hits), isNull(transactions.supersededBy), sql`${transactions.sourceKind} <> 'manual'`))
        .returning({ id: transactions.id });
      superseded += upd.length;
    }

    // Rows the provider no longer returns inside a window it returned completely were removed at the bank.
    const w = res.completeWindow;
    if (w) {
      const keep = res.transactions.map((t) => `${provider.name}:${t.id}`).join(",");
      // An account that returned nothing at all is left alone (an empty answer is more likely a glitch than a wiped history).
      const seen = new Set(res.transactions.map((t) => t.accountId));
      const acctIds = w.accountIds.filter((pid) => seen.has(pid)).map((pid) => byProvider.get(pid)?.id).filter((x): x is string => Boolean(x));
      if (acctIds.length) {
        const gone = await tx
          .select({ id: transactions.id })
          .from(transactions)
          .where(
            and(
              eq(transactions.userId, userId),
              eq(transactions.sourceKind, BANK_KIND),
              inArray(transactions.accountId, acctIds),
              sql`${transactions.postedOn} BETWEEN ${w.start}::date AND ${w.end}::date`,
              sql`NOT (${transactions.providerTxnId} = ANY(string_to_array(${keep}, ',')))`,
            ),
          );
        removed += await deleteBankRows(tx, userId, gone.map((g) => g.id));
      }
    }
    if (res.removedIds.length) {
      const ids = res.removedIds.map((r) => `${provider.name}:${r}`);
      const gone = await tx
        .select({ id: transactions.id })
        .from(transactions)
        .where(and(eq(transactions.userId, userId), eq(transactions.sourceKind, BANK_KIND), inArray(transactions.providerTxnId, ids)));
      removed += await deleteBankRows(tx, userId, gone.map((g) => g.id));
    }
    await tx.update(bankConnections).set({ cursor: res.nextCursor, lastSyncedAt: new Date(), status: "active", error: null }).where(eq(bankConnections.id, conn.id));
  });

  ingestLog.info({ userId, connectionId: conn.id, added, superseded, removed }, "bank sync done");
  if (added || removed) {
    try {
      await recomputeAlertsForUser(userId);
      await rematchReceiptsForUser(userId);
    } catch (err) {
      ingestLog.warn({ userId, err: errKind(err) }, "post-sync recompute failed");
    }
  }
  return { status: "ok", added, superseded, removed };
}

/** Deletes bank rows and revives whatever they had superseded. */
async function deleteBankRows(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  await tx.update(transactions).set({ supersededBy: null }).where(and(eq(transactions.userId, userId), inArray(transactions.supersededBy, ids)));
  const del = await tx
    .delete(transactions)
    .where(and(eq(transactions.userId, userId), eq(transactions.sourceKind, BANK_KIND), inArray(transactions.id, ids)))
    .returning({ id: transactions.id });
  return del.length;
}

// ---------------------------------------------------------------- webhooks + sweep

/** Claims a webhook event id. False = already handled (redelivery). */
export async function claimBankEvent(id: string, provider: string, type: string): Promise<boolean> {
  const rows = await db.insert(bankEvents).values({ id: `${provider}:${id}`.slice(0, 200), provider, type }).onConflictDoNothing().returning({ id: bankEvents.id });
  return rows.length > 0;
}

/** Connections a webhook item id names: the enrollment/session id itself, or (Stripe FC events name the ACCOUNT) a provider account id. */
const itemMatch = (provider: string, itemId: string) =>
  and(
    eq(bankConnections.provider, provider),
    or(
      eq(bankConnections.providerItemId, itemId),
      inArray(bankConnections.id, db.select({ id: accounts.bankConnectionId }).from(accounts).where(eq(accounts.providerAccountId, itemId))),
    ),
  );

export async function connectionIdsForItem(provider: string, itemId: string): Promise<string[]> {
  const rows = await db.select({ id: bankConnections.id }).from(bankConnections).where(itemMatch(provider, itemId));
  return rows.map((r) => r.id);
}

export async function markReauth(provider: string, itemId: string, reason: string | null): Promise<number> {
  const rows = await db
    .update(bankConnections)
    .set({ status: "reauth", error: (reason ?? "disconnected").slice(0, 120) })
    .where(itemMatch(provider, itemId))
    .returning({ id: bankConnections.id });
  return rows.length;
}

// ---------------------------------------------------------------- Stripe FC account holder

/** The caller's Stripe customer id (shared with Plus billing), or null. */
export async function stripeCustomerOf(userId: string): Promise<string | null> {
  const [u] = await db.select({ c: users.stripeCustomerId }).from(users).where(eq(users.id, userId)).limit(1);
  return u?.c ?? null;
}

/** Starts a Financial Connections session for the caller; a customer created for it is saved (only where none was set). */
export async function beginStripeLink(userId: string, provider: StripeFcProvider): Promise<LinkSession> {
  const existing = await stripeCustomerOf(userId);
  const s = await provider.createLinkSession({ userId, customerId: existing });
  if (!existing) await db.update(users).set({ stripeCustomerId: s.customerId }).where(and(eq(users.id, userId), isNull(users.stripeCustomerId)));
  return s;
}

/** Account deletion: revoke every connection at its provider first (stops Stripe FC billing). Best effort. */
export async function revokeAllForUser(userId: string, source: ProviderSource): Promise<number> {
  const rows = await db.select().from(bankConnections).where(eq(bankConnections.userId, userId));
  let n = 0;
  for (const r of rows) if ((await deleteConnection(userId, r, source)).providerRevoked) n++;
  return n;
}

/** Active connections not synced in the last 20 h (the daily safety net if a webhook is missed). */
export async function staleConnectionIds(limit = 200): Promise<string[]> {
  const rows = await db
    .select({ id: bankConnections.id })
    .from(bankConnections)
    .where(and(eq(bankConnections.status, "active"), or(isNull(bankConnections.lastSyncedAt), lt(bankConnections.lastSyncedAt, sql`now() - interval '20 hours'`))))
    .limit(limit);
  return rows.map((r) => r.id);
}

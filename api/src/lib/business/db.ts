// Business mode DB side (0006): effective markers (own marker, else a business
// rule), business rows for Schedule C / exports, and accountant grants.
// Logs ids and counts only.
import { and, desc, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/index.js";
import { accountantGrants, transactions, users } from "../../db/schema.js";
import { env } from "../../env.js";
import { randomToken, sha256Hex } from "../crypto.js";
import { conflict, invalid, notFound } from "../errors.js";
import { sendMail } from "../mailer.js";
import { num } from "../money.js";
import { normalizeEmail } from "../household/invite.js";
import { ACCOUNTANT_INVITE_TTL_MS, MAX_ACCOUNTANTS, accountantInviteMail, checkAccountantInvite, grantStatus, type Viewer } from "./access.js";
import { effectiveLine, effectiveMarker, isBizUse, NO_LINE, isScheduleCLine, type BizTxn, type BizUse, type ScheduleCLine } from "./scheduleC.js";

/**
 * The matching business rule as JSON (or null), for a drizzle select over `transactions`.
 * Column names are written out qualified on purpose: in a select LIST drizzle renders
 * `${transactions.userId}` as a bare "user_id", which inside this subquery binds to
 * `business_rules.user_id` itself and matched every rule of every user.
 */
export const ruleJson = sql<RuleJson | null>`(SELECT json_build_object('use', r.biz_use, 'pct', r.biz_pct, 'line', r.schedule_c_line)
  FROM business_rules r WHERE r.user_id = "transactions"."user_id" AND r.merchant = lower(trim("transactions"."merchant")))`;
export type RuleJson = { use: string; pct: number | null; line: string | null };

/** The business rule for one transaction (same match as `ruleJson`), for single-row reads like GET /transactions/:id. */
export async function businessRuleFor(userId: string, merchant: string): Promise<RuleJson | null> {
  const r = await db.execute<{ use: string; pct: number | null; line: string | null }>(sql`
    SELECT r.biz_use AS use, r.biz_pct AS pct, r.schedule_c_line AS line FROM business_rules r
    WHERE r.user_id = ${userId} AND r.merchant = lower(trim(${merchant})) LIMIT 1`);
  const row = r.rows[0];
  return row ? { use: row.use, pct: row.pct === null ? null : Number(row.pct), line: row.line } : null;
}

/** Effective marker in SQL (own, else rule). */
export const effUseSql = sql`COALESCE("transactions"."biz_use", (SELECT r.biz_use FROM business_rules r WHERE r.user_id = "transactions"."user_id" AND r.merchant = lower(trim("transactions"."merchant"))))`;

/** WHERE fragment for the `biz` filter: business (business + split), personal, split, unmarked. */
export function bizFilterSql(f: "business" | "personal" | "split" | "unmarked" | undefined): SQL | undefined {
  if (!f) return undefined;
  if (f === "business") return sql`${effUseSql} IN ('business','split')`;
  if (f === "unmarked") return sql`${effUseSql} IS NULL`;
  return sql`${effUseSql} = ${f}`;
}

type TxnLike = { category: string; bizUse: string | null; bizPct: number | null; scheduleCLine: string | null };

/** The business fields of the Transaction shape. */
export function bizFields(t: TxnLike, rule: RuleJson | null | undefined) {
  const own = { use: isBizUse(t.bizUse) ? t.bizUse : null, pct: t.bizPct };
  const r = rule && isBizUse(rule.use) ? { use: rule.use as BizUse, pct: rule.pct } : null;
  const m = effectiveMarker(own, r);
  return {
    bizUse: m.use,
    bizPct: m.pct,
    bizByRule: m.byRule,
    scheduleCLine: effectiveLine(t.category, t.scheduleCLine, rule?.line),
    scheduleCLineOverride: t.scheduleCLine === NO_LINE || isScheduleCLine(t.scheduleCLine) ? t.scheduleCLine : null,
  };
}

export type BizRow = {
  id: string;
  postedOn: string;
  merchant: string;
  descriptionRaw: string;
  amount: number;
  direction: "debit" | "credit";
  category: string;
  currency: string;
  use: BizUse | null;
  pct: number | null;
  byRule: boolean;
  line: ScheduleCLine | null;
  lineOverridden: boolean;
  receiptId: string | null;
  note: string | null;
  tags: string[];
  parts: Array<{ category: string; amount: number }>;
  sourceKind: string;
  accountId: string | null;
};

type RawRow = {
  id: string;
  posted_on: string;
  merchant: string;
  description_raw: string;
  amount: string;
  direction: "debit" | "credit";
  category: string;
  currency: string;
  biz_use: string | null;
  biz_pct: number | null;
  schedule_c_line: string | null;
  rule_use: string | null;
  rule_pct: number | null;
  rule_line: string | null;
  receipt_id: string | null;
  note: string | null;
  tags: string[] | null;
  parts: Array<{ category: string; amount: string | number }> | null;
  source_kind: string;
  account_id: string | null;
};

export function toBizRow(r: RawRow): BizRow {
  const own = { use: isBizUse(r.biz_use) ? r.biz_use : null, pct: r.biz_pct };
  const rule = isBizUse(r.rule_use) ? { use: r.rule_use, pct: r.rule_pct } : null;
  const m = effectiveMarker(own, rule);
  const overrideKey = r.schedule_c_line ?? r.rule_line;
  return {
    id: r.id,
    postedOn: r.posted_on,
    merchant: r.merchant,
    descriptionRaw: r.description_raw,
    amount: num(r.amount),
    direction: r.direction,
    category: r.category,
    currency: r.currency,
    use: m.use,
    pct: m.pct,
    byRule: m.byRule,
    line: effectiveLine(r.category, r.schedule_c_line, r.rule_line),
    lineOverridden: overrideKey === NO_LINE || isScheduleCLine(overrideKey),
    receiptId: r.receipt_id,
    note: r.note,
    tags: r.tags ?? [],
    parts: (r.parts ?? []).map((p) => ({ category: p.category, amount: num(p.amount) })),
    sourceKind: r.source_kind,
    accountId: r.account_id,
  };
}

export const asBizTxn = (r: BizRow): BizTxn => ({ id: r.id, amount: r.amount, direction: r.direction, category: r.category, use: r.use, pct: r.pct, line: r.line, lineOverridden: r.lineOverridden, parts: r.parts });

export type BizQuery = {
  from: string;
  to: string;
  /** business = business + split only (always true for an accountant). */
  use?: "business" | "personal" | "split" | "unmarked";
  currency?: string;
  q?: string;
  limit?: number;
  cursor?: { postedOn: string; id: string } | null;
};

/**
 * Non-superseded rows of `userId` in [from, to], newest first, with the
 * effective marker, receipt id and category splits. Accountants are forced to
 * business/split rows here, whatever they ask for.
 */
export async function loadBizRows(viewer: Viewer, q: BizQuery): Promise<BizRow[]> {
  const userId = viewer.role === "accountant" ? viewer.ownerId : viewer.userId;
  const use = viewer.role === "accountant" ? (q.use === "split" ? "split" : "business") : q.use;
  const eff = sql`COALESCE(t.biz_use, r.biz_use)`;
  const useCond =
    use === "business" ? sql`AND ${eff} IN ('business','split')` : use === "unmarked" ? sql`AND ${eff} IS NULL` : use ? sql`AND ${eff} = ${use}` : sql``;
  const like = q.q ? `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
  const res = await db.execute<RawRow>(sql`
    SELECT t.id, t.posted_on::text AS posted_on, t.merchant, t.description_raw, t.amount::text AS amount, t.direction, t.category, t.currency,
           t.biz_use, t.biz_pct, t.schedule_c_line, r.biz_use AS rule_use, r.biz_pct AS rule_pct, r.schedule_c_line AS rule_line,
           (SELECT rc.id FROM receipts rc WHERE rc.transaction_id = t.id AND rc.user_id = t.user_id LIMIT 1) AS receipt_id,
           t.note, t.tags, t.source_kind, t.account_id,
           (SELECT json_agg(json_build_object('category', s.category, 'amount', s.amount) ORDER BY s.position)
              FROM transaction_splits s WHERE s.transaction_id = t.id AND s.user_id = t.user_id) AS parts
    FROM transactions t
    LEFT JOIN business_rules r ON r.user_id = t.user_id AND r.merchant = lower(trim(t.merchant))
    WHERE t.user_id = ${userId} AND t.superseded_by IS NULL AND t.pending = false
      AND t.posted_on BETWEEN ${q.from}::date AND ${q.to}::date
      ${useCond}
      ${q.currency ? sql`AND t.currency = ${q.currency}` : sql``}
      ${like ? sql`AND (t.merchant ILIKE ${like} OR t.description_raw ILIKE ${like} OR t.note ILIKE ${like})` : sql``}
      ${q.cursor ? sql`AND (t.posted_on, t.id) < (${q.cursor.postedOn}::date, ${q.cursor.id}::uuid)` : sql``}
    ORDER BY t.posted_on DESC, t.id DESC
    ${q.limit ? sql`LIMIT ${q.limit}` : sql``}`);
  const rows = res.rows.map(toBizRow);
  // Belt and braces: an accountant never gets a personal or unmarked row, whatever the SQL above did.
  return viewer.role === "accountant" ? rows.filter((r) => r.use === "business" || r.use === "split") : rows;
}

/** The owner's profile line for headers ("Viewing <business name>"). */
export async function businessProfile(userId: string) {
  const [u] = await db
    .select({ id: users.id, displayName: users.displayName, businessName: users.businessName, businessMode: users.businessMode, baseCurrency: users.baseCurrency, timezone: users.timezone })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  if (!u) return null;
  return { ...u, label: u.businessName || `${u.displayName.split(/\s+/)[0] || "Their"}'s business` };
}

// ---------------------------------------------------------------- accountant grants

export async function activeGrant(ownerId: string, accountantUserId: string): Promise<{ id: string } | null> {
  const [g] = await db
    .select({ id: accountantGrants.id })
    .from(accountantGrants)
    .innerJoin(users, eq(users.id, accountantGrants.ownerId))
    .where(
      and(
        eq(accountantGrants.ownerId, ownerId),
        eq(accountantGrants.accountantUserId, accountantUserId),
        isNotNull(accountantGrants.acceptedAt),
        isNull(accountantGrants.revokedAt),
        isNull(users.deletedAt),
      ),
    )
    .limit(1);
  return g ?? null;
}

/** last_access_at, at most once a minute per grant. */
export async function touchGrant(grantId: string): Promise<void> {
  await db.execute(sql`UPDATE accountant_grants SET last_access_at = now()
    WHERE id = ${grantId} AND (last_access_at IS NULL OR last_access_at < now() - interval '1 minute')`);
}

export async function ownerGrants(ownerId: string) {
  const rows = await db
    .select({ g: accountantGrants, name: users.displayName })
    .from(accountantGrants)
    .leftJoin(users, eq(users.id, accountantGrants.accountantUserId))
    .where(eq(accountantGrants.ownerId, ownerId))
    .orderBy(desc(accountantGrants.createdAt));
  return rows.map(({ g, name }) => ({
    id: g.id,
    email: g.email,
    status: grantStatus(g),
    accountantName: g.acceptedAt ? (name ?? null) : null,
    invitedAt: g.createdAt.toISOString(),
    expiresAt: g.expiresAt.toISOString(),
    acceptedAt: g.acceptedAt?.toISOString() ?? null,
    revokedAt: g.revokedAt?.toISOString() ?? null,
    lastAccessAt: g.lastAccessAt?.toISOString() ?? null,
  }));
}

export async function inviteAccountant(ownerId: string, rawEmail: string, log: (m: string) => void): Promise<{ emailed: boolean }> {
  const email = normalizeEmail(rawEmail);
  const owner = await businessProfile(ownerId);
  if (!owner) throw notFound();
  const [me] = await db.select({ email: users.email }).from(users).where(eq(users.id, ownerId)).limit(1);
  if (normalizeEmail(me?.email ?? "") === email) throw invalid("cannot_invite_self");
  const live = await db
    .select({ id: accountantGrants.id, email: accountantGrants.email, acceptedAt: accountantGrants.acceptedAt, expiresAt: accountantGrants.expiresAt })
    .from(accountantGrants)
    .where(and(eq(accountantGrants.ownerId, ownerId), isNull(accountantGrants.revokedAt)));
  const now = new Date();
  if (live.some((g) => g.email === email && g.acceptedAt)) throw conflict("already_has_access");
  const counted = live.filter((g) => g.email !== email && (g.acceptedAt || g.expiresAt > now));
  if (counted.length >= MAX_ACCOUNTANTS) throw conflict("too_many_accountants");
  // Re-inviting an address replaces its pending link.
  await db.delete(accountantGrants).where(and(eq(accountantGrants.ownerId, ownerId), eq(accountantGrants.email, email), isNull(accountantGrants.acceptedAt)));
  const secret = randomToken(32);
  const [g] = await db
    .insert(accountantGrants)
    .values({ ownerId, email, tokenHash: sha256Hex(secret), expiresAt: new Date(Date.now() + ACCOUNTANT_INVITE_TTL_MS) })
    .returning({ id: accountantGrants.id });
  const url = `${env.WEB_ORIGIN}/business/join?token=${encodeURIComponent(secret)}`;
  const res = await sendMail([accountantInviteMail(email, owner.displayName, owner.label, url)], log);
  log(`accountant invite ${g.id} delivered=${res.delivered} failed=${res.failed} skipped=${res.skipped}`);
  return { emailed: res.delivered > 0 };
}

async function grantBySecret(secret: string) {
  const [g] = await db.select().from(accountantGrants).where(eq(accountantGrants.tokenHash, sha256Hex(secret))).limit(1);
  return g ?? null;
}

export async function previewAccountantInvite(userId: string, secret: string) {
  const g = await grantBySecret(secret);
  const [u] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  if (!g || !u) return { valid: false, code: "invalid_or_expired_token" as const, businessName: null, ownerName: null, email: null };
  const check = checkAccountantInvite(g, u);
  const owner = await businessProfile(g.ownerId);
  return { valid: check.ok, code: check.ok ? null : check.code, businessName: owner?.label ?? null, ownerName: owner?.displayName ?? null, email: g.email };
}

export async function acceptAccountantInvite(userId: string, secret: string): Promise<{ ownerId: string }> {
  const g = await grantBySecret(secret);
  const [u] = await db.select({ id: users.id, email: users.email }).from(users).where(and(eq(users.id, userId), isNull(users.deletedAt))).limit(1);
  const check = checkAccountantInvite(g, u ?? { id: userId, email: "" });
  if (!check.ok) {
    if (check.code === "invalid_or_expired_token") throw invalid(check.code);
    throw conflict(check.code);
  }
  await db.transaction(async (tx) => {
    // One live grant per owner/accountant pair: an older accepted one is superseded.
    await tx
      .update(accountantGrants)
      .set({ revokedAt: new Date() })
      .where(and(eq(accountantGrants.ownerId, g!.ownerId), eq(accountantGrants.accountantUserId, userId), isNull(accountantGrants.revokedAt)));
    await tx.update(accountantGrants).set({ acceptedAt: new Date(), accountantUserId: userId }).where(eq(accountantGrants.id, g!.id));
  });
  return { ownerId: g!.ownerId };
}

export async function revokeGrant(ownerId: string, grantId: string): Promise<void> {
  const r = await db
    .update(accountantGrants)
    .set({ revokedAt: new Date() })
    .where(and(eq(accountantGrants.id, grantId), eq(accountantGrants.ownerId, ownerId), isNull(accountantGrants.revokedAt)))
    .returning({ id: accountantGrants.id });
  if (!r.length) throw notFound();
}

/** The accountant's own side: active grants given to them. */
export async function clientsOf(accountantUserId: string) {
  const rows = await db
    .select({ g: accountantGrants, displayName: users.displayName, businessName: users.businessName })
    .from(accountantGrants)
    .innerJoin(users, eq(users.id, accountantGrants.ownerId))
    .where(and(eq(accountantGrants.accountantUserId, accountantUserId), isNotNull(accountantGrants.acceptedAt), isNull(accountantGrants.revokedAt), isNull(users.deletedAt)))
    .orderBy(desc(accountantGrants.acceptedAt));
  return rows.map(({ g, displayName, businessName }) => ({
    ownerId: g.ownerId,
    grantId: g.id,
    businessName: businessName || `${displayName.split(/\s+/)[0] || "Their"}'s business`,
    ownerName: displayName,
    since: g.acceptedAt!.toISOString(),
  }));
}

export async function leaveClient(accountantUserId: string, ownerId: string): Promise<void> {
  const r = await db
    .update(accountantGrants)
    .set({ revokedAt: new Date() })
    .where(and(eq(accountantGrants.ownerId, ownerId), eq(accountantGrants.accountantUserId, accountantUserId), isNull(accountantGrants.revokedAt)))
    .returning({ id: accountantGrants.id });
  if (!r.length) throw notFound();
}

export async function clientCount(accountantUserId: string): Promise<number> {
  const r = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM accountant_grants g JOIN users u ON u.id = g.owner_id
    WHERE g.accountant_user_id = ${accountantUserId} AND g.accepted_at IS NOT NULL AND g.revoked_at IS NULL AND u.deleted_at IS NULL`);
  return r.rows[0]?.n ?? 0;
}


// Business mode (0006, api/ROUTES.md "Business mode"): markers, business
// rules, Schedule C, QuickBooks/Xero/accountant exports, accountant access.
//
// Reads marked "accountant ok" are in ACCOUNTANT_ROUTES (lib/business/access.ts)
// and use `viewerOf(req)`: with X-SpendVault-Client the accountant guard has
// already checked the grant and that the call is a GET, and every query below
// reads the OWNER's rows filtered to business/split. Everything else here is
// owner-only and scoped to req.userId.
import { and, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { db } from "../db/index.js";
import { businessRules, documents, receipts, transactions } from "../db/schema.js";
import { env } from "../env.js";
import { planOf } from "../lib/billing/entitlements.js";
import { hasFeature, plusRequired } from "../lib/plan.js";
import { NON_SPEND, CATEGORY_KEYS } from "../lib/categories.js";
import { keyedLimiter } from "../lib/clientKey.js";
import { decrypt } from "../lib/crypto.js";
import { invalid, notFound } from "../lib/errors.js";
import { ruleKey } from "../lib/txnTools.js";
import { dataUserId, viewerOf, type Viewer } from "../lib/business/access.js";
import {
  acceptAccountantInvite,
  asBizTxn,
  businessProfile,
  clientsOf,
  inviteAccountant,
  leaveClient,
  loadBizRows,
  ownerGrants,
  previewAccountantInvite,
  revokeGrant,
  type BizRow,
} from "../lib/business/db.js";
import { accountantCsv, quickbooksCsv, xeroCsv, type ExportRow } from "../lib/business/exports.js";
import {
  BIZ_USES,
  DEFAULT_LINE_FOR_CATEGORY,
  SCHEDULE_C_KEYS,
  SCHEDULE_C_LINES,
  TAX_NOTE,
  businessAmount,
  businessSplitTotals,
  isLineOverride,
  scheduleCSummary,
} from "../lib/business/scheduleC.js";
import { receiptDetail } from "./receipts.js";
import { todayFor } from "../lib/userTime.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const MINUTE = 60_000;
const exportLimiter = keyedLimiter(30, 60 * MINUTE);
const inviteLimiter = keyedLimiter(10, 60 * MINUTE);
const MAX_RANGE_DAYS = 3 * 366;

/** Business mode is Plus (lib/plan.ts); BILLING=off → everyone has it. Accountants use the owner's plan. */
async function needBusiness(req: FastifyRequest, reply: FastifyReply) {
  if (!req.userId) return;
  const who = req.accountantFor?.ownerId ?? req.userId;
  if (!hasFeature(await planOf(who), "business")) return reply.code(402).send(plusRequired("business"));
}
const pre = [requireAuth, needBusiness];

const rangeQuery = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  from: z.string().regex(DATE).optional(),
  to: z.string().regex(DATE).optional(),
});

function resolveRange(q: { year?: number; from?: string; to?: string }, today: string): { from: string; to: string } {
  if (q.from || q.to) {
    const from = q.from ?? `${(q.to ?? today).slice(0, 4)}-01-01`;
    const to = q.to ?? today;
    if (from > to) throw invalid("invalid_range");
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_RANGE_DAYS) throw invalid("range_too_long");
    return { from, to };
  }
  const y = q.year ?? Number(today.slice(0, 4));
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

async function ownerBasics(v: Viewer) {
  const p = await businessProfile(dataUserId(v));
  if (!p) throw notFound();
  return { profile: p, today: todayFor(p), currency: p.baseCurrency };
}

/** Business totals are base-currency only (no FX): rows in other currencies are left out and counted here. */
function splitByCurrency(rows: BizRow[], base: string) {
  const inBase = rows.filter((r) => r.currency === base);
  const other = rows.filter((r) => r.currency !== base);
  return { inBase, otherCurrency: { count: other.length, currencies: [...new Set(other.map((r) => r.currency))].sort() } };
}

function bizTxnView(r: BizRow) {
  return {
    id: r.id,
    postedOn: r.postedOn,
    merchant: r.merchant,
    descriptionRaw: r.descriptionRaw,
    amount: r.amount,
    direction: r.direction,
    category: r.category,
    currency: r.currency,
    sourceKind: r.sourceKind,
    bizUse: r.use,
    bizPct: r.pct,
    bizByRule: r.byRule,
    scheduleCLine: r.line,
    businessAmount: r.pct === null ? null : businessAmount(r.amount, r.pct),
    receiptId: r.receiptId,
    note: r.note,
    tags: r.tags,
    hasSplit: r.parts.length > 0,
  };
}

const exportRow = (r: BizRow): ExportRow => ({
  id: r.id,
  postedOn: r.postedOn,
  merchant: r.merchant,
  descriptionRaw: r.descriptionRaw,
  amount: r.amount,
  direction: r.direction,
  category: r.category,
  use: r.use,
  pct: r.pct,
  line: r.line,
  receiptId: r.receiptId,
  note: r.note,
  tags: r.tags,
});

function csvReply(reply: FastifyReply, filename: string, csv: string) {
  return reply
    .header("content-type", "text/csv; charset=utf-8")
    .header("content-disposition", `attachment; filename="${filename}"`)
    .header("cache-control", "private, no-store")
    .send(csv);
}

const encodeCursor = (t: { postedOn: string; id: string }) => Buffer.from(JSON.stringify([t.postedOn, t.id])).toString("base64url");
function decodeCursor(c: string): { postedOn: string; id: string } | null {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (Array.isArray(v) && typeof v[0] === "string" && DATE.test(v[0]) && typeof v[1] === "string" && UUID.test(v[1])) return { postedOn: v[0], id: v[1] };
  } catch {
    // fall through
  }
  return null;
}

/** May this viewer see this receipt? Owner: their own. Accountant: only when its transaction is business/split. */
async function visibleReceipt(v: Viewer, receiptId: string): Promise<boolean> {
  const owner = dataUserId(v);
  if (v.role === "owner") {
    const [r] = await db.select({ id: receipts.id }).from(receipts).where(and(eq(receipts.id, receiptId), eq(receipts.userId, owner))).limit(1);
    return Boolean(r);
  }
  const r = await db.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM receipts rc
      JOIN transactions t ON t.id = rc.transaction_id AND t.user_id = rc.user_id
      LEFT JOIN business_rules br ON br.user_id = t.user_id AND br.merchant = lower(trim(t.merchant))
      WHERE rc.id = ${receiptId} AND rc.user_id = ${owner} AND t.superseded_by IS NULL AND t.pending = false
        AND COALESCE(t.biz_use, br.biz_use) IN ('business','split')) AS ok`);
  return Boolean(r.rows[0]?.ok);
}

export async function businessRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // ---------------------------------------------------------------- reads (owner + accountant)

  app.get("/business/profile", { preHandler: pre }, async (req) => {
    const v = viewerOf(req);
    const { profile } = await ownerBasics(v);
    return {
      ownerId: profile.id,
      businessName: profile.label,
      ownerName: profile.displayName,
      businessMode: profile.businessMode,
      currency: profile.baseCurrency,
      viewer: v.role,
      readOnly: v.role === "accountant",
    };
  });

  app.get("/business/lines", { preHandler: pre }, async () => ({
    lines: SCHEDULE_C_KEYS.map((key) => ({ key, ...SCHEDULE_C_LINES[key] })),
    defaults: Object.fromEntries(CATEGORY_KEYS.map((c) => [c, DEFAULT_LINE_FOR_CATEGORY[c]])),
    note: TAX_NOTE,
  }));

  app.get(
    "/business/transactions",
    {
      preHandler: pre,
      schema: {
        querystring: rangeQuery.extend({
          use: z.enum(["business", "personal", "split", "unmarked", "all"]).default("business"),
          q: z.string().trim().max(100).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
          cursor: z.string().max(200).optional(),
        }),
      },
    },
    async (req, reply) => {
      const v = viewerOf(req);
      const { today } = await ownerBasics(v);
      const range = resolveRange(req.query, today);
      const cursor = req.query.cursor ? decodeCursor(req.query.cursor) : null;
      if (req.query.cursor && !cursor) return reply.code(400).send({ error: "invalid_cursor", code: "VALIDATION" });
      const use = req.query.use === "all" ? undefined : req.query.use;
      const rows = await loadBizRows(v, { ...range, use, q: req.query.q, limit: req.query.limit + 1, cursor });
      const page = rows.slice(0, req.query.limit);
      return { ...range, items: page.map(bizTxnView), nextCursor: rows.length > req.query.limit ? encodeCursor(page[page.length - 1]) : null };
    },
  );

  app.get(
    "/business/summary",
    { preHandler: pre, schema: { querystring: rangeQuery.extend({ month: z.string().regex(MONTH).optional() }) } },
    async (req) => {
      const v = viewerOf(req);
      const { today, currency } = await ownerBasics(v);
      let range: { from: string; to: string };
      if (req.query.month) {
        const [y, m] = req.query.month.split("-").map(Number);
        const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
        range = { from: `${req.query.month}-01`, to: `${req.query.month}-${String(last).padStart(2, "0")}` };
      } else range = resolveRange(req.query, today);
      const { inBase, otherCurrency } = splitByCurrency(await loadBizRows(v, range), currency);
      const totals = businessSplitTotals(inBase.map(asBizTxn), NON_SPEND as ReadonlySet<string>);
      // Accountants only ever see the business side (loadBizRows already limits their rows).
      return v.role === "accountant"
        ? { ...range, currency, business: totals.business, businessCount: totals.businessCount, businessIncome: totals.businessIncome, personal: null, unmarked: null, personalCount: null, unmarkedCount: null, otherCurrency }
        : { ...range, currency, ...totals, otherCurrency };
    },
  );

  app.get("/business/schedule-c", { preHandler: pre, schema: { querystring: z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }) } }, async (req) => {
    const v = viewerOf(req);
    const { today, currency, profile } = await ownerBasics(v);
    const year = req.query.year ?? Number(today.slice(0, 4));
    const { inBase: rows, otherCurrency } = splitByCurrency(await loadBizRows(v, { from: `${year}-01-01`, to: `${year}-12-31`, use: "business" }), currency);
    const unmarked =
      v.role === "owner"
        ? await db.execute<{ n: number }>(sql`
            SELECT count(*)::int AS n FROM transactions t
            LEFT JOIN business_rules r ON r.user_id = t.user_id AND r.merchant = lower(trim(t.merchant))
            WHERE t.user_id = ${profile.id} AND t.superseded_by IS NULL AND t.pending = false AND t.direction = 'debit'
              AND t.posted_on BETWEEN ${`${year}-01-01`}::date AND ${`${year}-12-31`}::date
              AND COALESCE(t.biz_use, r.biz_use) IS NULL
              AND t.category NOT IN ('card_payment','income','transfers','investments')`)
        : null;
    return {
      year,
      currency,
      businessName: profile.label,
      ...scheduleCSummary(rows.map(asBizTxn)),
      unmarkedCount: unmarked ? (unmarked.rows[0]?.n ?? 0) : null,
      otherCurrency,
      note: TAX_NOTE,
    };
  });

  app.get("/business/receipts/:id", { preHandler: pre, schema: { params: z.object({ id: z.string() }) } }, async (req) => {
    const v = viewerOf(req);
    if (!UUID.test(req.params.id) || !(await visibleReceipt(v, req.params.id))) throw notFound();
    const d = await receiptDetail(dataUserId(v), req.params.id);
    if (!d) throw notFound();
    // Refund watches are the owner's own bookkeeping; an accountant doesn't need them.
    return v.role === "accountant" ? { ...d, refund: null } : d;
  });

  app.get("/business/receipts/:id/image", { preHandler: pre, schema: { params: z.object({ id: z.string() }) } }, async (req, reply) => {
    const v = viewerOf(req);
    if (!UUID.test(req.params.id) || !(await visibleReceipt(v, req.params.id))) throw notFound();
    const owner = dataUserId(v);
    const [row] = await db
      .select({ contentEnc: documents.contentEnc, mimeType: documents.mimeType })
      .from(receipts)
      .innerJoin(documents, eq(documents.id, receipts.documentId))
      .where(and(eq(receipts.id, req.params.id), eq(receipts.userId, owner), eq(documents.userId, owner), eq(documents.kind, "receipt")))
      .limit(1);
    if (!row?.contentEnc) throw notFound();
    const safe = ["image/jpeg", "image/png", "image/webp", "application/pdf", "text/plain"].includes(row.mimeType);
    reply.header("content-type", safe ? (row.mimeType === "text/plain" ? "text/plain; charset=utf-8" : row.mimeType) : "application/octet-stream");
    reply.header("cache-control", "private, no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header("content-disposition", "inline");
    return reply.send(decrypt(row.contentEnc, env.DATA_KEY));
  });

  const exportQuery = rangeQuery.extend({ businessOnly: z.enum(["true", "false"]).default("true") });
  const exportRows = async (req: FastifyRequest, q: z.infer<typeof exportQuery>) => {
    const v = viewerOf(req);
    const { today } = await ownerBasics(v);
    const range = resolveRange(q, today);
    const businessOnly = v.role === "accountant" || q.businessOnly === "true";
    const rows = await loadBizRows(v, { ...range, use: businessOnly ? "business" : undefined });
    // Oldest first: what bookkeeping imports expect.
    return { v, range, businessOnly, rows: rows.reverse().map(exportRow) };
  };
  const fileTag = (range: { from: string; to: string }) =>
    range.from.endsWith("-01-01") && range.to.endsWith("-12-31") && range.from.slice(0, 4) === range.to.slice(0, 4) ? range.from.slice(0, 4) : `${range.from}_${range.to}`;

  app.get("/business/export/quickbooks.csv", { preHandler: pre, schema: { querystring: exportQuery } }, async (req, reply) => {
    if (!exportLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
    const { range, businessOnly, rows } = await exportRows(req, req.query);
    return csvReply(reply, `spendvault-quickbooks-${fileTag(range)}.csv`, quickbooksCsv(rows, businessOnly));
  });

  app.get("/business/export/xero.csv", { preHandler: pre, schema: { querystring: exportQuery } }, async (req, reply) => {
    if (!exportLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
    const { range, businessOnly, rows } = await exportRows(req, req.query);
    return csvReply(reply, `spendvault-xero-${fileTag(range)}.csv`, xeroCsv(rows, businessOnly));
  });

  app.get("/business/export/accountant.csv", { preHandler: pre, schema: { querystring: exportQuery } }, async (req, reply) => {
    if (!exportLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
    const { v, range, businessOnly, rows } = await exportRows(req, req.query);
    const owner = dataUserId(v);
    const link = (id: string) =>
      v.role === "accountant"
        ? `${env.WEB_ORIGIN}/business/receipt?id=${encodeURIComponent(id)}&client=${encodeURIComponent(owner)}`
        : `${env.WEB_ORIGIN}/receipts/detail?id=${encodeURIComponent(id)}`;
    return csvReply(reply, `spendvault-accountant-${fileTag(range)}.csv`, accountantCsv(rows, businessOnly, link));
  });

  // ---------------------------------------------------------------- owner-only writes

  const markBody = z
    .object({
      ids: z.array(z.string().regex(UUID)).min(1).max(500),
      use: z.enum(BIZ_USES).nullable().optional(),
      pct: z.number().int().min(1).max(99).optional(),
      scheduleCLine: z.string().refine(isLineOverride, "unknown line").nullable().optional(),
    })
    .strict()
    .refine((b) => b.use !== undefined || b.scheduleCLine !== undefined, "nothing to change")
    .refine((b) => b.use !== "split" || b.pct !== undefined, "split needs pct");

  app.put("/business/transactions/mark", { preHandler: pre, schema: { body: markBody } }, async (req) => {
    const userId = req.userId!;
    const b = req.body;
    const set: Partial<typeof transactions.$inferInsert> = {};
    if (b.use !== undefined) {
      set.bizUse = b.use;
      set.bizPct = b.use === "split" ? b.pct! : null;
    }
    if (b.scheduleCLine !== undefined) set.scheduleCLine = b.scheduleCLine;
    const ids = [...new Set(b.ids.map((x) => x.toLowerCase()))];
    const r = await db
      .update(transactions)
      .set(set)
      .where(and(eq(transactions.userId, userId), inArray(transactions.id, ids)))
      .returning({ id: transactions.id });
    req.log.info({ userId, requested: ids.length, updated: r.length }, "business marks set");
    return { updated: r.length };
  });

  const ruleView = (r: typeof businessRules.$inferSelect) => ({
    id: r.id,
    merchant: r.merchant,
    use: r.bizUse,
    pct: r.bizUse === "split" ? r.bizPct : null,
    scheduleCLine: r.scheduleCLine,
    createdAt: r.createdAt.toISOString(),
  });

  app.get("/business/rules", { preHandler: pre }, async (req) => {
    const rows = await db.select().from(businessRules).where(eq(businessRules.userId, req.userId!)).orderBy(businessRules.merchant);
    return { items: rows.map(ruleView) };
  });

  app.post(
    "/business/rules",
    {
      preHandler: pre,
      schema: {
        body: z
          .object({
            merchant: z.string().trim().min(1).max(80),
            use: z.enum(BIZ_USES),
            pct: z.number().int().min(1).max(99).optional(),
            scheduleCLine: z.string().refine(isLineOverride, "unknown line").nullable().optional(),
          })
          .strict()
          .refine((b) => b.use !== "split" || b.pct !== undefined, "split needs pct"),
      },
    },
    async (req, reply) => {
      const userId = req.userId!;
      const b = req.body;
      const values = { bizUse: b.use, bizPct: b.use === "split" ? b.pct! : null, scheduleCLine: b.scheduleCLine ?? null };
      const [r] = await db
        .insert(businessRules)
        .values({ userId, merchant: ruleKey(b.merchant), ...values })
        .onConflictDoUpdate({ target: [businessRules.userId, businessRules.merchant], set: values })
        .returning();
      const matched = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM transactions
        WHERE user_id = ${userId} AND superseded_by IS NULL AND pending = false AND biz_use IS NULL AND lower(trim(merchant)) = ${r.merchant}`);
      return reply.code(201).send({ rule: ruleView(r), matched: matched.rows[0]?.n ?? 0 });
    },
  );

  app.delete("/business/rules/:id", { preHandler: pre, schema: { params: z.object({ id: z.string() }) } }, async (req, reply) => {
    if (!UUID.test(req.params.id)) throw notFound();
    const del = await db.delete(businessRules).where(and(eq(businessRules.id, req.params.id), eq(businessRules.userId, req.userId!))).returning({ id: businessRules.id });
    if (!del.length) throw notFound();
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- accountant access (owner side)

  app.get("/business/accountants", { preHandler: pre }, async (req) => ({ items: await ownerGrants(req.userId!) }));

  app.post("/business/accountants", { preHandler: pre, schema: { body: z.object({ email: z.string().trim().email().max(200) }).strict() } }, async (req, reply) => {
    if (!inviteLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
    const r = await inviteAccountant(req.userId!, req.body.email, (msg) => req.log.info({ userId: req.userId }, msg));
    return reply.code(201).send({ ...r, items: await ownerGrants(req.userId!) });
  });

  app.delete("/business/accountants/:id", { preHandler: pre, schema: { params: z.object({ id: z.string() }) } }, async (req, reply) => {
    if (!UUID.test(req.params.id)) throw notFound();
    await revokeGrant(req.userId!, req.params.id);
    req.log.info({ userId: req.userId, grantId: req.params.id }, "accountant access revoked");
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- accountant side (their own account, no header)

  app.get("/accountant/clients", { preHandler: requireAuth }, async (req) => ({ items: await clientsOf(req.userId!) }));

  app.delete("/accountant/clients/:ownerId", { preHandler: requireAuth, schema: { params: z.object({ ownerId: z.string() }) } }, async (req, reply) => {
    if (!UUID.test(req.params.ownerId)) throw notFound();
    await leaveClient(req.userId!, req.params.ownerId);
    return reply.code(204).send();
  });

  app.get("/accountant/join", { preHandler: requireAuth, schema: { querystring: z.object({ token: z.string().min(10).max(200) }) } }, async (req) =>
    previewAccountantInvite(req.userId!, req.query.token),
  );

  app.post("/accountant/join", { preHandler: requireAuth, schema: { body: z.object({ token: z.string().min(10).max(200) }).strict() } }, async (req) => {
    const r = await acceptAccountantInvite(req.userId!, req.body.token);
    req.log.info({ userId: req.userId, ownerId: r.ownerId }, "accountant access accepted");
    return { ownerId: r.ownerId, clients: await clientsOf(req.userId!) };
  });
}


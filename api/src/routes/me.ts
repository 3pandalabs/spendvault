import { forwardingAddressFor } from "../lib/inbound.js";
import { bankAllowedFor, bankProvider, providerByName } from "../lib/bank/config.js";
import { revokeAllForUser } from "../lib/bank/db.js";
import { and, desc, eq, gt, isNull, sql, type SQL } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { markUserDeleted, requireAuth } from "../auth/plugin.js";
import { verifySecret } from "../auth/password.js";
import { db } from "../db/index.js";
import { accounts, alerts, calculatorScenarios, cardRewardProfiles, categoryRules, detectedMoveDecisions, documents, forwardingConfirmations, goalContributions, receiptItems, receipts, refundWatches, savingRuleLogs, savingRules, savingsGoals, transactionSplits, transactions, users } from "../db/schema.js";
import { cardBonuses } from "../db/schema.js";
import { isValidTimeZone, todayFor } from "../lib/userTime.js";
import { loadPeriodInfo } from "../lib/insights/load.js";
import { MAX_START_DAY, monthStartOf } from "../lib/insights/period.js";
import { isTaxTag, TAX_TAG_KEYS } from "../lib/tax.js";
import { env } from "../env.js";
import { keyedLimiter } from "../lib/clientKey.js";
import { BASE_CURRENCIES } from "../lib/currency.js";
import { gmailFilterQuery } from "../lib/institutions.js";
import { GMAIL_IMPORT_STEPS, gmailFilterXml, OUTLOOK_STEPS, outlookSenders } from "../lib/mailFilters.js";
import { userView } from "../lib/users.js";
import { billingSummary, requirePlus } from "../lib/billing/entitlements.js";
import { cancelSubscriptionNow, stripeConfigured } from "../lib/billing/stripe.js";
import { alertView } from "../lib/insights/load.js";
import { receiptDocColumns, receiptItemView, receiptView } from "../lib/receipts/db.js";
import { accountView, transactionView } from "./transactions.js";
import { toCsv } from "../lib/csv.js";
import { householdEnabled, householdView, leaveHousehold, membershipOf } from "../lib/household/db.js";
import { accountLabel } from "../lib/insights/load.js";
import { categoryLabel } from "../lib/insights/util.js";
import { num, toDbAmount, toNum } from "../lib/money.js";
import { clientCount } from "../lib/business/db.js";
import { goalAccountView, pauseRangesOf } from "../lib/toolsDb.js";
import { ruleLimits, togglePause } from "../lib/insights/savingRules.js";
import { parseSplit } from "../lib/insights/paydaySplit.js";
import { notifyPartner } from "../lib/pennyvault/db.js";
import { pushEnabled } from "../lib/push/db.js";
import { inUsBounds, PLACE_MAX, round2coord } from "../lib/insights/weather.js";
import { regionFeatures } from "../lib/region.js";

function csvReply(reply: FastifyReply, filename: string, csv: string) {
  return reply
    .header("content-type", "text/csv; charset=utf-8")
    .header("content-disposition", `attachment; filename="${filename}"`)
    .header("cache-control", "private, no-store")
    .send(csv);
}

const MINUTE = 60_000;
const deleteLimiter = keyedLimiter(5, 15 * MINUTE);
const exportLimiter = keyedLimiter(10, 60 * MINUTE);

type UserRow = typeof users.$inferSelect;

const forwardingAddress = (u: UserRow) => forwardingAddressFor(u.inboundToken, env.INBOUND_MAILBOX, env.INBOUND_DOMAIN);

async function meView(u: UserRow) {
  const exists = (q: SQL) => db.execute<{ e: boolean }>(q).then((r) => Boolean(r.rows[0]?.e));
  const [hasDocuments, hasPasswords, forwardingConfirmed] = await Promise.all([
    exists(sql`SELECT EXISTS (SELECT 1 FROM documents WHERE user_id = ${u.id}) AS e`),
    exists(sql`SELECT EXISTS (SELECT 1 FROM pdf_passwords WHERE user_id = ${u.id}) AS e`),
    exists(sql`SELECT (EXISTS (SELECT 1 FROM forwarding_confirmations WHERE user_id = ${u.id})
                    OR EXISTS (SELECT 1 FROM documents WHERE user_id = ${u.id} AND source = 'email')) AS e`),
  ]);
  const region = regionFeatures(u.baseCurrency);
  return {
    ...userView(u),
    forwardingAddress: forwardingAddress(u),
    whatsapp: {
      available: Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID),
      linkedPhone: u.whatsappPhone ?? null,
      number: env.WHATSAPP_DISPLAY_NUMBER || null,
    },
    setup: { hasDocuments, hasPasswords, forwardingConfirmed },
    llmEnabled: Boolean(env.ANTHROPIC_API_KEY),
    ...billingSummary(u),
    // bankLinking: BANK_LINKING lets this user see "Connect your bank" (lib/bank/gate.ts) and a provider is configured.
    // India users never get the US-only features (lib/region.ts), whatever the env flags say.
    features: {
      household: householdEnabled(),
      deals: env.DEALS_ENABLED && region.deals,
      savingsOffers: env.SAVINGS_OFFERS_ENABLED && region.savingsOffers, // 0028
      bankLinking: region.bankLinking && bankAllowedFor({ id: u.id, email: u.email }) && bankProvider() !== null,
      push: pushEnabled(), // 0015: VAPID keys set
      cardCatalog: region.cardCatalog,
      weatherRules: region.weatherRules,
    },
    household: await householdSummary(u.id),
    // Businesses that shared read-only access with this user (the "Viewing <business>" switcher).
    accountantClients: await clientCount(u.id),
    // 0016: place for weather saving rules.
    weatherLocation: u.weatherLat !== null && u.weatherLon !== null ? { lat: num(u.weatherLat), lon: num(u.weatherLon), place: u.weatherPlace ?? "" } : null,
    // 0017 budget month: the setting and what it resolves to now (payday may fall back to calendar).
    monthStart: monthStartOf(u.monthStartKind, u.monthStartDay),
    period: await loadPeriodInfo(u.id, u.baseCurrency, todayFor(u), u),
    // 0024 PennyVault safety settings + payday split (lines of deleted goals dropped).
    weeklyMoveCap: toNum(u.weeklyMoveCap),
    rulesPaused: u.rulesPaused,
    lowBalanceFloor: toNum(u.lowBalanceFloor),
    floorAccountId: u.floorAccountId ?? null,
    paydaySplit: await liveSplit(u),
  };
}

async function liveSplit(u: UserRow) {
  const lines = parseSplit(u.paydaySplit);
  if (!lines.length) return [];
  const own = new Set((await db.select({ id: savingsGoals.id }).from(savingsGoals).where(eq(savingsGoals.userId, u.id))).map((g) => g.id));
  return lines.filter((l) => own.has(l.goalId));
}

/**
 * 0024 safety fields of PATCH /me → columns, or an error reply code. The floor account must be
 * one of the caller's linked checking accounts (another user's / unknown → 404).
 */
async function safetyPatch(
  u: UserRow,
  b: { weeklyMoveCap?: number | null; rulesPaused?: boolean; lowBalanceFloor?: number | null; floorAccountId?: string | null },
): Promise<{ error: string; status: 400 | 404 } | Partial<typeof users.$inferInsert>> {
  const lim = ruleLimits(u.baseCurrency);
  const out: Partial<typeof users.$inferInsert> = {};
  if (b.weeklyMoveCap !== undefined) {
    if (b.weeklyMoveCap !== null && b.weeklyMoveCap > lim.weeklyCapMax) return { error: "invalid_weekly_cap", status: 400 };
    out.weeklyMoveCap = b.weeklyMoveCap ? toDbAmount(b.weeklyMoveCap) : null;
  }
  if (b.lowBalanceFloor !== undefined) {
    if (b.lowBalanceFloor !== null && b.lowBalanceFloor > lim.floorMax) return { error: "invalid_floor", status: 400 };
    out.lowBalanceFloor = b.lowBalanceFloor === null ? null : toDbAmount(b.lowBalanceFloor);
  }
  if (b.floorAccountId !== undefined) {
    if (b.floorAccountId !== null) {
      const [a] = await db
        .select({ kind: accounts.kind, subtype: accounts.subtype, connection: accounts.bankConnectionId })
        .from(accounts)
        .where(and(eq(accounts.id, b.floorAccountId), eq(accounts.userId, u.id)))
        .limit(1);
      if (!a) return { error: "not_found", status: 404 };
      if (a.kind !== "bank" || a.subtype !== "checking" || !a.connection) return { error: "invalid_floor_account", status: 400 };
    }
    out.floorAccountId = b.floorAccountId;
  }
  if (b.rulesPaused !== undefined && b.rulesPaused !== u.rulesPaused) {
    out.rulesPaused = b.rulesPaused;
    out.rulesPauseRanges = togglePause(pauseRangesOf(u.rulesPauseRanges), b.rulesPaused, todayFor(u));
  }
  return out;
}

async function householdSummary(userId: string) {
  const h = await householdView(userId);
  return h ? { id: h.id, name: h.name, memberCount: h.members.length } : null;
}

async function loadUser(id: string): Promise<UserRow | undefined> {
  const [u] = await db.select().from(users).where(and(eq(users.id, id), isNull(users.deletedAt))).limit(1);
  return u;
}

const CONFIRMATION_TTL_MS = 24 * 3_600_000;

export const GMAIL_STEPS = [
  "Open Gmail on a computer (the phone app can't set up forwarding).",
  "Click the gear icon (top right) → See all settings → the \"Forwarding and POP/IMAP\" tab.",
  "Click \"Add a forwarding address\", paste your SpendVault address, then Next → Proceed → OK.",
  "Gmail sends a confirmation code to SpendVault. It appears below within a minute — copy it.",
  "Back in Gmail, paste the code into the \"confirmation code\" box and click Verify. Leave forwarding itself turned OFF (the filter does the work).",
  "Paste the search query below into the Gmail search bar, then click the filter icon at the right end of the search bar.",
  "Click \"Create filter\", tick \"Forward it to\", choose your SpendVault address, and click \"Create filter\".",
  "Gmail only forwards new mail. For past statements, download the PDFs from Gmail and upload them on the Documents page.",
];

export async function meRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get("/me", { preHandler: requireAuth }, async (req, reply) => {
    const u = await loadUser(req.userId!);
    if (!u) return reply.code(401).send({ error: "not_authenticated" });
    return meView(u);
  });

  app.patch(
    "/me",
    {
      preHandler: requireAuth,
      schema: {
        body: z
          .object({
            displayName: z.string().trim().min(1).max(120),
            alertEmails: z.boolean(),
            deleteOriginals: z.boolean(),
            baseCurrency: z.enum(BASE_CURRENCIES),
            monthlyBudget: z.number().finite().min(0).max(1e11).nullable(),
            timezone: z.string().max(64).refine(isValidTimeZone, "unknown time zone").nullable(),
            digestWeekly: z.boolean(),
            digestMonthly: z.boolean(),
            // 0013 PennyVault weekly nudge email (opt-in)
            pennyvaultNudge: z.boolean(),
            // 0015 PennyVault web push (opt-in)
            pennyvaultPush: z.boolean(),
            // 0006 business mode
            businessMode: z.boolean(),
            businessName: z.string().trim().max(80).nullable(),
            // 0007 Better deals: hide the feature; optional US ZIP for regional offers
            dealsHidden: z.boolean(),
            dealsZip: z.string().regex(/^\d{5}$/, "5-digit ZIP").nullable(),
            // 0016 weather saving rules (US only)
            weatherLocation: z
              .object({ lat: z.number().finite().min(-90).max(90), lon: z.number().finite().min(-180).max(180), place: z.string().trim().min(1).max(PLACE_MAX) })
              .strict()
              .nullable(),
            // 0017 budget month start (lib/insights/period.ts)
            monthStart: z.discriminatedUnion("kind", [
              z.object({ kind: z.literal("calendar") }).strict(),
              z.object({ kind: z.literal("day"), day: z.number().int().min(1).max(MAX_START_DAY) }).strict(),
              z.object({ kind: z.literal("payday") }).strict(),
            ]),
            // 0024 PennyVault safety settings (ROUTES.md "Safety settings")
            weeklyMoveCap: z.number().finite().min(0).nullable(),
            rulesPaused: z.boolean(),
            lowBalanceFloor: z.number().finite().min(0).nullable(),
            floorAccountId: z.string().uuid().nullable(),
            // 0026 card utilization alert threshold (percent); null = off
            cardUtilThreshold: z.number().int().min(1).max(100).nullable(),
          })
          .partial()
          .strict(),
      },
    },
    async (req, reply) => {
      const { monthlyBudget, businessName, weatherLocation, monthStart, weeklyMoveCap, rulesPaused, lowBalanceFloor, floorAccountId, ...rest } = req.body;
      if (weatherLocation && !inUsBounds(round2coord(weatherLocation.lat), round2coord(weatherLocation.lon))) return reply.code(400).send({ error: "unsupported_location", code: "VALIDATION" });
      if (weatherLocation) {
        // Weather rules are US only (NWS): India users can't set a place (lib/region.ts).
        const cur = rest.baseCurrency ?? (await loadUser(req.userId!))?.baseCurrency;
        if (!regionFeatures(cur).weatherRules) return reply.code(400).send({ error: "unsupported_region", code: "VALIDATION" });
      }
      let safety: Partial<typeof users.$inferInsert> = {};
      if (weeklyMoveCap !== undefined || rulesPaused !== undefined || lowBalanceFloor !== undefined || floorAccountId !== undefined) {
        const cur = await loadUser(req.userId!);
        if (!cur) return reply.code(401).send({ error: "not_authenticated" });
        // Limits follow the currency this same PATCH may set.
        const res = await safetyPatch({ ...cur, baseCurrency: rest.baseCurrency ?? cur.baseCurrency, timezone: rest.timezone !== undefined ? rest.timezone : cur.timezone }, { weeklyMoveCap, rulesPaused, lowBalanceFloor, floorAccountId });
        if ("error" in res) return reply.code(res.status).send({ error: res.error, code: res.status === 404 ? "NOT_FOUND" : "VALIDATION" });
        safety = res;
      }
      const patch = {
        ...rest,
        ...safety,
        ...(weatherLocation !== undefined
          ? weatherLocation === null
            ? { weatherLat: null, weatherLon: null, weatherPlace: null }
            : { weatherLat: round2coord(weatherLocation.lat).toFixed(2), weatherLon: round2coord(weatherLocation.lon).toFixed(2), weatherPlace: weatherLocation.place }
          : {}),
        ...(monthStart !== undefined ? { monthStartKind: monthStart.kind, monthStartDay: monthStart.kind === "day" ? monthStart.day : null } : {}),
        ...(businessName !== undefined ? { businessName: businessName ? businessName : null } : {}),
        ...(monthlyBudget !== undefined ? { monthlyBudget: monthlyBudget ? toDbAmount(monthlyBudget) : null } : {}),
      };
      const [u] =
        Object.keys(patch).length > 0
          ? await db
              .update(users)
              .set(patch)
              .where(and(eq(users.id, req.userId!), isNull(users.deletedAt)))
              .returning()
          : [await loadUser(req.userId!)];
      if (!u) return reply.code(401).send({ error: "not_authenticated" });
      // 0023 partner notice (no amounts; ≤ 1 per day; never fails this request) when ALL rules get paused.
      if (safety.rulesPaused === true) void notifyPartner(u.id, "rules_paused");
      return meView(u);
    },
  );

  app.delete(
    "/me",
    { preHandler: requireAuth, schema: { body: z.object({ password: z.string().min(1).max(200) }) } },
    async (req, reply) => {
      if (!deleteLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
      const u = await loadUser(req.userId!);
      if (!u || !(await verifySecret(req.body.password, u.passwordHash))) {
        return reply.code(401).send({ error: "invalid_credentials" });
      }
      // Leave a shared household first (an empty household is deleted, ownership passes on).
      if (await membershipOf(u.id)) await leaveHousehold(u.id);
      // Stop a Plus subscription first (best effort: never blocks the deletion).
      if (u.stripeSubscriptionId && stripeConfigured()) {
        await cancelSubscriptionNow(u.stripeSubscriptionId).catch((err) => req.log.warn({ userId: u.id, err: (err as Error).message }, "stripe cancel on delete failed"));
      }
      // Revoke bank connections at the provider (Stripe FC bills per linked account); best effort.
      await revokeAllForUser(u.id, providerByName).catch((err) => req.log.warn({ userId: u.id, err: (err as Error).name }, "bank revoke on delete failed"));
      // Every user-owned table cascades from users.
      await db.delete(users).where(eq(users.id, u.id));
      markUserDeleted(u.id);
      req.log.info({ userId: u.id }, "account deleted");
      return reply.code(204).send();
    },
  );

  app.get("/me/export", { preHandler: requireAuth }, async (req, reply) => {
    if (!exportLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
    const userId = req.userId!;
    const [txns, accts, counts, alertRows, receiptRows, itemRows, extra] = await Promise.all([
      db
        .select()
        .from(transactions)
        .where(and(eq(transactions.userId, userId), isNull(transactions.supersededBy)))
        .orderBy(desc(transactions.postedOn), desc(transactions.id)),
      db.select().from(accounts).where(eq(accounts.userId, userId)),
      db.execute<{ account_id: string; n: number; last: string | null }>(sql`
        SELECT account_id, count(*)::int AS n, max(posted_on)::text AS last FROM transactions
        WHERE user_id = ${userId} AND superseded_by IS NULL AND account_id IS NOT NULL GROUP BY account_id`),
      db.select().from(alerts).where(eq(alerts.userId, userId)).orderBy(desc(alerts.createdAt)),
      db
        .select({ r: receipts, ...receiptDocColumns })
        .from(receipts)
        .innerJoin(documents, eq(documents.id, receipts.documentId))
        .where(eq(receipts.userId, userId))
        .orderBy(desc(receipts.createdAt)),
      db.select().from(receiptItems).where(eq(receiptItems.userId, userId)).orderBy(receiptItems.receiptId, receiptItems.position),
      Promise.all([
        db.select().from(transactionSplits).where(eq(transactionSplits.userId, userId)),
        db.select().from(refundWatches).where(eq(refundWatches.userId, userId)),
        db.select().from(savingsGoals).where(eq(savingsGoals.userId, userId)),
        db.select().from(goalContributions).where(eq(goalContributions.userId, userId)),
        db.select().from(categoryRules).where(eq(categoryRules.userId, userId)),
        db.select().from(calculatorScenarios).where(eq(calculatorScenarios.userId, userId)),
        db.select().from(savingRules).where(eq(savingRules.userId, userId)),
        db.select().from(savingRuleLogs).where(eq(savingRuleLogs.userId, userId)),
        db.select().from(detectedMoveDecisions).where(eq(detectedMoveDecisions.userId, userId)),
        db.select().from(cardRewardProfiles).where(eq(cardRewardProfiles.userId, userId)),
      ]),
    ]);
    const [splitRows, watchRows, goalRows, contribRows, ruleRows, scenarioRows, savingRuleRows, habitLogRows, decisionRows, rewardRows] = extra;
    const itemsBy = new Map<string, (typeof itemRows)[number][]>();
    for (const i of itemRows) itemsBy.set(i.receiptId, [...(itemsBy.get(i.receiptId) ?? []), i]);
    const receiptByTxn = new Map(receiptRows.filter((x) => x.r.transactionId).map((x) => [x.r.transactionId!, x.r.id]));
    const byAcct = new Map(counts.rows.map((r) => [r.account_id, r]));
    // 0026 card batch 2: user-entered APRs and sign-up bonus trackers.
    const bonusRows = await db.select().from(cardBonuses).where(eq(cardBonuses.userId, userId));
    reply.header("content-disposition", `attachment; filename="spendvault-export-${new Date().toISOString().slice(0, 10)}.json"`);
    return {
      transactions: txns.map((t) => transactionView(t, receiptByTxn.get(t.id) ?? null)),
      accounts: accts.map((a) => accountView(a, byAcct.get(a.id)?.n ?? 0, byAcct.get(a.id)?.last ?? null)),
      alerts: alertRows.map(alertView),
      cardAprs: accts.filter((a) => a.apr !== null).map((a) => ({ accountId: a.id, apr: num(a.apr) })),
      cardBonuses: bonusRows.map((b) => ({ accountId: b.accountId, description: b.description, spendTarget: num(b.spendTarget), startDate: b.startDate, deadline: b.deadline })),
      receipts: receiptRows.map(({ r, ...d }) => {
        const items = itemsBy.get(r.id) ?? [];
        return { ...receiptView(r, d, items.length), items: items.map(receiptItemView) };
      }),
      splits: splitRows.map((s) => ({ transactionId: s.transactionId, category: s.category, amount: num(s.amount) })),
      refunds: watchRows.map((w) => ({ id: w.id, transactionId: w.transactionId, receiptId: w.receiptId, merchant: w.merchant, amount: num(w.amount), currency: w.currency, returnedOn: w.returnedOn, refundTransactionId: w.refundTransactionId })),
      goals: goalRows.map((g) => ({
        id: g.id,
        name: g.name,
        targetAmount: num(g.targetAmount),
        targetDate: g.targetDate,
        currency: g.currency,
        account: goalAccountView(g),
        // 0024 goal kinds
        kind: g.kind,
        item: g.item ?? null,
        decideBy: g.decideBy ?? null,
        decision: g.decision ?? null,
        recurrence: g.recurrenceEvery ? { every: g.recurrenceEvery, days: g.recurrenceDays ?? null } : null,
        dueDay: g.dueDay ?? null,
        contributions: contribRows.filter((c) => c.goalId === g.id).map((c) => ({ amount: num(c.amount), contributedOn: c.contributedOn, note: c.note, source: c.source })),
      })),
      savingRules: savingRuleRows.map((r) => ({ goalId: r.goalId, kind: r.kind, match: r.match, category: r.category, minAmount: toNum(r.minAmount), amount: num(r.amount), active: r.active, startsOn: r.startsOn, maxPerDay: r.maxPerDay ?? null, condition: r.condition ?? null, threshold: toNum(r.threshold), multiplier: r.multiplier ?? null, pausedRanges: pauseRangesOf(r.pausedRanges) })),
      habitLogs: habitLogRows.map((l) => ({ ruleId: l.ruleId, date: l.loggedOn })),
      detectedMoveDecisions: decisionRows.map((d) => ({ moveId: d.moveId, goalId: d.goalId, decision: d.decision, amount: num(d.amount), transactionIds: d.transactionIds, createdAt: d.createdAt.toISOString() })),
      categoryRules: ruleRows.map((r) => ({ merchant: r.merchant, category: r.category })),
      calculatorScenarios: scenarioRows.map((r) => ({ calculator: r.calculator, inputs: r.inputs, updatedAt: r.updatedAt.toISOString() })),
      cardRewardProfiles: rewardRows.map((r) => ({ accountId: r.accountId, catalogKey: r.catalogKey, rewardUnit: r.rewardUnit, baseRate: num(r.baseRate), categoryRates: r.categoryRates, pointValueCents: num(r.pointValueCents), annualFee: toNum(r.annualFee) })),
    };
  });

  // CSV exports (spreadsheet-friendly; the JSON export above has everything, pending bank rows
  // included with `pending: true`; the CSVs carry posted rows only, 0012).
  app.get("/me/export/transactions.csv", { preHandler: requireAuth }, async (req, reply) => {
    if (!exportLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
    const userId = req.userId!;
    const [rows, accts, links] = await Promise.all([
      db
        .select()
        .from(transactions)
        .where(and(eq(transactions.userId, userId), isNull(transactions.supersededBy), eq(transactions.pending, false)))
        .orderBy(desc(transactions.postedOn), desc(transactions.id)),
      db.select().from(accounts).where(eq(accounts.userId, userId)),
      db.select({ id: receipts.id, txn: receipts.transactionId }).from(receipts).where(eq(receipts.userId, userId)),
    ]);
    const label = new Map(accts.map((a) => [a.id, accountLabel(a)]));
    const receiptOf = new Map(links.filter((l) => l.txn).map((l) => [l.txn!, l.id]));
    const csv = toCsv(
      ["date", "merchant", "description", "category", "amount", "direction", "signed_amount", "currency", "account", "source", "tags", "note", "receipt_id", "transaction_id"],
      rows.map((t) => {
        const amt = num(t.amount);
        return [t.postedOn, t.merchant, t.descriptionRaw, categoryLabel(t.category), amt, t.direction, t.direction === "debit" ? -amt : amt, t.currency,
          t.accountId ? (label.get(t.accountId) ?? "") : "", t.sourceKind, (t.tags ?? []).join(" "), t.note ?? "", receiptOf.get(t.id) ?? "", t.id];
      }),
    );
    return csvReply(reply, `spendvault-transactions-${new Date().toISOString().slice(0, 10)}.csv`, csv);
  });

  app.get("/me/export/receipt-items.csv", { preHandler: requireAuth }, async (req, reply) => {
    if (!exportLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
    const userId = req.userId!;
    const rows = await db
      .select({ i: receiptItems, r: receipts })
      .from(receiptItems)
      .innerJoin(receipts, eq(receipts.id, receiptItems.receiptId))
      .where(eq(receiptItems.userId, userId))
      .orderBy(desc(receipts.purchasedOn), receiptItems.receiptId, receiptItems.position);
    const csv = toCsv(
      ["purchase_date", "merchant", "item", "quantity", "unit_price", "line_total", "category", "receipt_total", "currency", "receipt_id", "transaction_id"],
      rows.map(({ i, r }) => [r.purchasedOn ?? "", r.merchant ?? "", i.name, toNum(i.quantity), toNum(i.unitPrice), num(i.lineTotal), categoryLabel(i.category),
        toNum(r.total), r.currency, r.id, r.transactionId ?? ""]),
    );
    return csvReply(reply, `spendvault-receipt-items-${new Date().toISOString().slice(0, 10)}.csv`, csv);
  });

  // Year-end tax export: transactions and receipt items carrying a tax tag.
  app.get(
    "/me/export/tax.csv",
    {
      // Plus (lib/plan.ts). The full JSON/CSV exports above stay free.
      preHandler: [requireAuth, requirePlus("tax_export")],
      schema: { querystring: z.object({ year: z.coerce.number().int().min(2000).max(2100), tag: z.string().max(40).optional() }) },
    },
    async (req, reply) => {
      if (!exportLimiter(req.userId!)) return reply.code(429).send({ error: "rate_limited" });
      const userId = req.userId!;
      const { year, tag } = req.query;
      if (tag && !isTaxTag(tag)) return reply.code(400).send({ error: "invalid_tag", code: "VALIDATION" });
      const tags = tag ? [tag] : [...TAX_TAG_KEYS];
      const from = `${year}-01-01`;
      const to = `${year}-12-31`;
      const tagArr = sql`ARRAY[${sql.join(tags.map((t) => sql`${t}`), sql`, `)}]::text[]`;
      const [txns, items] = await Promise.all([
        db
          .select()
          .from(transactions)
          .where(and(eq(transactions.userId, userId), isNull(transactions.supersededBy), eq(transactions.pending, false), sql`${transactions.postedOn} BETWEEN ${from}::date AND ${to}::date`, sql`${transactions.tags} && ${tagArr}`))
          .orderBy(transactions.postedOn),
        db
          .select({ i: receiptItems, r: receipts })
          .from(receiptItems)
          .innerJoin(receipts, eq(receipts.id, receiptItems.receiptId))
          .where(and(eq(receiptItems.userId, userId), isNull(receipts.duplicateOf), sql`${receipts.purchasedOn} BETWEEN ${from}::date AND ${to}::date`, sql`${receiptItems.tags} && ${tagArr}`))
          .orderBy(receipts.purchasedOn, receiptItems.position),
      ]);
      const pick = (t: string[] | null) => (t ?? []).filter(isTaxTag).join(" ");
      const csv = toCsv(
        ["type", "date", "merchant", "description", "category", "amount", "currency", "tax_tags", "note", "transaction_id", "receipt_id"],
        [
          ...txns.map((t) => ["transaction", t.postedOn, t.merchant, t.descriptionRaw, categoryLabel(t.category), t.direction === "debit" ? num(t.amount) : -num(t.amount), t.currency, pick(t.tags), t.note ?? "", t.id, ""]),
          ...items.map(({ i, r }) => ["receipt_item", r.purchasedOn ?? "", r.merchant ?? "", i.name, categoryLabel(i.category), num(i.lineTotal), r.currency, pick(i.tags), "", r.transactionId ?? "", r.id]),
        ],
      );
      return csvReply(reply, `spendvault-tax-${year}${tag ? `-${tag}` : ""}.csv`, csv);
    },
  );

  app.get("/setup/forwarding", { preHandler: requireAuth }, async (req, reply) => {
    const u = await loadUser(req.userId!);
    if (!u) return reply.code(401).send({ error: "not_authenticated" });
    const rows = await db
      .select()
      .from(forwardingConfirmations)
      // A confirm code is only useful for a day; older ones are hidden (kept for `forwardingConfirmed`).
      .where(and(eq(forwardingConfirmations.userId, u.id), gt(forwardingConfirmations.createdAt, new Date(Date.now() - CONFIRMATION_TTL_MS))))
      .orderBy(desc(forwardingConfirmations.createdAt))
      .limit(5);
    return {
      address: forwardingAddress(u),
      gmailFilterQuery: gmailFilterQuery(),
      gmailSteps: GMAIL_STEPS,
      gmailImportSteps: GMAIL_IMPORT_STEPS,
      outlook: { steps: OUTLOOK_STEPS, senders: outlookSenders() },
      confirmations: rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        forwardFrom: r.forwardFrom,
        code: r.code,
        confirmUrl: r.confirmUrl,
        createdAt: r.createdAt.toISOString(),
        expiresAt: new Date(r.createdAt.getTime() + CONFIRMATION_TTL_MS).toISOString(),
      })),
    };
  });

  // Gmail's filter import file, pre-filled with every known sender and the user's own address.
  app.get("/setup/gmail-filter.xml", { preHandler: requireAuth }, async (req, reply) => {
    const u = await loadUser(req.userId!);
    if (!u) return reply.code(401).send({ error: "not_authenticated" });
    return reply
      .header("content-type", "application/xml; charset=utf-8")
      .header("content-disposition", 'attachment; filename="mailFilters.xml"')
      .header("cache-control", "private, no-store")
      .send(gmailFilterXml(forwardingAddress(u)));
  });
}

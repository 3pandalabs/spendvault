// 0011 saving rules (PennyVault stage 1). SpendVault never moves money: rules
// keep a tally owed to a goal; settle records what the user says they moved.
// Every query is scoped to the caller; anything else is a 404. Free feature.
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { db } from "../db/index.js";
import { savingRules, savingsGoals } from "../db/schema.js";
import { isSpendCategory } from "../lib/insights/util.js";
import { isCategory } from "../lib/categories.js";
import { invalid, notFound } from "../lib/errors.js";
import { MAX_SAVING_RULES, PAYDAY_DEFAULT_MIN, PAYDAY_MAX_PCT, PER_PURCHASE_MAX } from "../lib/insights/savingRules.js";
import { toDbAmount, toNum } from "../lib/money.js";
import { loadSavingRuleHits, loadSavingRules, settleSavingRules, userBasicsRow } from "../lib/toolsDb.js";
import { addDays, daysBetween } from "../lib/insights/util.js";
import { todayFor } from "../lib/userTime.js";

const UUID = z.string().uuid();
const amountNum = z.number().finite().min(0).max(1e9);
const matchText = z.string().trim().max(60);
/** GET /saving-rules/hits window: default 90 days back from `to`, at most 400. */
const HITS_DEFAULT_DAYS = 90;
const HITS_MAX_DAYS = 400;

async function basics(userId: string) {
  const u = await userBasicsRow(userId);
  if (!u) throw notFound();
  return { currency: u.baseCurrency, today: todayFor(u) };
}

type RuleShape = { kind: string; match: string | null; category: string | null; amount: number };

/** Kind-specific checks shared by create and patch (after merging the patch). */
function checkRule(r: RuleShape) {
  if (r.category !== null && (!isCategory(r.category) || !isSpendCategory(r.category))) throw invalid("invalid_rule_category");
  if (r.kind === "per_purchase") {
    if (!r.match && !r.category) throw invalid("match_or_category_required");
    if (!(r.amount > 0 && r.amount <= PER_PURCHASE_MAX)) throw invalid("invalid_amount");
  } else if (!(r.amount >= 1 && r.amount <= PAYDAY_MAX_PCT)) {
    throw invalid("invalid_amount");
  }
}

export async function savingRuleRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  const view = async (userId: string) => {
    const { currency, today } = await basics(userId);
    return loadSavingRules(userId, currency, today);
  };

  app.get("/saving-rules", { preHandler: requireAuth }, async (req) => view(req.userId!));

  app.post(
    "/saving-rules",
    {
      preHandler: requireAuth,
      schema: {
        body: z
          .object({
            goalId: UUID,
            kind: z.enum(["per_purchase", "payday"]),
            match: matchText.nullable().optional(),
            category: z.string().max(40).nullable().optional(),
            minAmount: amountNum.nullable().optional(),
            amount: z.number().finite(),
          })
          .strict(),
      },
    },
    async (req, reply) => {
      const userId = req.userId!;
      const { today } = await basics(userId);
      const b = req.body;
      const [g] = await db.select({ id: savingsGoals.id }).from(savingsGoals).where(and(eq(savingsGoals.id, b.goalId), eq(savingsGoals.userId, userId))).limit(1);
      if (!g) throw notFound();
      const match = b.kind === "per_purchase" ? b.match || null : null;
      const category = b.kind === "per_purchase" ? (b.category ?? null) : null;
      checkRule({ kind: b.kind, match, category, amount: b.amount });
      const minAmount = b.minAmount ?? (b.kind === "payday" ? PAYDAY_DEFAULT_MIN : null);
      const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(savingRules).where(eq(savingRules.userId, userId));
      if ((count?.n ?? 0) >= MAX_SAVING_RULES) throw invalid("too_many_rules");
      await db.insert(savingRules).values({
        userId,
        goalId: g.id,
        kind: b.kind,
        match,
        category,
        minAmount: minAmount === null ? null : toDbAmount(minAmount),
        amount: toDbAmount(b.amount),
        startsOn: today,
      });
      return reply.code(201).send(await view(userId));
    },
  );

  app.patch(
    "/saving-rules/:id",
    {
      preHandler: requireAuth,
      schema: {
        params: z.object({ id: UUID }),
        body: z
          .object({
            active: z.boolean().optional(),
            amount: z.number().finite().optional(),
            minAmount: amountNum.nullable().optional(),
            match: matchText.nullable().optional(),
            category: z.string().max(40).nullable().optional(),
          })
          .strict(),
      },
    },
    async (req) => {
      const userId = req.userId!;
      const [r] = await db.select().from(savingRules).where(and(eq(savingRules.id, req.params.id), eq(savingRules.userId, userId))).limit(1);
      if (!r) throw notFound();
      const b = req.body;
      const perPurchase = r.kind === "per_purchase";
      const merged = {
        kind: r.kind,
        match: perPurchase ? (b.match !== undefined ? b.match || null : r.match) : null,
        category: perPurchase ? (b.category !== undefined ? b.category : r.category) : null,
        amount: b.amount ?? toNum(r.amount) ?? 0,
      };
      checkRule(merged);
      const minAmount = b.minAmount !== undefined ? (b.minAmount ?? (perPurchase ? null : PAYDAY_DEFAULT_MIN)) : undefined;
      await db
        .update(savingRules)
        .set({
          ...(b.active !== undefined ? { active: b.active } : {}),
          ...(b.amount !== undefined ? { amount: toDbAmount(b.amount) } : {}),
          ...(minAmount !== undefined ? { minAmount: minAmount === null ? null : toDbAmount(minAmount) } : {}),
          match: merged.match,
          category: merged.category,
        })
        .where(and(eq(savingRules.id, r.id), eq(savingRules.userId, userId)));
      return view(userId);
    },
  );

  app.delete("/saving-rules/:id", { preHandler: requireAuth, schema: { params: z.object({ id: UUID }) } }, async (req, reply) => {
    const del = await db.delete(savingRules).where(and(eq(savingRules.id, req.params.id), eq(savingRules.userId, req.userId!))).returning({ id: savingRules.id });
    if (!del.length) throw notFound();
    return reply.code(204).send();
  });

  const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  app.get(
    "/saving-rules/hits",
    { preHandler: requireAuth, schema: { querystring: z.object({ from: ymd.optional(), to: ymd.optional() }).strict() } },
    async (req) => {
      const userId = req.userId!;
      const { currency, today } = await basics(userId);
      const to = req.query.to ?? today;
      const from = req.query.from ?? addDays(to, -HITS_DEFAULT_DAYS);
      if (from > to || daysBetween(from, to) > HITS_MAX_DAYS) throw invalid("invalid_range");
      return loadSavingRuleHits(userId, currency, today, from, to);
    },
  );

  app.post("/saving-rules/settle", { preHandler: requireAuth, schema: { body: z.object({ goalId: UUID }).strict() } }, async (req) => {
    const userId = req.userId!;
    const { currency, today } = await basics(userId);
    const owed = await settleSavingRules(userId, req.body.goalId, currency, today);
    if (owed === null) throw notFound();
    if (owed <= 0) throw invalid("nothing_owed");
    // Ids only: never the amount.
    req.log.info({ userId, goalId: req.body.goalId }, "saving rules settled");
    return loadSavingRules(userId, currency, today);
  });
}

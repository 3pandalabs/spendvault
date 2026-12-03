// 0011 + 0013 saving rules (PennyVault). SpendVault never moves money: rules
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
import {
  BASELINE_MAX,
  CHALLENGE_STEP_MAX,
  MAX_SAVING_RULES,
  PAYDAY_DEFAULT_MIN,
  PAYDAY_MAX_PCT,
  PER_PURCHASE_MAX,
  PERCENT_PURCHASE_MAX,
  PERCENT_PURCHASE_MIN,
  REFUND_MAX_PCT,
  ROUND_TO,
  SAVING_RULE_KINDS,
  SCHEDULE_CADENCES,
  SCHEDULE_MAX,
  SPEND_LESS_CADENCES,
  SUBSCRIPTION_AMOUNT_MAX,
  type RuleCadence,
  type SavingRuleKind,
} from "../lib/insights/savingRules.js";
import { toDbAmount, toNum } from "../lib/money.js";
import { detectSubscriptionFor, loadSavingRuleHits, loadSavingRules, settleSavingRules, useStreakFreeze, userBasicsRow } from "../lib/toolsDb.js";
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

/** A rule's stored fields (what a kind doesn't use is null / false / 0). */
type RuleShape = {
  kind: SavingRuleKind;
  match: string | null;
  category: string | null;
  minAmount: number | null;
  amount: number | null; // null = not given (a default may apply)
  cadence: string | null;
  roundTo: number | null;
  reverse: boolean;
  baseline: number | null;
};

const USES_MATCH: ReadonlySet<SavingRuleKind> = new Set(["per_purchase", "percent_of_purchase", "spend_less", "cancelled_subscription"]);
const USES_CATEGORY: ReadonlySet<SavingRuleKind> = new Set(["per_purchase", "percent_of_purchase", "spend_less"]);
const USES_MIN: ReadonlySet<SavingRuleKind> = new Set(["per_purchase", "percent_of_purchase", "payday", "refund"]);

/** Keep only the fields the kind uses; apply defaults. */
function normalize(r: RuleShape): RuleShape {
  const k = r.kind;
  return {
    kind: k,
    match: USES_MATCH.has(k) ? r.match || null : null,
    category: USES_CATEGORY.has(k) ? r.category || null : null,
    minAmount: USES_MIN.has(k) ? (r.minAmount ?? (k === "payday" ? PAYDAY_DEFAULT_MIN : null)) : null,
    amount: k === "round_up" || k === "spend_less" ? 0 : k === "challenge_52" ? (r.amount ?? 1) : r.amount,
    cadence: k === "schedule" || k === "spend_less" ? r.cadence : null,
    roundTo: k === "round_up" ? r.roundTo : null,
    reverse: k === "challenge_52" ? r.reverse : false,
    baseline: k === "spend_less" ? r.baseline : null,
  };
}

const inRange = (n: number | null, lo: number, hi: number, loInclusive = true) => n !== null && (loInclusive ? n >= lo : n > lo) && n <= hi;

/** Kind-specific checks shared by create and patch (after normalizing the merged rule). */
function checkRule(r: RuleShape) {
  if (r.category !== null && (!isCategory(r.category) || !isSpendCategory(r.category))) throw invalid("invalid_rule_category");
  switch (r.kind) {
    case "per_purchase":
      if (!r.match && !r.category) throw invalid("match_or_category_required");
      if (!inRange(r.amount, 0, PER_PURCHASE_MAX, false)) throw invalid("invalid_amount");
      return;
    case "percent_of_purchase":
      if (!r.match && !r.category) throw invalid("match_or_category_required");
      if (!inRange(r.amount, PERCENT_PURCHASE_MIN, PERCENT_PURCHASE_MAX)) throw invalid("invalid_amount");
      return;
    case "payday":
      if (!inRange(r.amount, 1, PAYDAY_MAX_PCT)) throw invalid("invalid_amount");
      return;
    case "refund":
      if (!inRange(r.amount, 1, REFUND_MAX_PCT)) throw invalid("invalid_amount");
      return;
    case "schedule":
      if (!SCHEDULE_CADENCES.includes(r.cadence as RuleCadence)) throw invalid("invalid_cadence");
      if (!inRange(r.amount, 0, SCHEDULE_MAX, false)) throw invalid("invalid_amount");
      return;
    case "round_up":
      if (!(ROUND_TO as readonly number[]).includes(r.roundTo ?? -1)) throw invalid("invalid_round_to");
      return;
    case "challenge_52":
      if (!inRange(r.amount, 0, CHALLENGE_STEP_MAX, false)) throw invalid("invalid_amount");
      return;
    case "spend_less":
      if (!r.match && !r.category) throw invalid("match_or_category_required");
      if (!SPEND_LESS_CADENCES.includes(r.cadence as RuleCadence)) throw invalid("invalid_cadence");
      if (r.baseline !== null && !inRange(r.baseline, 0, BASELINE_MAX)) throw invalid("invalid_baseline");
      return;
    case "cancelled_subscription":
      if (!r.match) throw invalid("match_required");
      if (r.amount !== null && !inRange(r.amount, 0, SUBSCRIPTION_AMOUNT_MAX, false)) throw invalid("invalid_amount");
      return;
  }
}

/** cancelled_subscription: the subscription must be detected; its monthly amount is the default. */
async function resolveSubscription(userId: string, currency: string, today: string, r: RuleShape): Promise<RuleShape> {
  const sub = await detectSubscriptionFor(userId, currency, today, r.match!);
  if (!sub) throw invalid("subscription_not_found");
  const amount = r.amount ?? sub.monthlyAmount;
  if (!inRange(amount, 0, SUBSCRIPTION_AMOUNT_MAX, false)) throw invalid("invalid_amount");
  return { ...r, amount };
}

const dbFields = (r: RuleShape) => ({
  match: r.match,
  category: r.category,
  minAmount: r.minAmount === null ? null : toDbAmount(r.minAmount),
  amount: toDbAmount(r.amount ?? 0),
  cadence: r.cadence,
  roundTo: r.roundTo,
  reverse: r.reverse,
  baseline: r.baseline === null ? null : toDbAmount(r.baseline),
});

const optionalFields = {
  match: matchText.nullable().optional(),
  category: z.string().max(40).nullable().optional(),
  minAmount: amountNum.nullable().optional(),
  amount: z.number().finite().optional(),
  cadence: z.string().max(10).nullable().optional(),
  roundTo: z.number().finite().nullable().optional(),
  reverse: z.boolean().optional(),
  baseline: z.number().finite().nullable().optional(),
};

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
      schema: { body: z.object({ goalId: UUID, kind: z.enum(SAVING_RULE_KINDS), ...optionalFields }).strict() },
    },
    async (req, reply) => {
      const userId = req.userId!;
      const { currency, today } = await basics(userId);
      const b = req.body;
      const [g] = await db.select({ id: savingsGoals.id }).from(savingsGoals).where(and(eq(savingsGoals.id, b.goalId), eq(savingsGoals.userId, userId))).limit(1);
      if (!g) throw notFound();
      let rule = normalize({
        kind: b.kind,
        match: b.match ?? null,
        category: b.category ?? null,
        minAmount: b.minAmount ?? null,
        amount: b.amount ?? null,
        cadence: b.cadence ?? null,
        roundTo: b.roundTo ?? null,
        reverse: b.reverse ?? false,
        baseline: b.baseline ?? null,
      });
      if (rule.amount === null && b.kind !== "cancelled_subscription") throw invalid("invalid_amount");
      checkRule(rule);
      const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(savingRules).where(eq(savingRules.userId, userId));
      if ((count?.n ?? 0) >= MAX_SAVING_RULES) throw invalid("too_many_rules");
      if (rule.kind === "cancelled_subscription") rule = await resolveSubscription(userId, currency, today, rule);
      await db.insert(savingRules).values({ userId, goalId: g.id, kind: rule.kind, ...dbFields(rule), startsOn: today });
      return reply.code(201).send(await view(userId));
    },
  );

  app.patch(
    "/saving-rules/:id",
    {
      preHandler: requireAuth,
      schema: { params: z.object({ id: UUID }), body: z.object({ active: z.boolean().optional(), ...optionalFields }).strict() },
    },
    async (req) => {
      const userId = req.userId!;
      const { currency, today } = await basics(userId);
      const [r] = await db.select().from(savingRules).where(and(eq(savingRules.id, req.params.id), eq(savingRules.userId, userId))).limit(1);
      if (!r) throw notFound();
      const b = req.body;
      const kind = r.kind as SavingRuleKind;
      const pick = <T,>(v: T | undefined, cur: T): T => (v !== undefined ? v : cur);
      let merged = normalize({
        kind,
        match: pick(b.match, r.match),
        category: pick(b.category, r.category),
        // An explicit null falls back to the kind's default minimum (payday 200).
        minAmount: pick(b.minAmount, toNum(r.minAmount)),
        amount: pick(b.amount, toNum(r.amount)),
        cadence: pick(b.cadence, r.cadence),
        roundTo: pick(b.roundTo, r.roundTo),
        reverse: pick(b.reverse, r.reverse),
        baseline: pick(b.baseline, toNum(r.baseline)),
      });
      checkRule(merged);
      if (kind === "cancelled_subscription" && b.match !== undefined && merged.match !== r.match) merged = await resolveSubscription(userId, currency, today, merged);
      await db
        .update(savingRules)
        .set({ ...(b.active !== undefined ? { active: b.active } : {}), ...dbFields(merged) })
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

  // 0013: one streak freeze per calendar month.
  app.post("/saving-rules/streak/freeze", { preHandler: requireAuth }, async (req) => {
    const userId = req.userId!;
    const { currency, today } = await basics(userId);
    const err = await useStreakFreeze(userId, currency, today);
    if (err) throw invalid(err);
    req.log.info({ userId }, "streak freeze used");
    return loadSavingRules(userId, currency, today);
  });
}

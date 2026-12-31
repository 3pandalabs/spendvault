// 0011 + 0013 saving rules (PennyVault). SpendVault never moves money: rules
// keep a tally owed to a goal; settle records what the user says they moved.
// Every query is scoped to the caller; anything else is a 404. Free feature.
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { db } from "../db/index.js";
import { savingRules, savingsGoals, users } from "../db/schema.js";
import { TEMP_CONDITIONS, THRESHOLD_MAX_F, THRESHOLD_MIN_F, WEATHER_CONDITIONS, type WeatherCondition } from "../lib/insights/weather.js";
import { isSpendCategory } from "../lib/insights/util.js";
import { isCategory } from "../lib/categories.js";
import { DomainError, invalid, notFound } from "../lib/errors.js";
import {
  HABIT_DEFAULT_PER_DAY,
  HABIT_MAX_PER_DAY,
  MAX_SAVING_RULES,
  MULTIPLIER_MAX,
  MULTIPLIER_MIN,
  PAYDAY_MAX_PCT,
  PERCENT_PURCHASE_MAX,
  PERCENT_PURCHASE_MIN,
  REFUND_MAX_PCT,
  ruleLimits,
  SAVING_RULE_KINDS,
  SCHEDULE_CADENCES,
  SPEND_LESS_CADENCES,
  togglePause,
  type RuleCadence,
  type RuleLimits,
  type SavingRuleKind,
} from "../lib/insights/savingRules.js";
import { toDbAmount, toNum } from "../lib/money.js";
import {
  addHabitLog,
  decideDetectedMove,
  deleteHabitLog,
  detectSubscriptionFor,
  loadDetectedMoves,
  loadPaydayView,
  loadSavingRuleHits,
  loadSavingRules,
  pauseRangesOf,
  settleSavingRules,
  useStreakFreeze,
  userBasicsRow,
} from "../lib/toolsDb.js";
import { addDays, daysBetween } from "../lib/insights/util.js";
import { notifyPartner } from "../lib/pennyvault/db.js";
import { checkSplit, MAX_SPLIT_LINES } from "../lib/insights/paydaySplit.js";
import { todayFor } from "../lib/userTime.js";
import { regionFeatures } from "../lib/region.js";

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
  multiplier: number | null; // 0024 round_up (default 1)
  reverse: boolean;
  baseline: number | null;
  maxPerDay: number | null;
  condition: string | null; // 0016 weather
  threshold: number | null; // 0016 weather temp, °F
};

const USES_MATCH: ReadonlySet<SavingRuleKind> = new Set(["per_purchase", "percent_of_purchase", "spend_less", "cancelled_subscription"]);
const USES_CATEGORY: ReadonlySet<SavingRuleKind> = new Set(["per_purchase", "percent_of_purchase", "spend_less"]);
const USES_MIN: ReadonlySet<SavingRuleKind> = new Set(["per_purchase", "percent_of_purchase", "payday", "refund"]);

/** Keep only the fields the kind uses; apply defaults (per-currency payday minimum). */
function normalize(r: RuleShape, lim: RuleLimits): RuleShape {
  const k = r.kind;
  return {
    kind: k,
    match: USES_MATCH.has(k) ? r.match || null : null,
    category: USES_CATEGORY.has(k) ? r.category || null : null,
    minAmount: USES_MIN.has(k) ? (r.minAmount ?? (k === "payday" ? lim.paydayDefaultMin : null)) : null,
    amount: k === "round_up" || k === "spend_less" ? 0 : k === "challenge_52" ? (r.amount ?? 1) : k === "challenge_365" ? (r.amount ?? lim.challenge365DefaultStep) : r.amount,
    cadence: k === "schedule" || k === "spend_less" ? r.cadence : null,
    roundTo: k === "round_up" ? r.roundTo : null,
    multiplier: k === "round_up" ? (r.multiplier ?? 1) : null,
    reverse: k === "challenge_52" || k === "challenge_365" ? r.reverse : false,
    baseline: k === "spend_less" ? r.baseline : null,
    maxPerDay: k === "habit" ? (r.maxPerDay ?? HABIT_DEFAULT_PER_DAY) : null,
    condition: k === "weather" ? r.condition : null,
    threshold: k === "weather" && TEMP_CONDITIONS.has(r.condition as WeatherCondition) ? r.threshold : null,
  };
}

const inRange = (n: number | null, lo: number, hi: number, loInclusive = true) => n !== null && (loInclusive ? n >= lo : n > lo) && n <= hi;

/**
 * Kind-specific checks shared by create and patch (after normalizing the merged rule).
 * `keptRoundTo` = a stored roundTo the PATCH didn't send (kept even if the currency changed).
 */
function checkRule(r: RuleShape, lim: RuleLimits, keptRoundTo: number | null = null) {
  if (r.category !== null && (!isCategory(r.category) || !isSpendCategory(r.category))) throw invalid("invalid_rule_category");
  switch (r.kind) {
    case "per_purchase":
      if (!r.match && !r.category) throw invalid("match_or_category_required");
      if (!inRange(r.amount, 0, lim.perPurchaseMax, false)) throw invalid("invalid_amount");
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
      if (!inRange(r.amount, 0, lim.scheduleMax, false)) throw invalid("invalid_amount");
      return;
    case "round_up":
      if (r.roundTo === null || (r.roundTo !== keptRoundTo && !lim.roundTo.includes(r.roundTo))) throw invalid("invalid_round_to");
      if (!Number.isInteger(r.multiplier) || !inRange(r.multiplier, MULTIPLIER_MIN, MULTIPLIER_MAX)) throw invalid("invalid_multiplier");
      return;
    case "challenge_52":
      if (!inRange(r.amount, 0, lim.challengeStepMax, false)) throw invalid("invalid_amount");
      return;
    case "challenge_365":
      if (!inRange(r.amount, 0, lim.challenge365StepMax, false)) throw invalid("invalid_amount");
      return;
    case "spend_less":
      if (!r.match && !r.category) throw invalid("match_or_category_required");
      if (!SPEND_LESS_CADENCES.includes(r.cadence as RuleCadence)) throw invalid("invalid_cadence");
      if (r.baseline !== null && !inRange(r.baseline, 0, lim.baselineMax)) throw invalid("invalid_baseline");
      return;
    case "cancelled_subscription":
      if (!r.match) throw invalid("match_required");
      if (r.amount !== null && !inRange(r.amount, 0, lim.subscriptionMax, false)) throw invalid("invalid_amount");
      return;
    case "habit":
      if (!inRange(r.amount, 0, lim.habitMax, false)) throw invalid("invalid_amount");
      if (!Number.isInteger(r.maxPerDay) || !inRange(r.maxPerDay, 1, HABIT_MAX_PER_DAY)) throw invalid("invalid_max_per_day");
      return;
    case "weather":
      if (!(WEATHER_CONDITIONS as readonly string[]).includes(r.condition ?? "")) throw invalid("invalid_condition");
      if (TEMP_CONDITIONS.has(r.condition as WeatherCondition) && !inRange(r.threshold, THRESHOLD_MIN_F, THRESHOLD_MAX_F)) throw invalid("invalid_threshold");
      if (!inRange(r.amount, 0, lim.weatherMax, false)) throw invalid("invalid_amount");
      return;
  }
}

/** cancelled_subscription: the subscription must be detected; its monthly amount is the default. */
async function resolveSubscription(userId: string, currency: string, today: string, r: RuleShape): Promise<RuleShape> {
  const sub = await detectSubscriptionFor(userId, currency, today, r.match!);
  if (!sub) throw invalid("subscription_not_found");
  const amount = r.amount ?? sub.monthlyAmount;
  if (!inRange(amount, 0, ruleLimits(currency).subscriptionMax, false)) throw invalid("invalid_amount");
  return { ...r, amount };
}

const dbFields = (r: RuleShape) => ({
  match: r.match,
  category: r.category,
  minAmount: r.minAmount === null ? null : toDbAmount(r.minAmount),
  amount: toDbAmount(r.amount ?? 0),
  cadence: r.cadence,
  roundTo: r.roundTo,
  multiplier: r.multiplier,
  reverse: r.reverse,
  baseline: r.baseline === null ? null : toDbAmount(r.baseline),
  maxPerDay: r.maxPerDay,
  condition: r.condition,
  threshold: r.threshold === null ? null : String(r.threshold),
});

const optionalFields = {
  maxPerDay: z.number().finite().optional(),
  match: matchText.nullable().optional(),
  category: z.string().max(40).nullable().optional(),
  minAmount: amountNum.nullable().optional(),
  amount: z.number().finite().optional(),
  cadence: z.string().max(10).nullable().optional(),
  roundTo: z.number().finite().nullable().optional(),
  multiplier: z.number().finite().nullable().optional(),
  reverse: z.boolean().optional(),
  baseline: z.number().finite().nullable().optional(),
  condition: z.string().max(20).nullable().optional(),
  threshold: z.number().finite().nullable().optional(),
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
      const lim = ruleLimits(currency);
      let rule = normalize(
        {
          kind: b.kind,
          match: b.match ?? null,
          category: b.category ?? null,
          minAmount: b.minAmount ?? null,
          amount: b.amount ?? null,
          cadence: b.cadence ?? null,
          roundTo: b.roundTo ?? null,
          multiplier: b.multiplier ?? null,
          reverse: b.reverse ?? false,
          baseline: b.baseline ?? null,
          maxPerDay: b.maxPerDay ?? null,
          condition: b.condition ?? null,
          threshold: b.threshold ?? null,
        },
        lim,
      );
      if (rule.amount === null && b.kind !== "cancelled_subscription") throw invalid("invalid_amount");
      checkRule(rule, lim);
      const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(savingRules).where(eq(savingRules.userId, userId));
      if ((count?.n ?? 0) >= MAX_SAVING_RULES) throw invalid("too_many_rules");
      if (rule.kind === "weather") {
        // NWS data is US only (lib/region.ts).
        if (!regionFeatures(currency).weatherRules) throw invalid("unsupported_region");
        const [u] = await db.select({ lat: users.weatherLat, lon: users.weatherLon }).from(users).where(eq(users.id, userId)).limit(1);
        if (!u || u.lat === null || u.lon === null) throw invalid("location_required");
      }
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
      const lim = ruleLimits(currency);
      let merged = normalize(
        {
          kind,
          match: pick(b.match, r.match),
          category: pick(b.category, r.category),
          // An explicit null falls back to the kind's default minimum (payday: per currency).
          minAmount: pick(b.minAmount, toNum(r.minAmount)),
          amount: pick(b.amount, toNum(r.amount)),
          cadence: pick(b.cadence, r.cadence),
          roundTo: pick(b.roundTo, r.roundTo),
          multiplier: pick(b.multiplier, r.multiplier),
          reverse: pick(b.reverse, r.reverse),
          baseline: pick(b.baseline, toNum(r.baseline)),
          maxPerDay: pick(b.maxPerDay, r.maxPerDay),
          condition: pick(b.condition, r.condition),
          threshold: pick(b.threshold, toNum(r.threshold)),
        },
        lim,
      );
      checkRule(merged, lim, b.roundTo === undefined ? r.roundTo : null);
      if (kind === "cancelled_subscription" && b.match !== undefined && merged.match !== r.match) merged = await resolveSubscription(userId, currency, today, merged);
      // 0024: pausing opens a pause range from today; resuming closes it yesterday.
      const pause = b.active !== undefined && b.active !== r.active ? { active: b.active, pausedRanges: togglePause(pauseRangesOf(r.pausedRanges), !b.active, today) } : {};
      await db
        .update(savingRules)
        .set({ ...pause, ...dbFields(merged) })
        .where(and(eq(savingRules.id, r.id), eq(savingRules.userId, userId)));
      // 0023: tell the accountability partner (no amounts; ≤ 1 per day; never fails this request).
      if (b.active === false && r.active) void notifyPartner(userId, "rules_paused");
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

  app.post("/saving-rules/settle", { preHandler: requireAuth, schema: { body: z.object({ goalId: UUID, toGoalId: UUID.optional() }).strict() } }, async (req) => {
    const userId = req.userId!;
    const { goalId, toGoalId } = req.body;
    // 0027: settle the source goal's owed but credit another goal.
    if (toGoalId !== undefined && toGoalId === goalId) throw invalid("same_goal");
    const { currency, today } = await basics(userId);
    const owed = await settleSavingRules(userId, goalId, currency, today, toGoalId ?? null);
    if (owed === null) throw notFound();
    if (owed === "currency_mismatch") throw invalid("currency_mismatch");
    if (owed <= 0) throw invalid("nothing_owed");
    // Ids only: never the amount.
    req.log.info(toGoalId ? { userId, goalId, toGoalId } : { userId, goalId }, "saving rules settled");
    return loadSavingRules(userId, currency, today);
  });

  // 0014: habit rules, one log per "I did it" tap (capped per day; the rule row is locked).
  app.post(
    "/saving-rules/:id/log",
    { preHandler: requireAuth, schema: { params: z.object({ id: UUID }), body: z.object({ date: ymd.optional() }).strict().nullish() } },
    async (req, reply) => {
      const userId = req.userId!;
      const { currency, today } = await basics(userId);
      const res = await addHabitLog(userId, req.params.id, req.body?.date ?? null, today);
      if ("error" in res) {
        if (res.error === "not_found") throw notFound();
        throw invalid(res.error);
      }
      req.log.info({ userId, ruleId: req.params.id }, "habit logged");
      return reply.code(201).send({ log: res.log, ...(await loadSavingRules(userId, currency, today)) });
    },
  );

  app.delete(
    "/saving-rules/:id/log/:logId",
    { preHandler: requireAuth, schema: { params: z.object({ id: UUID, logId: UUID }) } },
    async (req, reply) => {
      if (!(await deleteHabitLog(req.userId!, req.params.id, req.params.logId))) throw notFound();
      return reply.code(204).send();
    },
  );

  // 0014: detected moves. Read-only detection; a move is recorded only on confirm. Never moves money.
  app.get("/saving-rules/detected-moves", { preHandler: requireAuth }, async (req) => {
    const userId = req.userId!;
    const { currency, today } = await basics(userId);
    return { currency, items: await loadDetectedMoves(userId, currency, today) };
  });

  const moveParams = z.object({ moveId: z.string().regex(/^[0-9a-f]{24}$/) });
  const decide = (decision: "confirmed" | "dismissed") => async (userId: string, moveId: string) => {
    const { currency, today } = await basics(userId);
    const err = await decideDetectedMove(userId, moveId, decision, currency, today);
    if (err === "not_found") throw notFound();
    if (err === "already_decided") throw new DomainError("CONFLICT", "already_decided");
    return { currency, today };
  };

  app.post("/saving-rules/detected-moves/:moveId/confirm", { preHandler: requireAuth, schema: { params: moveParams } }, async (req) => {
    const userId = req.userId!;
    const { currency, today } = await decide("confirmed")(userId, req.params.moveId);
    // Ids only: never the amount.
    req.log.info({ userId, moveId: req.params.moveId }, "detected move confirmed");
    return loadSavingRules(userId, currency, today);
  });

  app.post("/saving-rules/detected-moves/:moveId/dismiss", { preHandler: requireAuth, schema: { params: moveParams } }, async (req, reply) => {
    await decide("dismissed")(req.userId!, req.params.moveId);
    req.log.info({ userId: req.userId!, moveId: req.params.moveId }, "detected move dismissed");
    return reply.code(204).send();
  });

  // 0024 payday split: the user's own plan (pct or amount per goal); the payday is detected, never moved.
  app.get("/saving-rules/payday", { preHandler: requireAuth }, async (req) => {
    const userId = req.userId!;
    const { currency, today } = await basics(userId);
    return loadPaydayView(userId, currency, today);
  });

  const splitLine = z.object({ goalId: UUID, pct: z.number().finite().nullable().optional(), amount: z.number().finite().nullable().optional() }).strict();
  app.put(
    "/saving-rules/payday-split",
    { preHandler: requireAuth, schema: { body: z.object({ lines: z.array(splitLine).max(MAX_SPLIT_LINES) }).strict() } },
    async (req) => {
      const userId = req.userId!;
      const { currency, today } = await basics(userId);
      const lines = req.body.lines.map((l) => ({ goalId: l.goalId, pct: l.pct ?? null, amount: l.amount ?? null }));
      const err = checkSplit(lines, currency);
      if (err) throw invalid(err);
      if (lines.length) {
        const own = await db.select({ id: savingsGoals.id }).from(savingsGoals).where(eq(savingsGoals.userId, userId));
        const ids = new Set(own.map((g) => g.id));
        if (lines.some((l) => !ids.has(l.goalId))) throw notFound();
      }
      await db.update(users).set({ paydaySplit: lines }).where(eq(users.id, userId));
      req.log.info({ userId, lines: lines.length }, "payday split saved");
      return loadPaydayView(userId, currency, today);
    },
  );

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

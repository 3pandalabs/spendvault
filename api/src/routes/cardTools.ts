// Card batch 2 (0026): closing dates + utilization + interest (free), APR entry (free),
// fees per card (Plus card_history), balance-transfer calculator (free, pure), sign-up
// bonus tracker (Plus signup_bonus). Every read/write is scoped to the caller; another
// user's account → 404. Logs nothing financial.
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { db } from "../db/index.js";
import { accounts, cardBonuses, users } from "../db/schema.js";
import { requirePlus } from "../lib/billing/entitlements.js";
import { loadCardBonuses, loadCardFees, loadCardsOverview, ownCard } from "../lib/cardsDb.js";
import { invalid, notFound } from "../lib/errors.js";
import { balanceTransfer } from "../lib/insights/balanceTransfer.js";
import { addDays, daysBetween } from "../lib/insights/util.js";
import { toDbAmount } from "../lib/money.js";
import { todayFor } from "../lib/userTime.js";

const UUID = z.string().uuid();
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const APR = z.number().finite().min(0).max(99.99);
/** Max length of a sign-up bonus tracker window. */
export const BONUS_MAX_DAYS = 730;

async function cardUser(userId: string) {
  const [u] = await db
    .select({ baseCurrency: users.baseCurrency, timezone: users.timezone, cardUtilThreshold: users.cardUtilThreshold })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  if (!u) throw notFound();
  return { currency: u.baseCurrency, today: todayFor(u), threshold: u.cardUtilThreshold ?? null };
}

export async function cardToolRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get("/cards/overview", { preHandler: requireAuth }, async (req) => {
    const { currency, today, threshold } = await cardUser(req.userId!);
    return loadCardsOverview(req.userId!, currency, today, threshold);
  });

  app.put(
    "/cards/:accountId/apr",
    { preHandler: requireAuth, schema: { params: z.object({ accountId: UUID }), body: z.object({ apr: APR.nullable() }).strict() } },
    async (req) => {
      const userId = req.userId!;
      if (!(await ownCard(userId, req.params.accountId))) throw notFound();
      const apr = req.body.apr;
      await db
        .update(accounts)
        .set({ apr: apr === null ? null : apr.toFixed(2) })
        .where(and(eq(accounts.id, req.params.accountId), eq(accounts.userId, userId)));
      return { accountId: req.params.accountId, apr: apr === null ? null : Math.round(apr * 100) / 100 };
    },
  );

  app.get("/cards/fees", { preHandler: [requireAuth, requirePlus("card_history")] }, async (req) => {
    const { currency, today } = await cardUser(req.userId!);
    return loadCardFees(req.userId!, currency, today);
  });

  app.post(
    "/cards/balance-transfer",
    {
      preHandler: requireAuth,
      schema: {
        body: z
          .object({
            balance: z.number().finite().positive().max(10_000_000),
            currentApr: APR,
            transferFeePct: z.number().finite().min(0).max(10),
            promoApr: APR,
            promoMonths: z.number().int().min(0).max(60),
            monthlyPayment: z.number().finite().positive().max(10_000_000),
            postPromoApr: APR.optional(),
          })
          .strict(),
      },
    },
    async (req) => balanceTransfer(req.body),
  );

  app.get("/cards/bonuses", { preHandler: [requireAuth, requirePlus("signup_bonus")] }, async (req) => {
    const { today } = await cardUser(req.userId!);
    return { items: await loadCardBonuses(req.userId!, today) };
  });

  app.put(
    "/cards/:accountId/bonus",
    {
      preHandler: [requireAuth, requirePlus("signup_bonus")],
      schema: {
        params: z.object({ accountId: UUID }),
        body: z
          .object({
            description: z.string().trim().min(1).max(200),
            spendTarget: z.number().finite().positive().max(10_000_000),
            startDate: DATE,
            deadline: DATE,
          })
          .strict(),
      },
    },
    async (req) => {
      const userId = req.userId!;
      const { today } = await cardUser(userId);
      if (!(await ownCard(userId, req.params.accountId))) throw notFound();
      const b = req.body;
      if (Number.isNaN(Date.parse(b.startDate)) || Number.isNaN(Date.parse(b.deadline))) throw invalid("invalid_date");
      if (b.deadline < b.startDate || daysBetween(b.startDate, b.deadline) > BONUS_MAX_DAYS) throw invalid("invalid_window");
      if (b.startDate > addDays(today, 31)) throw invalid("invalid_window");
      const values = {
        description: b.description,
        spendTarget: toDbAmount(b.spendTarget),
        startDate: b.startDate,
        deadline: b.deadline,
        updatedAt: new Date(),
      };
      await db
        .insert(cardBonuses)
        .values({ userId, accountId: req.params.accountId, ...values })
        .onConflictDoUpdate({ target: cardBonuses.accountId, set: values });
      const [view] = await loadCardBonuses(userId, today, req.params.accountId);
      if (!view) throw notFound();
      return view;
    },
  );

  app.delete(
    "/cards/:accountId/bonus",
    { preHandler: [requireAuth, requirePlus("signup_bonus")], schema: { params: z.object({ accountId: UUID }) } },
    async (req, reply) => {
      const userId = req.userId!;
      const del = await db
        .delete(cardBonuses)
        .where(and(eq(cardBonuses.accountId, req.params.accountId), eq(cardBonuses.userId, userId)))
        .returning({ id: cardBonuses.id });
      if (!del.length) throw notFound();
      return reply.code(204).send();
    },
  );
}

// Card rewards step 1 (0025, ROUTES.md "Card rewards"): the caller's OWN cards only.
// No referral links, no offers, never a card the user doesn't hold. A catalog card is
// only ever stored by an explicit PUT; GET only SUGGESTS one.
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { db } from "../db/index.js";
import { accounts, cardRewardProfiles } from "../db/schema.js";
import { planOf } from "../lib/billing/entitlements.js";
import { cardRewardsFor, storedProfile } from "../lib/cardRewardsDb.js";
import { CARD_CATALOG, CARD_CATALOG_AS_OF, catalogCard, catalogView } from "../lib/insights/cardCatalog.js";
import { isRewardCategory, profileView, resolveProfile, REWARD_CATEGORIES } from "../lib/insights/cardRewards.js";
import { categoryLabel } from "../lib/insights/util.js";
import { invalid, notFound } from "../lib/errors.js";
import { toDbAmount } from "../lib/money.js";
import { hasFeature } from "../lib/plan.js";
import { regionFeatures } from "../lib/region.js";
import { userBasicsRow } from "../lib/toolsDb.js";
import { todayFor } from "../lib/userTime.js";

const rate = z.number().finite().min(0).max(20);
const pointValue = z.number().finite().min(0.1).max(5);
const fee = z.number().finite().min(0).max(5000).nullable();

const putBody = z.union([
  z.object({ catalogKey: z.string().min(1).max(64), pointValueCents: pointValue.optional(), annualFee: fee.optional() }).strict(),
  z
    .object({
      catalogKey: z.null(),
      rewardUnit: z.enum(["cashback", "points"]),
      baseRate: rate,
      categoryRates: z.record(z.string(), rate),
      pointValueCents: pointValue.optional(),
      annualFee: fee.optional(),
    })
    .strict(),
]);

const params = z.object({ accountId: z.string().uuid() });

export async function cardRewardRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get("/cards/catalog", { preHandler: requireAuth }, async (req) => ({
    asOf: CARD_CATALOG_AS_OF,
    // US cards: India users get none (custom rates still work; lib/region.ts).
    items: regionFeatures((await userBasicsRow(req.userId!))?.baseCurrency).cardCatalog ? CARD_CATALOG.map(catalogView) : [],
    categories: REWARD_CATEGORIES.map((key) => ({ key, label: categoryLabel(key) })),
  }));

  app.get("/cards/rewards", { preHandler: requireAuth }, async (req) => {
    const userId = req.userId!;
    const u = await userBasicsRow(userId);
    if (!u) throw notFound();
    const includeMissed = hasFeature(await planOf(userId), "card_rewards_history");
    const r = await cardRewardsFor(userId, u.baseCurrency, todayFor(u), includeMissed);
    // India users: no US catalog hints and no "a flat 2% card" example (lib/region.ts).
    if (!regionFeatures(u.baseCurrency).cardCatalog) return { ...r, flatExample: null, cards: r.cards.map((c) => ({ ...c, suggestedCatalogKey: null })) };
    return r;
  });

  /** The caller's own account, else 404; a non-card account → 400 not_a_card. */
  async function ownCard(userId: string, accountId: string) {
    const [a] = await db.select().from(accounts).where(and(eq(accounts.id, accountId), eq(accounts.userId, userId))).limit(1);
    if (!a) throw notFound();
    return a;
  }

  app.put("/cards/:accountId/rewards", { preHandler: requireAuth, schema: { params, body: putBody } }, async (req) => {
    const userId = req.userId!;
    const a = await ownCard(userId, req.params.accountId);
    if (a.kind !== "credit_card") throw invalid("not_a_card");
    const b = req.body;
    let row: Omit<typeof cardRewardProfiles.$inferInsert, "userId" | "accountId">;
    if (b.catalogKey !== null) {
      const c = catalogCard(b.catalogKey);
      if (!c) throw invalid("unknown_card");
      row = {
        catalogKey: c.key,
        rewardUnit: c.rewardUnit,
        baseRate: String(c.baseRate),
        categoryRates: c.categoryRates as Record<string, number>,
        pointValueCents: String(c.rewardUnit === "cashback" ? 1 : (b.pointValueCents ?? c.pointValueCents)),
        annualFee: b.annualFee === undefined ? (c.annualFee === null ? null : toDbAmount(c.annualFee)) : b.annualFee === null ? null : toDbAmount(b.annualFee),
      };
    } else {
      const bad = Object.keys(b.categoryRates).find((k) => !isRewardCategory(k));
      if (bad) throw invalid("invalid_category");
      row = {
        catalogKey: null,
        rewardUnit: b.rewardUnit,
        baseRate: String(b.baseRate),
        categoryRates: b.categoryRates,
        pointValueCents: String(b.rewardUnit === "cashback" ? 1 : (b.pointValueCents ?? 1)),
        annualFee: b.annualFee == null ? null : toDbAmount(b.annualFee),
      };
    }
    const [saved] = await db
      .insert(cardRewardProfiles)
      .values({ userId, accountId: a.id, ...row })
      .onConflictDoUpdate({ target: cardRewardProfiles.accountId, set: { ...row, updatedAt: new Date() } })
      .returning();
    return profileView(resolveProfile(storedProfile(saved)));
  });

  app.delete("/cards/:accountId/rewards", { preHandler: requireAuth, schema: { params } }, async (req, reply) => {
    const userId = req.userId!;
    const a = await ownCard(userId, req.params.accountId);
    await db.delete(cardRewardProfiles).where(and(eq(cardRewardProfiles.accountId, a.id), eq(cardRewardProfiles.userId, userId)));
    return reply.code(204).send();
  });
}

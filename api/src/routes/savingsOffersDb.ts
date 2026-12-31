// Production wiring for routes/savingsOffers.ts: Postgres store + env config.
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { env } from "../env.js";
import { dbSavingsOffersStore } from "../lib/savingsOffers/db.js";
import { savingsOffersRoutesWith } from "./savingsOffers.js";

export const savingsOffersRoutes = savingsOffersRoutesWith(dbSavingsOffersStore, {
  enabled: env.SAVINGS_OFFERS_ENABLED,
  adminToken: env.DEALS_ADMIN_TOKEN,
  currencyOf: async (userId) => (await db.select({ c: users.baseCurrency }).from(users).where(eq(users.id, userId)).limit(1))[0]?.c ?? null,
});

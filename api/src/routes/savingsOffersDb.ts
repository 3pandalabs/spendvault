// Production wiring for routes/savingsOffers.ts: Postgres store + env config.
import { env } from "../env.js";
import { dbSavingsOffersStore } from "../lib/savingsOffers/db.js";
import { savingsOffersRoutesWith } from "./savingsOffers.js";

export const savingsOffersRoutes = savingsOffersRoutesWith(dbSavingsOffersStore, {
  enabled: env.SAVINGS_OFFERS_ENABLED,
  adminToken: env.DEALS_ADMIN_TOKEN,
});

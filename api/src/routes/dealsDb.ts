// Production wiring for routes/deals.ts: Postgres store + env config.
import { env } from "../env.js";
import { dbDealsStore } from "../lib/deals/db.js";
import { dealsRoutesWith } from "./deals.js";

export const dealsRoutes = dealsRoutesWith(dbDealsStore, {
  enabled: env.DEALS_ENABLED,
  minMonthlySavings: env.DEALS_MIN_MONTHLY_SAVINGS,
  clickKey: env.DATA_KEY,
  adminToken: env.DEALS_ADMIN_TOKEN,
});

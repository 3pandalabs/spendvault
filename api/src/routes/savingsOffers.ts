// Savings offers (0028): savings accounts (high-yield savings now; money market
// accounts and CDs later), ranked by APY only. Ops fill the catalog; it works
// empty.
//
// SAVINGS_OFFERS_ENABLED off (the default) → GET /savings-offers answers 404
// and GET /me reports features.savingsOffers = false, so the web shows nothing.
// The ops routes (/ops/savings-offers) only need DEALS_ADMIN_TOKEN (same token
// and checks as /ops/deals/offers), so offers can be prepared before launch.
//
// Privacy: no user data is read here and nothing is sent to partners.
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { regionFeatures } from "../lib/region.js";
import type { SavingsOffersStore } from "../lib/savingsOffers/db.js";
import { rankSavingsOffers, SAVINGS_INSURERS, SAVINGS_KINDS, SAVINGS_MAX_AGE_DAYS, SAVINGS_NETWORKS } from "../lib/savingsOffers/rank.js";

export type SavingsOffersConfig = {
  enabled: boolean;
  /** Bearer token for /ops/savings-offers (env.DEALS_ADMIN_TOKEN); "" → 503. */
  adminToken: string;
  /** Clock override for tests. */
  now?: () => Date;
  /** The caller's base currency (India users → 404: US accounts only, lib/region.ts). */
  currencyOf: (userId: string) => Promise<string | null>;
};

const httpsUrl = z
  .string()
  .url()
  .max(2000)
  .refine((u) => u.startsWith("https://"), "must be https");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const offerInput = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,79}$/),
    kind: z.enum(SAVINGS_KINDS),
    provider: z.string().trim().min(1).max(80),
    product: z.string().trim().min(1).max(160),
    apy: z.number().finite().gt(0).max(25),
    apyAsOf: ymd,
    minDeposit: z.number().finite().min(0).max(10_000_000).default(0),
    monthlyFee: z.number().finite().min(0).max(1000).default(0),
    insurer: z.enum(SAVINGS_INSURERS).nullable(),
    termMonths: z.number().int().min(1).max(120).nullable().default(null),
    providerUrl: httpsUrl,
    affiliateUrl: httpsUrl.nullable().default(null),
    network: z.enum(SAVINGS_NETWORKS).default("none"),
    disclosure: z.boolean().default(true),
    active: z.boolean().default(true),
    notes: z.string().max(500).nullable().default(null),
  })
  .strict();

function tokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function savingsOffersRoutesWith(store: SavingsOffersStore, cfg: SavingsOffersConfig) {
  return async function savingsOffersRoutes(fastify: FastifyInstance) {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const off = (reply: FastifyReply) => reply.code(404).send({ error: "not_found" });
    // Flag check runs BEFORE auth, so with the flag off the user route is a plain 404 (not 401).
    const gate = async (_req: FastifyRequest, reply: FastifyReply) => {
      if (!cfg.enabled) return off(reply);
    };
    const today = () => (cfg.now ? cfg.now() : new Date()).toISOString().slice(0, 10);

    app.get(
      "/savings-offers",
      { preHandler: [gate, requireAuth], schema: { querystring: z.object({ kind: z.enum(SAVINGS_KINDS).optional() }) } },
      async (req, reply) => {
        if (!cfg.enabled) return off(reply);
        if (!regionFeatures(await cfg.currencyOf(req.userId!)).savingsOffers) return off(reply);
        const t = today();
        const items = rankSavingsOffers(await store.offers(), { today: t, kind: req.query.kind });
        return { today: t, maxAgeDays: SAVINGS_MAX_AGE_DAYS, items };
      },
    );

    // ------------------------------------------------------------ ops catalog

    const opsAuth = async (req: FastifyRequest, reply: FastifyReply) => {
      if (!cfg.adminToken) return reply.code(503).send({ error: "deals_admin_disabled" });
      const h = req.headers.authorization ?? "";
      if (!tokenMatches(h.startsWith("Bearer ") ? h.slice(7) : "", cfg.adminToken)) return reply.code(401).send({ error: "unauthorized" });
    };

    app.get("/ops/savings-offers", { preHandler: opsAuth }, async () => ({ enabled: cfg.enabled, items: await store.offers() }));

    app.put("/ops/savings-offers", { preHandler: opsAuth, schema: { body: offerInput } }, async (req, reply) => {
      const b = req.body;
      // CDs need a term; other kinds must not have one.
      if ((b.kind === "cd") !== (b.termMonths !== null)) return reply.code(400).send({ error: "term_months", code: "VALIDATION" });
      return store.upsert(b);
    });
  };
}

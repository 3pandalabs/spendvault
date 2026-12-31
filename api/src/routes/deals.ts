// Better deals (0007): cheaper plans for a user's real recurring bills.
//
// DEALS_ENABLED off (the default) → every user-facing route here answers 404
// and GET /me reports features.deals = false, so the web shows nothing.
// The ops catalog routes (/ops/deals/offers) only need DEALS_ADMIN_TOKEN, so
// offers can be prepared before the feature is switched on.
//
// Privacy: matching runs here, in-app. Partners get nothing unless the user
// clicks; then only the browser visit with a random click id (no amount,
// merchant, ZIP or user id). Clicks are stored as counts (click id, offer, user).
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { BILL_CATEGORIES, BILL_LABELS, detectBills } from "../lib/deals/bills.js";
import { makeClickToken, readClickToken } from "../lib/deals/clickToken.js";
import { matchDeals, outboundUrl, totalSavings } from "../lib/deals/match.js";
import type { DealsStore } from "../lib/deals/db.js";
import { addDays } from "../lib/insights/util.js";
import { regionFeatures } from "../lib/region.js";

export type DealsConfig = {
  enabled: boolean;
  minMonthlySavings: number;
  /** 64-hex key for click tokens (env.DATA_KEY). */
  clickKey: string;
  /** Bearer token for /ops/deals/*; "" → 503. */
  adminToken: string;
};

const UUID = z.string().uuid();
const httpsUrl = z
  .string()
  .url()
  .max(2000)
  .refine((u) => u.startsWith("https://"), "must be https");

const offerInput = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,79}$/),
    category: z.enum(BILL_CATEGORIES),
    provider: z.string().trim().min(1).max(80),
    plan: z.string().trim().min(1).max(160),
    monthlyPrice: z.number().finite().min(0).max(100000),
    currency: z.enum(["USD", "INR"]).default("USD"),
    zips: z.array(z.string().regex(/^\d{3}(\d{2})?$/)).max(5000).nullable().default(null),
    providerUrl: httpsUrl,
    affiliateUrl: httpsUrl.nullable().default(null),
    network: z.enum(["impact", "awin", "cj", "direct", "none"]).default("none"),
    disclosure: z.boolean().default(true),
    active: z.boolean().default(true),
    priceAsOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    notes: z.string().max(500).nullable().default(null),
  })
  .strict();

function tokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function dealsRoutesWith(store: DealsStore, cfg: DealsConfig) {
  return async function dealsRoutes(fastify: FastifyInstance) {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const off = (reply: FastifyReply) => reply.code(404).send({ error: "not_found" });
    // Flag check runs BEFORE auth, so with the flag off every user route is a plain 404 (not 401).
    const gate = async (_req: FastifyRequest, reply: FastifyReply) => {
      if (!cfg.enabled) return off(reply);
    };
    const user = [gate, requireAuth];
    const inRegion = async (userId: string) => {
      const s = await store.userSettings(userId);
      return Boolean(s && regionFeatures(s.currency).deals);
    };

    // ------------------------------------------------------------ user routes

    app.get("/deals", { preHandler: user }, async (req, reply) => {
      if (!cfg.enabled) return off(reply);
      const s = await store.userSettings(req.userId!);
      if (!s) return reply.code(401).send({ error: "not_authenticated" });
      // US offers only: India users get nothing (lib/region.ts).
      if (!regionFeatures(s.currency).deals) return off(reply);
      const base = { currency: s.currency, zip: s.zip, minMonthlySavings: cfg.minMonthlySavings, labels: BILL_LABELS };
      if (s.hidden) return { ...base, hidden: true, bills: [], totals: { monthly: 0, yearly: 0, billsWithDeals: 0 } };
      const [txns, offers, dismissed] = await Promise.all([
        store.loadTxns(req.userId!, s.currency, addDays(s.today, -400)),
        store.offers({ activeOnly: true }),
        store.dismissed(req.userId!),
      ]);
      const bills = detectBills({ txns, currency: s.currency, today: s.today });
      const matched = matchDeals({ bills, offers, currency: s.currency, zip: s.zip, dismissed, minMonthlySavings: cfg.minMonthlySavings });
      const byId = new Map(offers.map((o) => [o.id, o]));
      return {
        ...base,
        hidden: false,
        bills: matched.map(({ merchantKey: _k, ...b }) => ({
          ...b,
          deals: b.deals.map((d) => ({
            ...d,
            sponsored: byId.get(d.offerId)?.disclosure ?? true,
            goPath: `/go/deal/${d.offerId}?t=${makeClickToken(req.userId!, d.offerId, cfg.clickKey)}`,
          })),
        })),
        totals: totalSavings(matched),
      };
    });

    app.post("/deals/:offerId/dismiss", { preHandler: user, schema: { params: z.object({ offerId: UUID }) } }, async (req, reply) => {
      if (!cfg.enabled) return off(reply);
      if (!(await inRegion(req.userId!))) return off(reply);
      if (!(await store.dismiss(req.userId!, req.params.offerId))) return off(reply);
      return reply.code(204).send();
    });

    app.delete("/deals/dismissals", { preHandler: user }, async (req, reply) => {
      if (!cfg.enabled) return off(reply);
      if (!(await inRegion(req.userId!))) return off(reply);
      await store.restoreDismissed(req.userId!);
      return reply.code(204).send();
    });

    // Outbound link. A plain navigation (no bearer header): the opaque `t`
    // token says which user clicked. Counts the click, then 302s. Nothing about
    // the user goes to the partner: no referrer, and the only id in the URL is
    // the random click id.
    app.get(
      "/go/deal/:offerId",
      { schema: { params: z.object({ offerId: z.string().max(64) }), querystring: z.object({ t: z.string().max(400).optional() }) } },
      async (req: FastifyRequest<{ Params: { offerId: string }; Querystring: { t?: string } }>, reply) => {
        if (!cfg.enabled) return off(reply);
        const { offerId } = req.params;
        if (!UUID.safeParse(offerId).success) return off(reply);
        const offer = await store.offerForRedirect(offerId);
        if (!offer) return off(reply);
        const clickId = randomUUID();
        let location: string;
        try {
          location = outboundUrl(offer, clickId);
        } catch {
          return off(reply);
        }
        const userId = readClickToken(req.query.t, offerId, cfg.clickKey);
        // Only clicks from a valid link count, so the counts can't be inflated by hand.
        if (userId) await store.logClick(clickId, offerId, userId).catch((err) => req.log.warn({ offerId, err: String(err).slice(0, 200) }, "deal click log failed"));
        return reply
          .header("referrer-policy", "no-referrer")
          .header("cache-control", "no-store")
          .header("x-robots-tag", "noindex")
          .redirect(location, 302);
      },
    );

    // ------------------------------------------------------------ ops catalog

    const opsAuth = async (req: FastifyRequest, reply: FastifyReply) => {
      if (!cfg.adminToken) return reply.code(503).send({ error: "deals_admin_disabled" });
      const h = req.headers.authorization ?? "";
      if (!tokenMatches(h.startsWith("Bearer ") ? h.slice(7) : "", cfg.adminToken)) return reply.code(401).send({ error: "unauthorized" });
    };

    app.get("/ops/deals/offers", { preHandler: opsAuth }, async () => ({ enabled: cfg.enabled, items: await store.offers({ activeOnly: false }) }));

    app.put("/ops/deals/offers", { preHandler: opsAuth, schema: { body: offerInput } }, async (req) => store.upsertOffer(req.body));
  };
}

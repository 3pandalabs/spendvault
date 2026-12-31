// Bank linking (0008): Stripe Financial Connections or Teller Connect enrollment
// (BANK_PROVIDER picks the one new links use), connections list, disconnect, and
// the signed provider webhooks. Shipped dark: BANK_LINKING off (default) → every
// route here is a 404. pilot → allowlisted users only; Plus feature bank_sync.
// Every read and write is scoped to the caller (another user's connection → 404).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { env } from "../env.js";
import { planOf } from "../lib/billing/entitlements.js";
import { keyedLimiter } from "../lib/clientKey.js";
import { hasFeature, plusRequired } from "../lib/plan.js";
import { regionFeatures } from "../lib/region.js";
import { bankAllowedFor, bankModeNow, bankProvider, connectConfig, providerByName } from "../lib/bank/config.js";
import * as store from "../lib/bank/db.js";
import { checkNonce, connectionView, makeNonce, type BankMode } from "../lib/bank/gate.js";
import { enqueueBalanceWorkSafely, enqueueBankSyncSafely, type BalanceWork } from "../lib/bank/queue.js";
import type { LinkSession, StripeFcProvider } from "../lib/bank/stripeFc.js";
import { BankProviderError, type BankAccount, type BankProvider, type Enrollment } from "../lib/bank/types.js";

type Conn = NonNullable<Awaited<ReturnType<typeof store.connectionOf>>>;

/** Everything the routes touch, injectable so tests run with no Postgres, Temporal or Teller. */
export type BankRouteDeps = {
  mode: () => BankMode;
  allowed: (user: { id: string; email: string | null }) => boolean;
  /** baseCurrency "INR" (India user) → 404: Financial Connections is US only (lib/region.ts). */
  gateUser: (userId: string) => Promise<{ id: string; email: string | null; baseCurrency?: string } | null>;
  hasBankSync: (userId: string) => Promise<boolean>;
  /** The provider NEW links use. */
  provider: () => BankProvider | null;
  /** The provider a stored connection / webhook belongs to. */
  providerFor: (name: string) => BankProvider | null;
  /** Public values the web needs to open the provider's window. */
  connectConfig: (p: BankProvider) => Record<string, unknown>;
  /** The caller's account-holder id at the provider (Stripe customer), or null. */
  accountHolder: (userId: string, p: BankProvider) => Promise<string | null>;
  beginLink: (userId: string, p: StripeFcProvider) => Promise<LinkSession>;
  webhookSecretSet: (provider: string) => boolean;
  nonceSecret: string;
  list: (userId: string) => Promise<unknown[]>;
  get: (userId: string, id: string) => Promise<Conn | null>;
  create: (userId: string, p: BankProvider, e: Enrollment, accounts: BankAccount[]) => Promise<Conn>;
  remove: (userId: string, c: Conn, p: (name: string) => BankProvider | null) => Promise<{ providerRevoked: boolean }>;
  enqueue: (connectionId: string) => Promise<void>;
  claimEvent: (id: string, provider: string, type: string) => Promise<boolean>;
  idsForItem: (provider: string, itemId: string) => Promise<string[]>;
  markReauth: (provider: string, itemId: string, reason: string | null) => Promise<number>;
  /** 0009 balances. */
  linkedAccounts: (userId: string) => Promise<unknown[]>;
  /** Claims the caller's accounts not asked for in 6 h and starts a PAID refresh for them. */
  refreshBalances: (userId: string, p: (name: string) => BankProvider | null) => Promise<Array<{ connectionId: string; started: number; skipped: number }>>;
  /** When the caller's next manual refresh may start; null = now. */
  nextManualRefreshAt: (userId: string) => Promise<string | null>;
  enqueueBalance: (work: BalanceWork) => Promise<void>;
};

export const defaultBankDeps: BankRouteDeps = {
  mode: bankModeNow,
  allowed: bankAllowedFor,
  gateUser: store.gateUser,
  hasBankSync: async (userId) => hasFeature(await planOf(userId), "bank_sync"),
  provider: bankProvider,
  providerFor: providerByName,
  connectConfig,
  accountHolder: async (userId, p) => (p.name === "stripe" ? store.stripeCustomerOf(userId) : null),
  beginLink: store.beginStripeLink,
  webhookSecretSet: (p) => Boolean(p === "stripe" ? env.STRIPE_FC_WEBHOOK_SECRET : env.TELLER_WEBHOOK_SECRET),
  nonceSecret: env.JWT_SECRET,
  list: store.listConnections,
  get: store.connectionOf,
  create: store.createConnection,
  remove: store.deleteConnection,
  enqueue: enqueueBankSyncSafely,
  claimEvent: store.claimBankEvent,
  idsForItem: store.connectionIdsForItem,
  markReauth: store.markReauth,
  linkedAccounts: store.linkedAccountsOf,
  refreshBalances: store.refreshBalancesForUser,
  nextManualRefreshAt: store.nextManualRefreshAt,
  enqueueBalance: enqueueBalanceWorkSafely,
};

/** Shown in the UI: a manual refresh per account at most this often (Stripe bills each one). */
export const MANUAL_REFRESH_HOURS = store.MANUAL_REFRESH_MS / 3_600_000;

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found", code: "NOT_FOUND" });
const enrollLimiter = keyedLimiter(10, 60 * 60_000);
const sessionLimiter = keyedLimiter(20, 60 * 60_000);
// Button-masher guard on top of the per-account 6 h claim (which is what actually caps cost).
const balanceLimiter = keyedLimiter(10, 60 * 60_000);
const isStripe = (p: BankProvider): p is StripeFcProvider => p.name === "stripe" && typeof (p as Partial<StripeFcProvider>).createLinkSession === "function";

export function makeBankRoutes(deps: BankRouteDeps) {
  /** onRequest (before auth, body parsing and validation): BANK_LINKING off → 404 for everyone, anonymous included. */
  const dark = async (_req: FastifyRequest, reply: FastifyReply) => {
    if (deps.mode() === "off") return notFound(reply);
  };
  /** preHandler after requireAuth: not allowlisted → 404 (the feature doesn't exist for them); not Plus → 402. */
  const gate = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.userId) return;
    if (deps.mode() === "off") return notFound(reply);
    const u = await deps.gateUser(req.userId);
    if (!u || !regionFeatures(u.baseCurrency).bankLinking || !deps.allowed(u)) return notFound(reply);
    if (!(await deps.hasBankSync(req.userId))) return reply.code(402).send(plusRequired("bank_sync"));
  };

  return async function bankRoutes(fastify: FastifyInstance) {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const pre = [requireAuth, gate];

    // What the web needs to open the provider's window: public values + a fresh nonce.
    app.get("/bank/config", { onRequest: dark, preHandler: pre }, async (req, reply) => {
      const p = deps.provider();
      if (!p) return reply.code(503).send({ error: "bank_unavailable", code: "UNAVAILABLE" });
      return { ...deps.connectConfig(p), nonce: makeNonce(deps.nonceSecret, req.userId!) };
    });

    // Stripe FC only: a Financial Connections session for the caller (client secret for Stripe.js).
    app.post("/bank/session", { onRequest: dark, preHandler: pre }, async (req, reply) => {
      const userId = req.userId!;
      const p = deps.provider();
      if (!p) return reply.code(503).send({ error: "bank_unavailable", code: "UNAVAILABLE" });
      if (!isStripe(p)) return reply.code(400).send({ error: "wrong_provider", code: "VALIDATION" });
      if (!sessionLimiter(userId)) return reply.code(429).send({ error: "rate_limited" });
      try {
        const s = await deps.beginLink(userId, p);
        return { clientSecret: s.clientSecret };
      } catch (err) {
        if (err instanceof BankProviderError) {
          req.log.warn({ userId, kind: err.kind, status: err.status }, "bank session failed");
          return reply.code(502).send({ error: "bank_failed", code: "UPSTREAM" });
        }
        throw err;
      }
    });

    app.post(
      "/bank/enroll",
      {
        onRequest: dark,
        preHandler: pre,
        schema: { body: z.object({ provider: z.enum(["teller", "stripe"]), nonce: z.string().max(200), enrollment: z.record(z.unknown()) }).strict() },
      },
      async (req, reply) => {
        const userId = req.userId!;
        const provider = deps.provider();
        if (!provider) return reply.code(503).send({ error: "bank_unavailable", code: "UNAVAILABLE" });
        if (!enrollLimiter(userId)) return reply.code(429).send({ error: "rate_limited" });
        if (!checkNonce(deps.nonceSecret, userId, req.body.nonce)) return reply.code(400).send({ error: "invalid_nonce", code: "VALIDATION" });
        if (req.body.provider !== provider.name) return reply.code(400).send({ error: "invalid_enrollment", code: "VALIDATION" });
        let enrollment: Enrollment;
        let accounts: BankAccount[];
        try {
          enrollment = await provider.exchangeEnrollment(req.body.enrollment, { nonce: req.body.nonce, accountHolder: await deps.accountHolder(userId, provider) });
          // Proves the token / account ids work with OUR credentials before anything is stored.
          accounts = await provider.listAccounts(enrollment.accessToken);
        } catch (err) {
          if (err instanceof BankProviderError) {
            req.log.warn({ userId, kind: err.kind, status: err.status }, "bank enroll rejected");
            return reply.code(err.status === 400 ? 400 : 502).send({ error: err.status === 400 ? "invalid_enrollment" : "bank_failed", code: err.status === 400 ? "VALIDATION" : "UPSTREAM" });
          }
          throw err;
        }
        let row: Conn;
        try {
          row = await deps.create(userId, provider, enrollment, accounts);
        } catch (err) {
          if (err instanceof store.BankConflictError) return reply.code(409).send({ error: "conflict", code: "CONFLICT" });
          throw err;
        }
        await deps.enqueue(row.id);
        req.log.info({ userId, connectionId: row.id, accounts: accounts.length }, "bank connection created");
        return reply.code(201).send(connectionView(row));
      },
    );

    app.get("/bank/connections", { onRequest: dark, preHandler: pre }, async (req) => ({ connections: await deps.list(req.userId!) }));

    // 0009: linked accounts with their balances (no provider ids).
    app.get("/bank/accounts", { onRequest: dark, preHandler: pre }, async (req) => {
      const userId = req.userId!;
      const [accounts, nextManualRefreshAt] = await Promise.all([deps.linkedAccounts(userId), deps.nextManualRefreshAt(userId)]);
      return { accounts, manualRefreshHours: MANUAL_REFRESH_HOURS, weeklyRefresh: true, nextManualRefreshAt };
    });

    // 0009: manual "Refresh balances". PAID per account at Stripe, so: each account at most
    // once per MANUAL_REFRESH_HOURS (atomic claim in lib/bank/db.ts), 10 calls/hour/user.
    app.post("/bank/balances/refresh", { onRequest: dark, preHandler: pre }, async (req, reply) => {
      const userId = req.userId!;
      if (!balanceLimiter(userId)) return reply.code(429).send({ error: "rate_limited" });
      const before = await deps.nextManualRefreshAt(userId);
      if (before) return reply.code(429).send({ error: "refresh_too_soon", code: "RATE_LIMITED", nextManualRefreshAt: before, manualRefreshHours: MANUAL_REFRESH_HOURS });
      let results: Awaited<ReturnType<BankRouteDeps["refreshBalances"]>>;
      try {
        results = await deps.refreshBalances(userId, deps.providerFor);
      } catch (err) {
        if (err instanceof BankProviderError) {
          req.log.warn({ userId, kind: err.kind, status: err.status }, "bank balance refresh failed");
          return reply.code(502).send({ error: "bank_failed", code: "UPSTREAM" });
        }
        throw err;
      }
      for (const r of results) if (r.started) await deps.enqueueBalance({ connectionId: r.connectionId, weekly: false, firstReadDelaySec: 60 });
      const started = results.reduce((n, r) => n + r.started, 0);
      const skipped = results.reduce((n, r) => n + r.skipped, 0);
      req.log.info({ userId, started, skipped }, "bank balance refresh");
      return reply.code(202).send({ started, skipped, nextManualRefreshAt: await deps.nextManualRefreshAt(userId), manualRefreshHours: MANUAL_REFRESH_HOURS });
    });

    app.delete("/bank/connections/:id", { onRequest: dark, preHandler: pre, schema: { params: z.object({ id: z.string().uuid() }) } }, async (req, reply) => {
      const userId = req.userId!;
      const conn = await deps.get(userId, req.params.id);
      if (!conn) return notFound(reply);
      return deps.remove(userId, conn, deps.providerFor);
    });

    // Webhook in a child scope: the JSON parser keeps the RAW body for the signature.
    await fastify.register(async (hooks) => {
      hooks.addContentTypeParser("application/json", { parseAs: "string" }, (_req: FastifyRequest, body: string, done: (err: Error | null, body?: string) => void) => done(null, body));

      const handle = (name: "teller" | "stripe", label: string) => async (req: FastifyRequest, reply: FastifyReply) => {
        const provider = deps.providerFor(name);
        if (!provider || !deps.webhookSecretSet(name)) return reply.code(503).send({ error: "bank_unavailable" });
        const raw = req.body;
        const event = typeof raw === "string" ? provider.verifyWebhook(raw, req.headers as Record<string, string | string[] | undefined>) : null;
        if (!event) {
          req.log.warn(`rejected an unverified ${label} webhook`);
          return reply.code(400).send({ error: "invalid_signature" });
        }
        if (!(await deps.claimEvent(event.id, provider.name, event.type))) return reply.code(200).send({ ok: true, outcome: "duplicate" });
        let n = 0;
        if (event.action === "sync" && event.itemId) {
          const ids = await deps.idsForItem(provider.name, event.itemId);
          for (const id of ids) await deps.enqueue(id);
          n = ids.length;
        } else if (event.action === "balance" && event.itemId) {
          // A paid refresh finished: re-read now (free). Stripe's event carries the account, but we re-GET it.
          const ids = await deps.idsForItem(provider.name, event.itemId);
          for (const id of ids) await deps.enqueueBalance({ connectionId: id, weekly: false, firstReadDelaySec: 0 });
          n = ids.length;
        } else if (event.action === "reauth" && event.itemId) {
          n = await deps.markReauth(provider.name, event.itemId, event.reason);
        }
        req.log.info({ eventType: event.type, action: event.action, connections: n }, `${label} webhook`);
        return reply.code(200).send({ ok: true, outcome: event.action });
      };
      hooks.post("/webhooks/teller", { onRequest: dark }, handle("teller", "teller"));
      // Stripe Financial Connections: its own endpoint + STRIPE_FC_WEBHOOK_SECRET (/webhooks/stripe stays billing-only).
      hooks.post("/webhooks/stripe-fc", { onRequest: dark }, handle("stripe", "stripe fc"));
    });
  };
}

export const bankRoutes = makeBankRoutes(defaultBankDeps);

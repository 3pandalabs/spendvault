// Bank linking (0008): Teller Connect enrollment, connections list, disconnect,
// and the signed Teller webhook. Shipped dark: BANK_LINKING off (default) → every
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
import { bankAllowedFor, bankModeNow, bankProvider, connectConfig } from "../lib/bank/config.js";
import * as store from "../lib/bank/db.js";
import { checkNonce, connectionView, makeNonce, type BankMode } from "../lib/bank/gate.js";
import { enqueueBankSyncSafely } from "../lib/bank/queue.js";
import { TELLER_CONNECT_JS } from "../lib/bank/teller.js";
import { BankProviderError, type BankAccount, type BankProvider, type Enrollment } from "../lib/bank/types.js";

type Conn = NonNullable<Awaited<ReturnType<typeof store.connectionOf>>>;

/** Everything the routes touch, injectable so tests run with no Postgres, Temporal or Teller. */
export type BankRouteDeps = {
  mode: () => BankMode;
  allowed: (user: { id: string; email: string | null }) => boolean;
  gateUser: (userId: string) => Promise<{ id: string; email: string | null } | null>;
  hasBankSync: (userId: string) => Promise<boolean>;
  provider: () => BankProvider | null;
  nonceSecret: string;
  list: (userId: string) => Promise<unknown[]>;
  get: (userId: string, id: string) => Promise<Conn | null>;
  create: (userId: string, p: BankProvider, e: Enrollment, accounts: BankAccount[]) => Promise<Conn>;
  remove: (userId: string, c: Conn, p: BankProvider | null) => Promise<{ providerRevoked: boolean }>;
  enqueue: (connectionId: string) => Promise<void>;
  claimEvent: (id: string, provider: string, type: string) => Promise<boolean>;
  idsForItem: (provider: string, itemId: string) => Promise<string[]>;
  markReauth: (provider: string, itemId: string, reason: string | null) => Promise<number>;
};

export const defaultBankDeps: BankRouteDeps = {
  mode: bankModeNow,
  allowed: bankAllowedFor,
  gateUser: store.gateUser,
  hasBankSync: async (userId) => hasFeature(await planOf(userId), "bank_sync"),
  provider: bankProvider,
  nonceSecret: env.JWT_SECRET,
  list: store.listConnections,
  get: store.connectionOf,
  create: store.createConnection,
  remove: store.deleteConnection,
  enqueue: enqueueBankSyncSafely,
  claimEvent: store.claimBankEvent,
  idsForItem: store.connectionIdsForItem,
  markReauth: store.markReauth,
};

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found", code: "NOT_FOUND" });
const enrollLimiter = keyedLimiter(10, 60 * 60_000);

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
    if (!u || !deps.allowed(u)) return notFound(reply);
    if (!(await deps.hasBankSync(req.userId))) return reply.code(402).send(plusRequired("bank_sync"));
  };

  return async function bankRoutes(fastify: FastifyInstance) {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const pre = [requireAuth, gate];

    // What the web needs to open Teller Connect: public app id + environment + a fresh nonce.
    app.get("/bank/config", { onRequest: dark, preHandler: pre }, async (req, reply) => {
      if (!deps.provider()) return reply.code(503).send({ error: "bank_unavailable", code: "UNAVAILABLE" });
      return { ...connectConfig(), connectJs: TELLER_CONNECT_JS, nonce: makeNonce(deps.nonceSecret, req.userId!) };
    });

    app.post(
      "/bank/enroll",
      {
        onRequest: dark,
        preHandler: pre,
        schema: { body: z.object({ provider: z.literal("teller"), nonce: z.string().max(200), enrollment: z.record(z.unknown()) }).strict() },
      },
      async (req, reply) => {
        const userId = req.userId!;
        const provider = deps.provider();
        if (!provider) return reply.code(503).send({ error: "bank_unavailable", code: "UNAVAILABLE" });
        if (!enrollLimiter(userId)) return reply.code(429).send({ error: "rate_limited" });
        if (!checkNonce(deps.nonceSecret, userId, req.body.nonce)) return reply.code(400).send({ error: "invalid_nonce", code: "VALIDATION" });
        let enrollment: Enrollment;
        let accounts: BankAccount[];
        try {
          enrollment = await provider.exchangeEnrollment(req.body.enrollment, { nonce: req.body.nonce });
          // Proves the token works with OUR certificate before anything is stored.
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

    app.delete("/bank/connections/:id", { onRequest: dark, preHandler: pre, schema: { params: z.object({ id: z.string().uuid() }) } }, async (req, reply) => {
      const userId = req.userId!;
      const conn = await deps.get(userId, req.params.id);
      if (!conn) return notFound(reply);
      return deps.remove(userId, conn, deps.provider());
    });

    // Webhook in a child scope: the JSON parser keeps the RAW body for the signature.
    await fastify.register(async (hooks) => {
      hooks.addContentTypeParser("application/json", { parseAs: "string" }, (_req: FastifyRequest, body: string, done: (err: Error | null, body?: string) => void) => done(null, body));

      hooks.post("/webhooks/teller", { onRequest: dark }, async (req, reply) => {
        const provider = deps.provider();
        if (!provider || !env.TELLER_WEBHOOK_SECRET) return reply.code(503).send({ error: "bank_unavailable" });
        const raw = req.body;
        const event = typeof raw === "string" ? provider.verifyWebhook(raw, req.headers as Record<string, string | string[] | undefined>) : null;
        if (!event) {
          req.log.warn("rejected an unverified Teller webhook");
          return reply.code(400).send({ error: "invalid_signature" });
        }
        if (!(await deps.claimEvent(event.id, provider.name, event.type))) return reply.code(200).send({ ok: true, outcome: "duplicate" });
        let n = 0;
        if (event.action === "sync" && event.itemId) {
          const ids = await deps.idsForItem(provider.name, event.itemId);
          for (const id of ids) await deps.enqueue(id);
          n = ids.length;
        } else if (event.action === "reauth" && event.itemId) {
          n = await deps.markReauth(provider.name, event.itemId, event.reason);
        }
        req.log.info({ eventType: event.type, action: event.action, connections: n }, "teller webhook");
        return reply.code(200).send({ ok: true, outcome: event.action });
      });
    });
  };
}

export const bankRoutes = makeBankRoutes(defaultBankDeps);

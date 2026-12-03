// 0015 PennyVault web push: subscription management. Every route 404s while the
// VAPID keys are unset (push off). Endpoints are never logged.
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { DomainError, invalid, notFound } from "../lib/errors.js";
import { TEST_PUSH_PAYLOAD } from "../lib/push/copy.js";
import { countSubscriptions, deleteSubscription, pushToUser, saveSubscription, takeTestPushBudget, vapidConfig } from "../lib/push/db.js";
import { validEndpoint, validSubscriptionKeys } from "../lib/push/webPush.js";

const needPush = async (_req: unknown, reply: FastifyReply) => {
  if (!vapidConfig()) return reply.code(404).send({ error: "not_found" });
};

export async function pushRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get("/push/vapid-public-key", { preHandler: needPush }, async () => ({ publicKey: vapidConfig()!.publicKey }));

  app.post(
    "/push/subscriptions",
    {
      preHandler: [needPush, requireAuth],
      schema: {
        body: z
          .object({
            endpoint: z.string().max(1000),
            keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }).passthrough(),
            expirationTime: z.number().nullable().optional(), // PushSubscription.toJSON() sends it; ignored
          })
          .strict(),
      },
    },
    async (req, reply) => {
      const { endpoint, keys } = req.body;
      if (!validEndpoint(endpoint) || !validSubscriptionKeys(keys.p256dh, keys.auth)) throw invalid("invalid_subscription");
      await saveSubscription(req.userId!, endpoint, keys.p256dh, keys.auth);
      req.log.info({ userId: req.userId }, "push subscribed");
      return reply.code(201).send({ ok: true });
    },
  );

  // One fixed test notification to each of the caller's own subscriptions.
  app.post("/push/test", { preHandler: [needPush, requireAuth] }, async (req) => {
    if ((await countSubscriptions(req.userId!)) === 0) throw invalid("no_subscriptions");
    if (!takeTestPushBudget(req.userId!)) throw new DomainError("RATE_LIMITED", "push_test_limit");
    const { sent } = await pushToUser(req.userId!, TEST_PUSH_PAYLOAD);
    req.log.info({ userId: req.userId, sent }, "push test");
    return { sent };
  });

  app.delete(
    "/push/subscriptions",
    { preHandler: [needPush, requireAuth], schema: { body: z.object({ endpoint: z.string().max(1000) }).strict() } },
    async (req, reply) => {
      if (!(await deleteSubscription(req.userId!, req.body.endpoint))) throw notFound();
      req.log.info({ userId: req.userId }, "push unsubscribed");
      return reply.code(204).send();
    },
  );
}

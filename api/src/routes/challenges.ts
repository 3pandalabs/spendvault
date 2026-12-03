// 0015 PennyVault friend challenges. Opt-in: you only take part by creating one
// or by joining with an invite sent to your own email. Members see each other's
// progress as a percent only. Non-members → 404.
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { createChallenge, deleteChallenge, getChallenge, joinChallenge, leaveChallenge, listChallenges, previewChallenge, rotateInviteLink } from "../lib/challenges/db.js";
import { notFound } from "../lib/errors.js";
import { CHALLENGE_KINDS, CHALLENGE_MAX_INVITES, CHALLENGE_NAME_MAX } from "../lib/challenges/rules.js";

const UUID = z.string().uuid();
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export async function challengeRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    "/challenges",
    {
      preHandler: requireAuth,
      schema: {
        body: z
          .object({
            name: z.string().trim().min(1).max(CHALLENGE_NAME_MAX),
            kind: z.enum(CHALLENGE_KINDS),
            target: z.number().int().min(1).max(1000),
            startsOn: DATE.optional(),
            endsOn: DATE,
            emails: z.array(z.string().trim().email().max(200)).max(CHALLENGE_MAX_INVITES).default([]),
            goalId: UUID.optional(),
          })
          .strict(),
      },
    },
    async (req, reply) => {
      const view = await createChallenge(req.userId!, req.body, (msg) => req.log.info({ userId: req.userId }, msg));
      req.log.info({ userId: req.userId, challengeId: view.id, invites: view.invitedCount }, "challenge created");
      return reply.code(201).send(view);
    },
  );

  app.post(
    "/challenges/join",
    { preHandler: requireAuth, schema: { body: z.object({ token: z.string().min(10).max(200), goalId: UUID.optional() }).strict() } },
    async (req) => {
      const view = await joinChallenge(req.userId!, req.body.token, req.body.goalId);
      req.log.info({ userId: req.userId, challengeId: view.id }, "challenge joined");
      return view;
    },
  );

  app.get(
    "/challenges/preview",
    { preHandler: requireAuth, schema: { querystring: z.object({ t: z.string().max(200).default("") }) } },
    async (req) => {
      if (req.query.t.length < 10) throw notFound(); // same answer as an unknown token
      return previewChallenge(req.userId!, req.query.t);
    },
  );

  app.post(
    "/challenges/:id/invites/:memberId/link",
    { preHandler: requireAuth, schema: { params: z.object({ id: UUID, memberId: UUID }) } },
    async (req) => {
      const out = await rotateInviteLink(req.userId!, req.params.id, req.params.memberId);
      req.log.info({ userId: req.userId, challengeId: req.params.id, memberId: out.memberId }, "challenge invite link rotated");
      return out;
    },
  );

  app.get("/challenges", { preHandler: requireAuth }, async (req) => ({ items: await listChallenges(req.userId!) }));

  app.get("/challenges/:id", { preHandler: requireAuth, schema: { params: z.object({ id: UUID }) } }, async (req) => getChallenge(req.userId!, req.params.id));

  app.post("/challenges/:id/leave", { preHandler: requireAuth, schema: { params: z.object({ id: UUID }) } }, async (req, reply) => {
    await leaveChallenge(req.userId!, req.params.id);
    req.log.info({ userId: req.userId, challengeId: req.params.id }, "challenge left");
    return reply.code(204).send();
  });

  app.delete("/challenges/:id", { preHandler: requireAuth, schema: { params: z.object({ id: UUID }) } }, async (req, reply) => {
    await deleteChallenge(req.userId!, req.params.id);
    req.log.info({ userId: req.userId, challengeId: req.params.id }, "challenge deleted");
    return reply.code(204).send();
  });
}

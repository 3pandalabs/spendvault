// 0023 PennyVault batch 4B: state store, streaks (weekly, repair, freezes),
// accountability partner, friend streaks, last-active ping. Free. Everything is
// scoped to the caller; partner/friend surfaces never carry an amount.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { env } from "../env.js";
import { invalid, notFound } from "../lib/errors.js";
import {
  acceptFriend,
  acceptPartner,
  getPartner,
  inviteFriend,
  invitePartner,
  leavePartner,
  listFriends,
  loadPennyStreaks,
  loadState,
  notifyNewBreaks,
  patchState,
  previewFriend,
  previewPartner,
  removeFriend,
  repairStreak,
  revokePartner,
  touchActive,
  unsubscribe,
  useFreeze,
} from "../lib/pennyvault/db.js";
import { readUnsubToken } from "../lib/pennyvault/social.js";
import { parseIfMatch, STATE_BODY_LIMIT } from "../lib/pennyvault/state.js";
import { STREAK_KINDS } from "../lib/pennyvault/streaks.js";

const UUID = z.string().uuid();
const EMAIL = z.string().trim().email().max(200);
const TOKEN = z.string().min(10).max(200);
const streakBody = z.object({ streak: z.enum(STREAK_KINDS) }).strict();

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;max-width:520px;margin:48px auto;padding:0 16px;line-height:1.6;">
<h1 style="font-size:20px;">${title}</h1><p>${body}</p></body></html>`;

export async function pennyvaultRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // ---------------------------------------------------------------- state
  app.get("/pennyvault/state", { preHandler: requireAuth }, async (req) => loadState(req.userId!));

  app.patch(
    "/pennyvault/state",
    {
      preHandler: requireAuth,
      bodyLimit: STATE_BODY_LIMIT,
      schema: { body: z.object({ version: z.number().int().min(0).optional(), state: z.record(z.string(), z.unknown()) }).strict() },
    },
    async (req, reply) => {
      const header = parseIfMatch(req.headers["if-match"]);
      if (header !== undefined && Number.isNaN(header)) throw invalid("invalid_if_match");
      const body = req.body.version;
      if (header !== undefined && body !== undefined && header !== body) throw invalid("version_mismatch");
      const res = await patchState(req.userId!, req.body.state, body ?? header);
      if (res.ok) return res.view;
      if (res.error === "version_conflict") return reply.code(409).send({ error: "version_conflict", code: "CONFLICT", ...res.current });
      if (res.error === "invalid_state") return reply.code(400).send({ error: "invalid_state", code: "VALIDATION", issues: res.issues });
      return reply.code(400).send({ error: "state_too_large", code: "VALIDATION" });
    },
  );

  // ---------------------------------------------------------------- streaks
  app.get("/pennyvault/streaks", { preHandler: requireAuth }, async (req) => {
    const out = await loadPennyStreaks(req.userId!);
    if (out.repair) void notifyNewBreaks(req.userId!).catch(() => undefined);
    return out;
  });

  app.post("/pennyvault/streaks/repair", { preHandler: requireAuth, schema: { body: streakBody } }, async (req) => repairStreak(req.userId!, req.body.streak));

  app.post("/pennyvault/streaks/freeze", { preHandler: requireAuth, schema: { body: streakBody } }, async (req) => useFreeze(req.userId!, req.body.streak));

  // ---------------------------------------------------------------- partner
  app.get("/pennyvault/partner", { preHandler: requireAuth }, async (req) => getPartner(req.userId!));

  app.post("/pennyvault/partner/invite", { preHandler: requireAuth, schema: { body: z.object({ email: EMAIL }).strict() } }, async (req, reply) =>
    reply.code(201).send(await invitePartner(req.userId!, req.body.email)),
  );

  // No auth: the emailed link is the proof; only the inviter's display name leaves.
  app.get("/pennyvault/partner/preview", { schema: { querystring: z.object({ t: z.string().max(200).default("") }) } }, async (req) => {
    if (req.query.t.length < 10) throw notFound();
    return previewPartner(req.query.t);
  });

  // Auth optional: consent is the explicit Accept. Signed in with the invited email → linked.
  app.post("/pennyvault/partner/accept", { schema: { body: z.object({ token: TOKEN }).strict() } }, async (req) => acceptPartner(req.body.token, req.userId));

  app.delete("/pennyvault/partner", { preHandler: requireAuth }, async (req, reply) => {
    await revokePartner(req.userId!);
    req.log.info({ userId: req.userId }, "partner revoked");
    return reply.code(204).send();
  });

  app.post("/pennyvault/partner/:id/leave", { preHandler: requireAuth, schema: { params: z.object({ id: UUID }) } }, async (req, reply) => {
    await leavePartner(req.userId!, req.params.id);
    req.log.info({ userId: req.userId, partnerId: req.params.id }, "partner left");
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- unsubscribe (no auth)
  const unsub = async (req: FastifyRequest<{ Querystring: { t?: string } }>, reply: FastifyReply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").type("text/html; charset=utf-8");
    const target = readUnsubToken(typeof req.query.t === "string" ? req.query.t : undefined, env.DATA_KEY);
    if (!target) return reply.code(400).send(page("Link not valid", "This link isn't valid. You can ignore PennyVault emails, or reply to one and we'll stop them."));
    const removed = await unsubscribe(target);
    req.log.info({ kind: target.kind, id: target.id, removed }, "pennyvault unsubscribe");
    return reply.send(
      target.kind === "partner"
        ? page("You're unsubscribed", "You won't get any more PennyVault partner emails for this person. They'll see that their partner spot is free.")
        : page("Invite declined", "You won't hear about this friend streak invite again."),
    );
  };
  fastify.register(async (scoped) => {
    // One-click unsubscribe posts a form body; only `t` in the URL matters.
    scoped.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, body));
    scoped.get("/pennyvault/unsubscribe", unsub);
    scoped.post("/pennyvault/unsubscribe", unsub);
  });

  // ---------------------------------------------------------------- friends
  app.get("/pennyvault/friends", { preHandler: requireAuth }, async (req) => listFriends(req.userId!));

  app.post("/pennyvault/friends/invite", { preHandler: requireAuth, schema: { body: z.object({ email: EMAIL }).strict() } }, async (req, reply) =>
    reply.code(201).send(await inviteFriend(req.userId!, req.body.email)),
  );

  app.get("/pennyvault/friends/preview", { preHandler: requireAuth, schema: { querystring: z.object({ t: z.string().max(200).default("") }) } }, async (req) => {
    if (req.query.t.length < 10) throw notFound();
    return previewFriend(req.userId!, req.query.t);
  });

  app.post("/pennyvault/friends/accept", { preHandler: requireAuth, schema: { body: z.object({ token: TOKEN }).strict() } }, async (req) => acceptFriend(req.userId!, req.body.token));

  app.delete("/pennyvault/friends/:id", { preHandler: requireAuth, schema: { params: z.object({ id: UUID }) } }, async (req, reply) => {
    await removeFriend(req.userId!, req.params.id);
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- last active
  app.post("/pennyvault/active", { preHandler: requireAuth }, async (req, reply) => {
    await touchActive(req.userId!);
    return reply.code(204).send();
  });
}

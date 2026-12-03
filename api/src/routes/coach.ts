// 0015 PennyVault habit coach: POST /coach. Same model + client as Ask; its own
// read-only tools (lib/ask/coach.ts) bound to the caller (lib/ask/coachDb.ts).
// Free, 10 questions / user / 24 h (ask_usage.feature = 'coach'). We log and
// store token counts only: never the question or the answer.
import Anthropic from "@anthropic-ai/sdk";
import { and, eq, gt, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { db } from "../db/index.js";
import { askUsage } from "../db/schema.js";
import { env } from "../env.js";
import { askClient } from "../lib/ask/client.js";
import { COACH_DAILY_LIMIT, coachAnswer } from "../lib/ask/coach.js";
import { coachDataFor } from "../lib/ask/coachDb.js";
import { MAX_QUESTION_CHARS } from "../lib/ask/run.js";
import { notFound } from "../lib/errors.js";
import { userBasicsRow } from "../lib/toolsDb.js";
import { todayFor } from "../lib/userTime.js";
import { globalLimiter } from "../plugins/rateLimit.js";

const coachGlobal = globalLimiter(300, 60 * 60_000); // whole API: 300 coach questions/hour ceiling

async function coachedToday(userId: string): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(askUsage)
    .where(and(eq(askUsage.userId, userId), eq(askUsage.feature, "coach"), gt(askUsage.createdAt, sql`now() - interval '24 hours'`)));
  return r?.n ?? 0;
}

export async function coachRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    "/coach",
    { preHandler: requireAuth, schema: { body: z.object({ question: z.string().trim().min(2).max(MAX_QUESTION_CHARS) }).strict() } },
    async (req, reply) => {
      const userId = req.userId!;
      const client = askClient();
      if (!client) return reply.code(503).send({ error: "llm_unavailable", code: "UNAVAILABLE" });
      const used = await coachedToday(userId);
      if (used >= COACH_DAILY_LIMIT) return reply.code(429).send({ error: "coach_limit_reached", code: "RATE_LIMITED" });
      const u = await userBasicsRow(userId);
      if (!u) throw notFound();
      const today = todayFor(u);
      const data = coachDataFor(userId, u.baseCurrency, today);
      if (!coachGlobal()) return reply.code(429).send({ error: "rate_limited" });
      try {
        const r = await coachAnswer(client, env.ANTHROPIC_MODEL, { question: req.body.question, data });
        if (r.calledModel) {
          await db.insert(askUsage).values({ userId, model: env.ANTHROPIC_MODEL, feature: "coach", inputTokens: r.inputTokens, outputTokens: r.outputTokens, toolCalls: r.toolCalls, ok: !r.refused });
        }
        // Ids and counts only: never the question or the answer.
        req.log.info({ userId, toolCalls: r.toolCalls, inputTokens: r.inputTokens, outputTokens: r.outputTokens, refused: r.refused, calledModel: r.calledModel }, "coach answered");
        return { answer: r.answer, refused: r.refused, usage: { used: used + (r.calledModel ? 1 : 0), limit: COACH_DAILY_LIMIT } };
      } catch (err) {
        await db.insert(askUsage).values({ userId, model: env.ANTHROPIC_MODEL, feature: "coach", ok: false });
        req.log.warn({ userId, err: err instanceof Anthropic.APIError ? `api_${err.status}` : (err as Error).name }, "coach failed");
        return reply.code(502).send({ error: "coach_failed", code: "UPSTREAM" });
      }
    },
  );
}

// POST /ask/report: flag an AI answer (Ask SpendVault / habit coach). One email
// to the org inbox, fire-and-forget; nothing stored. Deps are injected so
// test/lib/askReport.test.ts runs without Postgres or a mailer.
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth/plugin.js";
import { keyedLimiter } from "../lib/clientKey.js";
import { askReportMail, REPORT_COMMENT_MAX, REPORT_FEATURES, REPORT_REASONS, REPORTS_PER_DAY } from "../lib/askReport.js";
import type { Mail, SendResult } from "../lib/mailer.js";
import { newUserAlertTo } from "../lib/newUserAlert.js";

export type AskReportDeps = {
  send: (messages: Mail[], log: (msg: string) => void) => Promise<SendResult>;
  configured: () => boolean;
  /** Recipient; null = alerts off. Undefined reads NEW_USER_ALERT_EMAIL per request. */
  to?: string | null;
  now?: () => number;
};

const Body = z
  .object({
    reason: z.enum(REPORT_REASONS),
    comment: z.string().trim().max(REPORT_COMMENT_MAX).optional(),
    feature: z.enum(REPORT_FEATURES).optional(),
  })
  .strict();

export function askReportRoutesWith(deps: AskReportDeps) {
  const perUser = keyedLimiter(REPORTS_PER_DAY, 24 * 60 * 60_000, deps.now ?? Date.now);
  let reports = 0;
  return async function askReportRoutes(fastify: FastifyInstance) {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    app.post("/ask/report", { preHandler: requireAuth, schema: { body: Body } }, async (req, reply) => {
      const userId = req.userId!;
      if (!perUser(userId)) return reply.code(429).send({ error: "rate_limited" });
      const { reason, comment } = req.body;
      const feature = req.body.feature ?? "ask";
      reports += 1;
      const to = deps.to === undefined ? newUserAlertTo() : deps.to;
      // Ids, reason and counts only: never the comment.
      req.log.info({ userId, reason, feature, hasComment: Boolean(comment), reports, emailed: Boolean(to && deps.configured()) }, "ask report");
      if (to && deps.configured()) {
        const log = (m: string) => req.log.warn(m);
        void Promise.resolve()
          .then(() => deps.send([askReportMail(to, { userId, reason, feature, comment, at: new Date(deps.now?.() ?? Date.now()) })], log))
          .then((r) => {
            if (r.failed || r.skipped) log(`ask report not delivered (failed=${r.failed} skipped=${r.skipped})`);
          })
          .catch((err) => log(`ask report failed: ${String(err)}`));
      }
      return reply.code(204).send();
    });
  };
}

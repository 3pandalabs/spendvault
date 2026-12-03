// 0013 PennyVault weekly nudge: the turn-off link from the email. No auth (a
// plain browser navigation): the opaque `t` token (AES-GCM of the user id with
// DATA_KEY) says whose nudge to turn off. GET and POST (one-click) both work.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { env } from "../env.js";
import { readNudgeOffToken } from "../lib/insights/pennyNudge.js";
import { turnNudgeOff } from "../lib/pennyNudgeSend.js";

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;max-width:520px;margin:48px auto;padding:0 16px;line-height:1.6;">
<h1 style="font-size:20px;">${title}</h1><p>${body}</p></body></html>`;

export async function pennyNudgeRoutes(app: FastifyInstance) {
  const handler = async (req: FastifyRequest<{ Querystring: { t?: string } }>, reply: FastifyReply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").type("text/html; charset=utf-8");
    const userId = readNudgeOffToken(typeof req.query.t === "string" ? req.query.t : undefined, env.DATA_KEY);
    if (!userId) return reply.code(400).send(page("Link not valid", "This turn-off link isn't valid. You can turn the weekly PennyVault nudge off in SpendVault settings."));
    await turnNudgeOff(userId);
    req.log.info({ userId }, "pennyvault nudge turned off by link");
    return reply.send(page("Weekly nudge turned off", "You won't get the weekly PennyVault nudge email any more. You can turn it back on in SpendVault settings."));
  };
  // One-click unsubscribe posts a form body ("List-Unsubscribe=One-Click"); only `t` in the URL matters.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, body));
  app.get("/pennyvault-nudge/off", handler);
  app.post("/pennyvault-nudge/off", handler);
}

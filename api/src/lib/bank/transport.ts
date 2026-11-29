// HTTPS transport with an optional client certificate (Teller's mutual TLS).
// No env/db: lib/bank/config.ts passes the PEMs in. Nothing here logs: the
// Authorization header carries the bank access token.
import { request, Agent } from "node:https";
import type { HttpRequest, HttpResponse, Transport } from "./types.js";

const MAX_BODY = 20 * 1024 * 1024;

/** PEMs pasted into Coolify often arrive with literal "\n"; restore real newlines. */
export const pemFromEnv = (v: string | undefined | null): string | null => {
  const s = (v ?? "").trim();
  if (!s) return null;
  return s.includes("BEGIN") ? s.replace(/\\n/g, "\n") : Buffer.from(s, "base64").toString("utf8");
};

export function httpsTransport(opts: { cert?: string | null; key?: string | null; timeoutMs?: number } = {}): Transport {
  const agent = new Agent({ keepAlive: true, ...(opts.cert && opts.key ? { cert: opts.cert, key: opts.key } : {}) });
  const timeout = opts.timeoutMs ?? 30_000;
  return (req: HttpRequest) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const r = request(req.url, { method: req.method, headers: req.headers, agent, timeout }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY) {
            r.destroy(new Error("response too large"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      });
      r.on("timeout", () => r.destroy(new Error("bank provider timeout")));
      r.on("error", reject);
      if (req.body) r.write(req.body);
      r.end();
    });
}

/** Plain fetch transport (Stripe: no client certificate). Never logs: headers carry the API key. */
export function fetchTransport(timeoutMs = 30_000): Transport {
  return async (req: HttpRequest) => {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await res.text() };
  };
}

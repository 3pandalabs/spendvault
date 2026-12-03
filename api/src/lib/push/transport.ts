// The one network call of Web Push (0015). Separate so tests can mock it.
import type { PushRequest } from "./webPush.js";

/** POSTs the encrypted push; returns the HTTP status (0 = network error / timeout). Never throws. */
export async function postPush(req: PushRequest): Promise<number> {
  try {
    const res = await fetch(req.endpoint, { method: "POST", headers: req.headers, body: req.body, redirect: "error", signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer().catch(() => undefined);
    return res.status;
  } catch {
    return 0;
  }
}

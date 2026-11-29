// Who may see bank linking, Connect nonces and the public connection view.
// Pure module (no env/db): config.ts passes the env values in.
//
// BANK_LINKING: off (default) → every /bank/* route and /webhooks/teller is a
// 404 and the web shows nothing. pilot → only users in BANK_PILOT_USERS (ids or
// emails, comma-separated). on → every Plus user (plan.ts feature bank_sync).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const BANK_MODES = ["off", "pilot", "on"] as const;
export type BankMode = (typeof BANK_MODES)[number];

export function bankMode(v: string | undefined | null): BankMode {
  const s = (v ?? "").trim().toLowerCase();
  return s === "pilot" ? "pilot" : s === "on" ? "on" : "off";
}

export const parseAllowlist = (v: string | undefined | null): Set<string> =>
  new Set(
    (v ?? "")
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

export function bankLinkingAllowed(mode: BankMode, allowlist: ReadonlySet<string>, user: { id: string; email: string | null }): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return allowlist.has(user.id.toLowerCase()) || (user.email ? allowlist.has(user.email.trim().toLowerCase()) : false);
}

// A Connect nonce binds the enrollment the browser posts back to the session we
// started for this user (Teller signs it into the enrollment when a token
// signing key is configured). Stateless: "<ts>.<rand>.<mac>".
export const NONCE_TTL_MS = 30 * 60_000;

const mac = (secret: string, userId: string, ts: string, rand: string) => createHmac("sha256", secret).update(`bank-nonce|${userId}|${ts}|${rand}`).digest("hex").slice(0, 40);

export function makeNonce(secret: string, userId: string, now = Date.now()): string {
  const ts = String(now);
  const rand = randomBytes(12).toString("hex");
  return `${ts}.${rand}.${mac(secret, userId, ts, rand)}`;
}

export function checkNonce(secret: string, userId: string, nonce: string | null | undefined, now = Date.now()): boolean {
  const m = /^(\d{10,16})\.([0-9a-f]{24})\.([0-9a-f]{40})$/.exec(nonce ?? "");
  if (!m) return false;
  const [, ts, rand, got] = m;
  const age = now - Number(ts);
  if (age < 0 || age > NONCE_TTL_MS) return false;
  const want = Buffer.from(mac(secret, userId, ts, rand));
  const g = Buffer.from(got);
  return g.length === want.length && timingSafeEqual(g, want);
}

export type ConnectionRowLike = {
  id: string;
  provider: string;
  institutionName: string | null;
  status: string;
  lastSyncedAt: Date | null;
  error: string | null;
  createdAt: Date;
  accessTokenEnc?: unknown;
  cursor?: unknown;
  providerItemId?: unknown;
};

/** The ONLY shape a connection leaves the API in: no token, no provider ids, no cursor. */
export function connectionView(c: ConnectionRowLike, accounts: Array<{ id: string; label: string | null; kind: string; last4: string }> = []) {
  return {
    id: c.id,
    provider: c.provider,
    institutionName: c.institutionName,
    status: c.status,
    lastSyncedAt: c.lastSyncedAt ? c.lastSyncedAt.toISOString() : null,
    error: c.status === "active" ? null : publicError(c.error),
    createdAt: c.createdAt.toISOString(),
    accounts: accounts.map((a) => ({ id: a.id, label: a.label, kind: a.kind, last4: a.last4 })),
  };
}

/** Provider error codes → short user copy keys (never raw provider text). */
export function publicError(code: string | null): string | null {
  if (!code) return null;
  if (code.includes("mfa") || code.includes("credentials") || code.includes("disconnected") || code === "reauth") return "reconnect_needed";
  if (code.includes("locked")) return "account_locked";
  return "sync_failed";
}

// BANK_PROVIDER: which provider NEW links use. stripe_fc | teller; unset → stripe_fc
// when its keys are set, else teller. Existing connections always sync with their
// own provider (bank_connections.provider), whatever this says.
export type ProviderChoice = "stripe" | "teller" | null;

export function chooseProvider(v: string | undefined | null, configured: { stripe: boolean; teller: boolean }): ProviderChoice {
  const s = (v ?? "").trim().toLowerCase();
  if (s === "stripe_fc" || s === "stripe") return configured.stripe ? "stripe" : null;
  if (s === "teller") return configured.teller ? "teller" : null;
  if (s) return null; // a typo never silently picks a provider
  return configured.stripe ? "stripe" : configured.teller ? "teller" : null;
}

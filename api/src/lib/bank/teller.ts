// Teller (teller.io) behind the BankProvider interface. Pure module: no env/db;
// lib/bank/config.ts passes the config and the mTLS transport in.
//
// Built from Teller's public docs (no account yet), checked 2026-11-28:
// - API https://api.teller.io, HTTP Basic auth with the access token as the
//   username and an empty password. Development + production need mutual TLS
//   (our certificate + private key); sandbox works without one.
// - Teller Connect onSuccess: { accessToken, user: { id }, enrollment: { id,
//   institution: { name } }, signatures? }. signatures (only when a nonce was
//   passed to Connect) are ED25519 over "nonce.accessToken.userId.enrollmentId.environment",
//   checked with the dashboard's token signing public key.
// - GET /accounts, GET /accounts/:id/transactions?start_date&end_date&count&from_id
//   (from_id pages backwards). DELETE /accounts removes the whole enrollment.
// - Webhooks: `Teller-Signature: t=<unix>,v1=<sig>[,v1=<sig>]`, HMAC-SHA256 of
//   "<t>.<raw body>" with the signing secret, rejected after 3 minutes.
// - A disconnected enrollment answers 404 with code "enrollment.disconnected[.reason]".
// UNVERIFIED until we see sandbox data: the amount sign convention. We read a
// negative amount as money out (debit) for both depository and credit accounts;
// AMOUNT_SIGN below is the one place to flip it.
import { createHash, createHmac, createPublicKey, timingSafeEqual, verify as edVerify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { BankProviderError, type BankAccount, type BankProvider, type BankTxn, type Enrollment, type ProviderErrorKind, type SyncResult, type Transport, type WebhookEvent } from "./types.js";

export const TELLER_API = "https://api.teller.io";
export const TELLER_CONNECT_JS = "https://cdn.teller.io/connect/connect.js";
export const TELLER_ENVIRONMENTS = ["sandbox", "development", "production"] as const;
export type TellerEnvironment = (typeof TELLER_ENVIRONMENTS)[number];

/** Teller's documented replay window for webhook signatures. */
export const WEBHOOK_TOLERANCE_SECONDS = 180;
/** First sync looks back this far; later syncs re-read REWINDOW_DAYS before the cursor (pending→posted can move the date). */
export const INITIAL_DAYS = 365;
export const REWINDOW_DAYS = 10;
export const PAGE_SIZE = 250;
export const MAX_PAGES = 40;
/** -1: a negative Teller amount is a debit (see header). */
export const AMOUNT_SIGN = -1 as const;

export type TellerConfig = {
  applicationId: string;
  environment: TellerEnvironment;
  /** Webhook signing secrets (several during rotation). */
  webhookSecrets: string[];
  /** Token signing public key (PEM, or base64 of the raw 32-byte ED25519 key). Optional; when set, enrollments must be signed. */
  signingKey?: string | null;
  transport: Transport;
  baseUrl?: string;
};

// ---------------------------------------------------------------- parsing (exported for tests)

const tokenRe = /^[A-Za-z0-9_-]{8,256}$/;
const idRe = /^[A-Za-z0-9_-]{1,128}$/;

const connectPayload = z.object({
  accessToken: z.string().regex(tokenRe),
  user: z.object({ id: z.string().regex(idRe) }).passthrough(),
  enrollment: z.object({ id: z.string().regex(idRe), institution: z.object({ name: z.string().max(200) }).passthrough().optional() }).passthrough(),
  signatures: z.array(z.string().max(512)).max(10).optional(),
});

const tellerAccount = z
  .object({
    id: z.string().regex(idRe),
    enrollment_id: z.string().regex(idRe),
    institution: z.object({ id: z.string().max(128).nullish(), name: z.string().max(200).nullish() }).passthrough().nullish(),
    name: z.string().max(300).nullish(),
    type: z.string().max(40),
    subtype: z.string().max(60).nullish(),
    currency: z.string().max(8).nullish(),
    last_four: z.string().max(8).nullish(),
    status: z.string().max(20).nullish(),
  })
  .passthrough();

const tellerTxn = z
  .object({
    id: z.string().regex(idRe),
    account_id: z.string().regex(idRe),
    amount: z.union([z.string(), z.number()]),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    description: z.string().max(1000).nullish(),
    status: z.string().max(20).nullish(),
    type: z.string().max(60).nullish(),
    details: z
      .object({
        category: z.string().max(60).nullish(),
        counterparty: z.object({ name: z.string().max(300).nullish(), type: z.string().max(40).nullish() }).passthrough().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export function parseTellerAccount(raw: unknown): BankAccount | null {
  const r = tellerAccount.safeParse(raw);
  if (!r.success) return null;
  const a = r.data;
  const kind = a.type === "credit" ? "credit_card" : "bank";
  return {
    id: a.id,
    itemId: a.enrollment_id,
    institutionId: a.institution?.id ?? null,
    institutionName: a.institution?.name ?? null,
    name: (a.name ?? "").trim() || (kind === "credit_card" ? "Credit card" : "Bank account"),
    kind,
    last4: (a.last_four ?? "").replace(/\D/g, "").slice(-4),
    subtype: a.subtype?.trim().toLowerCase() || null,
    currency: (a.currency || "USD").toUpperCase(),
    open: (a.status ?? "open") === "open",
  };
}

export function parseTellerTransaction(raw: unknown): BankTxn | null {
  const r = tellerTxn.safeParse(raw);
  if (!r.success) return null;
  const t = r.data;
  const n = typeof t.amount === "number" ? t.amount : Number(String(t.amount).replace(/[,\s$]/g, ""));
  if (!Number.isFinite(n) || n === 0) return null;
  const signed = n * -AMOUNT_SIGN; // > 0 = money in
  const counterparty = t.details?.counterparty?.name?.trim() || null;
  const description = (t.description ?? "").trim() || counterparty || "Bank transaction";
  return {
    id: t.id,
    accountId: t.account_id,
    postedOn: t.date,
    description: description.slice(0, 500),
    merchant: counterparty ? counterparty.slice(0, 80) : null,
    amount: Math.round(Math.abs(n) * 100) / 100,
    direction: signed > 0 ? "credit" : "debit",
    categoryHint: t.details?.category ?? null,
    pending: (t.status ?? "posted") !== "posted",
  };
}

/** Status + Teller error code → what it means for the connection. */
export function classifyTellerError(status: number, code: string | null): ProviderErrorKind {
  if (code?.startsWith("enrollment.disconnected")) return "reauth";
  if (status === 403) return "reauth"; // revoked or invalid access token
  if (status === 401) return "unauthorized";
  if (status === 410) return "gone";
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 422) return "bad_request";
  if (status >= 500) return "unavailable";
  return "other";
}

function errorCodeOf(body: string): string | null {
  try {
    const c = (JSON.parse(body) as { error?: { code?: unknown } })?.error?.code;
    return typeof c === "string" ? c.slice(0, 120) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- signatures (exported for tests)

/** Parses `t=<unix>,v1=<sig>[,v1=<sig>]`. */
export function parseSignatureHeader(header: string | undefined): { t: string; sigs: string[] } | null {
  if (!header) return null;
  let t: string | undefined;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1" && v) sigs.push(v);
  }
  if (!t || !/^\d{1,12}$/.test(t) || !sigs.length) return null;
  return { t, sigs };
}

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** HMAC-SHA256("<t>.<rawBody>") with any secret matches any v1 (hex, or base64 just in case), within the tolerance. */
export function verifyTellerSignature(rawBody: string, header: string | undefined, secrets: string[], nowSeconds = Date.now() / 1000): boolean {
  const parsed = parseSignatureHeader(header);
  const keys = secrets.filter(Boolean);
  if (!parsed || !keys.length) return false;
  if (Math.abs(nowSeconds - Number(parsed.t)) > WEBHOOK_TOLERANCE_SECONDS) return false;
  return keys.some((secret) => {
    const mac = createHmac("sha256", secret).update(`${parsed.t}.${rawBody}`).digest();
    const hex = mac.toString("hex");
    const b64 = mac.toString("base64");
    return parsed.sigs.some((s) => safeEq(s.toLowerCase(), hex) || safeEq(s, b64));
  });
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function signingKeyFrom(value: string): KeyObject {
  const v = value.trim().replace(/\\n/g, "\n");
  if (v.includes("BEGIN")) return createPublicKey(v);
  const raw = Buffer.from(v, "base64");
  if (raw.length !== 32) throw new Error("token signing key must be PEM or base64 of 32 bytes");
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

/** Teller Connect's enrollment signatures: ED25519 over "nonce.accessToken.userId.enrollmentId.environment" (or its SHA-256). Any one may match (key rotation). */
export function verifyConnectSignatures(
  p: { nonce: string; accessToken: string; userId: string; enrollmentId: string; environment: string; signatures: string[] },
  key: KeyObject,
): boolean {
  const msg = Buffer.from([p.nonce, p.accessToken, p.userId, p.enrollmentId, p.environment].join("."), "utf8");
  const digest = createHash("sha256").update(msg).digest();
  return p.signatures.some((s) => {
    const sig = Buffer.from(s, "base64");
    if (sig.length !== 64) return false;
    try {
      return edVerify(null, msg, key, sig) || edVerify(null, digest, key, sig);
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------- webhook events (exported for tests)

const webhookBody = z.object({
  id: z.string().min(1).max(128),
  type: z.string().min(1).max(80),
  timestamp: z.string().max(40).optional(),
  payload: z.object({ enrollment_id: z.string().max(128).nullish(), reason: z.string().max(120).nullish() }).passthrough().nullish(),
});

export function tellerEventFrom(rawBody: string): WebhookEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const r = webhookBody.safeParse(json);
  if (!r.success) return null;
  const { id, type, payload } = r.data;
  const itemId = payload?.enrollment_id ?? null;
  const action = type === "transactions.processed" && itemId ? "sync" : type === "enrollment.disconnected" && itemId ? "reauth" : "ignore";
  return { id, type, itemId, action, reason: payload?.reason ?? null };
}

// ---------------------------------------------------------------- the provider

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function createTellerProvider(cfg: TellerConfig): BankProvider {
  const base = cfg.baseUrl ?? TELLER_API;
  const signingKey = cfg.signingKey ? signingKeyFrom(cfg.signingKey) : null;

  async function call(token: string, method: "GET" | "DELETE", path: string): Promise<unknown> {
    const res = await cfg.transport({
      method,
      url: `${base}${path}`,
      headers: { authorization: `Basic ${Buffer.from(`${token}:`).toString("base64")}`, accept: "application/json" },
    });
    if (res.status === 204) return null;
    if (res.status < 200 || res.status >= 300) {
      const code = errorCodeOf(res.body);
      throw new BankProviderError(classifyTellerError(res.status, code), res.status, code);
    }
    try {
      return res.body ? JSON.parse(res.body) : null;
    } catch {
      throw new BankProviderError("other", res.status, "invalid_json");
    }
  }

  async function listAccounts(token: string): Promise<BankAccount[]> {
    const raw = await call(token, "GET", "/accounts");
    if (!Array.isArray(raw)) throw new BankProviderError("other", 200, "unexpected_shape");
    return raw.map(parseTellerAccount).filter((a): a is BankAccount => a !== null);
  }

  return {
    name: "teller",

    async exchangeEnrollment(payload, ctx): Promise<Enrollment> {
      const r = connectPayload.safeParse(payload);
      if (!r.success) throw new BankProviderError("bad_request", 400, "invalid_enrollment");
      const p = r.data;
      if (signingKey) {
        // Binds the enrollment to the Connect session we started for this user.
        if (!ctx.nonce || !p.signatures?.length) throw new BankProviderError("bad_request", 400, "unsigned_enrollment");
        const ok = verifyConnectSignatures(
          { nonce: ctx.nonce, accessToken: p.accessToken, userId: p.user.id, enrollmentId: p.enrollment.id, environment: cfg.environment, signatures: p.signatures },
          signingKey,
        );
        if (!ok) throw new BankProviderError("bad_request", 400, "bad_enrollment_signature");
      }
      // Teller hands the access token straight to Connect: there is no public-token exchange.
      return { accessToken: p.accessToken, itemId: p.enrollment.id, providerUserId: p.user.id, institutionName: p.enrollment.institution?.name?.trim() || null };
    },

    listAccounts,

    async syncTransactions(token, cursor, today, known): Promise<SyncResult> {
      const accounts = (known ?? (await listAccounts(token))).filter((a) => a.open);
      const start = cursor && /^\d{4}-\d{2}-\d{2}$/.test(cursor) ? addDays(cursor, -REWINDOW_DAYS) : addDays(today, -INITIAL_DAYS);
      const out: BankTxn[] = [];
      const complete: string[] = [];
      for (const a of accounts) {
        let fromId: string | null = null;
        let pages = 0;
        let full = false;
        for (;;) {
          const qs = new URLSearchParams({ start_date: start, end_date: today, count: String(PAGE_SIZE) });
          if (fromId) qs.set("from_id", fromId);
          let page: unknown;
          try {
            page = await call(token, "GET", `/accounts/${encodeURIComponent(a.id)}/transactions?${qs}`);
          } catch (err) {
            if (err instanceof BankProviderError && err.kind === "gone") break; // closed since listAccounts
            throw err;
          }
          if (!Array.isArray(page)) throw new BankProviderError("other", 200, "unexpected_shape");
          for (const raw of page) {
            const t = parseTellerTransaction(raw);
            // 0012: pending rows too (flagged). A pending row missing later (posted under a new id) falls out of the complete window.
            if (t && t.postedOn >= start && t.postedOn <= today) out.push(t);
          }
          pages++;
          if (page.length < PAGE_SIZE) {
            full = true;
            break;
          }
          if (pages >= MAX_PAGES) break;
          const last = page[page.length - 1] as { id?: unknown };
          if (typeof last?.id !== "string") break;
          fromId = last.id;
        }
        if (full) complete.push(a.id);
      }
      return { transactions: out, removedIds: [], completeWindow: complete.length ? { start, end: today, accountIds: complete } : null, nextCursor: today };
    },

    verifyWebhook(rawBody, headers, nowSeconds) {
      const h = headers["teller-signature"];
      const header = Array.isArray(h) ? h[0] : h;
      if (!verifyTellerSignature(rawBody, header, cfg.webhookSecrets, nowSeconds)) return null;
      return tellerEventFrom(rawBody);
    },

    async revoke(token) {
      try {
        await call(token, "DELETE", "/accounts");
      } catch (err) {
        // Already gone at Teller (disconnected / revoked token): nothing left to stop.
        if (err instanceof BankProviderError && (err.status === 404 || err.status === 403)) return;
        throw err;
      }
    },
  };
}

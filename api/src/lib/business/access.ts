// Accountant access (0006): who may read an owner's business data, and which
// routes that read may use. Pure module (no env/db): the DB lookups are
// injected, so the guard is tested with Fastify inject and no Postgres.
//
// An accountant acts on an owner's data ONLY with the `X-SpendVault-Client:
// <ownerId>` header. With it, a request is allowed only when it is a GET/HEAD
// on a route in ACCOUNTANT_ROUTES and an active grant exists. Every write is
// 403 `accountant_read_only` before anything else is looked at. Without the
// header the accountant is just a user reading their own data, so the
// owner's rows stay 404 as everywhere else.

import type { FastifyReply, FastifyRequest } from "fastify";
import type { BizUse } from "./scheduleC.js";

export const CLIENT_HEADER = "x-spendvault-client";

/** The ONLY routes an accountant may call for a client (all reads of business-marked data). */
export const ACCOUNTANT_ROUTES: ReadonlySet<string> = new Set([
  "/business/profile",
  "/business/lines",
  "/business/transactions",
  "/business/summary",
  "/business/schedule-c",
  "/business/receipts/:id",
  "/business/receipts/:id/image",
  "/business/export/quickbooks.csv",
  "/business/export/xero.csv",
  "/business/export/accountant.csv",
]);

const READ_METHODS = new Set(["GET", "HEAD"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Viewer = { role: "owner"; userId: string } | { role: "accountant"; userId: string; ownerId: string; grantId: string };

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the accountant guard when X-SpendVault-Client is present and allowed. */
    accountantFor?: { ownerId: string; grantId: string };
  }
}

export type GuardDecision =
  | { ok: true }
  | { ok: false; status: 401 | 403 | 404; error: "not_authenticated" | "accountant_read_only" | "accountant_route_not_allowed" | "not_found" };

/** The pure part: method + route + caller → allowed so far? (The grant lookup comes after.) */
export function precheck(method: string, routeUrl: string | undefined, userId: string | undefined, ownerId: string): GuardDecision {
  if (!userId) return { ok: false, status: 401, error: "not_authenticated" };
  if (!READ_METHODS.has(method.toUpperCase())) return { ok: false, status: 403, error: "accountant_read_only" };
  if (!routeUrl || !ACCOUNTANT_ROUTES.has(routeUrl)) return { ok: false, status: 403, error: "accountant_route_not_allowed" };
  if (!UUID.test(ownerId) || ownerId.toLowerCase() === userId.toLowerCase()) return { ok: false, status: 404, error: "not_found" };
  return { ok: true };
}

export type GrantLookup = (ownerId: string, accountantUserId: string) => Promise<{ id: string } | null>;

/**
 * onRequest hook (register after the auth plugin). `lookup` finds an active
 * (accepted, not revoked) grant; `touch` records last access (fail-soft).
 */
export function accountantGuard(lookup: GrantLookup, touch: (grantId: string) => Promise<void>) {
  return async function guard(req: FastifyRequest, reply: FastifyReply) {
    const raw = req.headers[CLIENT_HEADER];
    if (raw === undefined) return;
    const ownerId = (Array.isArray(raw) ? raw[0] : raw).trim();
    const pre = precheck(req.method, req.routeOptions?.url, req.userId, ownerId);
    if (!pre.ok) return reply.code(pre.status).send({ error: pre.error, code: pre.status === 403 ? "FORBIDDEN" : pre.status === 404 ? "NOT_FOUND" : undefined });
    const grant = await lookup(ownerId, req.userId!);
    if (!grant) return reply.code(404).send({ error: "not_found", code: "NOT_FOUND" });
    req.accountantFor = { ownerId, grantId: grant.id };
    void touch(grant.id).catch(() => undefined);
  };
}

/** Whose data a business route reads, and as whom. */
export function viewerOf(req: Pick<FastifyRequest, "userId" | "accountantFor">): Viewer {
  return req.accountantFor
    ? { role: "accountant", userId: req.userId!, ownerId: req.accountantFor.ownerId, grantId: req.accountantFor.grantId }
    : { role: "owner", userId: req.userId! };
}

export const dataUserId = (v: Viewer) => (v.role === "accountant" ? v.ownerId : v.userId);

/** Markers a viewer may see. Accountants: business and split only, never personal or unmarked. */
export function visibleUses(v: Viewer): ReadonlyArray<BizUse | "unmarked"> {
  return v.role === "accountant" ? ["business", "split"] : ["business", "split", "personal", "unmarked"];
}

export const canSee = (v: Viewer, use: BizUse | null) => visibleUses(v).includes(use ?? "unmarked");

// ---------------------------------------------------------------- invites

export const ACCOUNTANT_INVITE_TTL_MS = 14 * 24 * 3_600_000;
export const MAX_ACCOUNTANTS = 5;

export type GrantStatus = "pending" | "expired" | "active" | "revoked";

export function grantStatus(g: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date }, now: Date = new Date()): GrantStatus {
  if (g.revokedAt) return "revoked";
  if (g.acceptedAt) return "active";
  return g.expiresAt.getTime() > now.getTime() ? "pending" : "expired";
}

export type AcceptCheck = { ok: true } | { ok: false; code: "invalid_or_expired_token" | "wrong_account" | "cannot_accept_own_invite" };

export function checkAccountantInvite(
  g: { email: string; ownerId: string; expiresAt: Date; acceptedAt: Date | null; revokedAt: Date | null } | null,
  user: { id: string; email: string },
  now: Date = new Date(),
): AcceptCheck {
  if (!g || g.revokedAt || g.acceptedAt || g.expiresAt.getTime() <= now.getTime()) return { ok: false, code: "invalid_or_expired_token" };
  if (g.ownerId === user.id) return { ok: false, code: "cannot_accept_own_invite" };
  if (g.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) return { ok: false, code: "wrong_account" };
  return { ok: true };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim().slice(0, 120);

/** The invite email: names and the link only, never any financial data. */
export function accountantInviteMail(to: string, ownerName: string, businessName: string, url: string) {
  const who = oneLine(ownerName) || "A SpendVault user";
  const biz = oneLine(businessName) || `${who}'s business`;
  const text =
    `${who} invited you to view the business records of ${biz} on SpendVault, read-only.\n\n` +
    `You'll see only transactions they marked as business, their receipts, a Schedule C summary and CSV exports for QuickBooks, Xero or your own sheet. ` +
    `You can't change anything, and you won't see their personal spending, statements or passwords. They can remove your access at any time.\n\n` +
    `Accept: ${url}\n\nThe link works for 14 days and only when you're signed in to SpendVault with this email address (creating an account is free). ` +
    `If you don't know ${who}, ignore this email.\n`;
  return {
    to,
    subject: `${who} shared ${biz}'s business records with you`,
    text,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;max-width:560px;font-size:15px;line-height:1.5">
  <p><b>${esc(who)}</b> invited you to view the business records of <b>${esc(biz)}</b> on SpendVault, read-only.</p>
  <p>You'll see only transactions they marked as business, their receipts, a Schedule C summary and CSV exports for QuickBooks, Xero or your own sheet. You can't change anything, and you won't see their personal spending, statements or passwords. They can remove your access at any time.</p>
  <p><a href="${esc(url)}" style="display:inline-block;background:#f59e0b;color:#111827;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:600">Accept and view</a></p>
  <p style="color:#6b7280;font-size:13px">Button not working? Copy this link:<br><span style="word-break:break-all">${esc(url)}</span></p>
  <p style="color:#6b7280;font-size:13px">The link works for 14 days and only when you're signed in to SpendVault with this email address (creating an account is free). If you don't know ${esc(who)}, ignore this email.</p>
</div>`,
  };
}

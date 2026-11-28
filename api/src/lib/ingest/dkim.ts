// Our own DKIM check, for mails whose receiving-server verdict didn't reach us.
//
// Cloudflare's Email Routing → Worker hop does not always carry a usable
// Authentication-Results header (some deliveries only have an ARC header with
// `arc=none`), so when no trusted verdict is present we verify the DKIM
// signature ourselves: a signature that passes, made by the From domain
// (aligned), cannot be forged without that domain's private key. DNS lookups;
// `resolver` is injectable for tests.
import { dkimVerify, type DNSResolver } from "mailauth";
import { authenticatedFor, trustedVerdict, type HeaderLine } from "./authResults.js";
import { CONFIRMATION_SENDER_DOMAIN, type ForwardingConfirmation } from "./classify.js";

const TIMEOUT_MS = 10_000;

/** Domains with a passing, From-aligned DKIM signature on `raw`. Never throws; [] on any error or timeout. */
export async function alignedDkimDomains(raw: Buffer, resolver?: DNSResolver): Promise<string[]> {
  try {
    const run = dkimVerify(raw, resolver ? { resolver } : {});
    const timeout = new Promise<null>((r) => setTimeout(() => r(null), TIMEOUT_MS).unref?.());
    const res = await Promise.race([run, timeout]);
    if (!res) return [];
    return res.results
      .filter((x) => x.status?.result === "pass" && x.status.aligned)
      .map((x) => String(x.signingDomain ?? "").toLowerCase())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export const dkimCovers = (domains: string[], domain: string) => domains.some((d) => d === domain || d.endsWith(`.${domain}`));

/**
 * Is this "confirm forwarding" mail really from `provider`? The From domain
 * must be the provider's, and either the trusted receiving-server verdict
 * passes for it, or (when that verdict is missing/empty and DMARC didn't fail)
 * our own DKIM check finds a passing, aligned signature by that domain.
 */
export async function confirmationAuthentic(
  args: { raw: Buffer; headerLines: readonly HeaderLine[]; from: string | null; provider: ForwardingConfirmation["provider"] },
  resolver?: DNSResolver,
): Promise<{ ok: boolean; via: "auth_results" | "dkim" | null; trustedHeader: boolean }> {
  const fromDomain = args.from?.toLowerCase().split("@")[1] ?? "";
  const domain = CONFIRMATION_SENDER_DOMAIN[args.provider].find((d) => fromDomain === d || fromDomain.endsWith(`.${d}`));
  const verdict = trustedVerdict(args.headerLines);
  const trustedHeader = Boolean(verdict.authservId);
  if (!domain) return { ok: false, via: null, trustedHeader };
  if (authenticatedFor(verdict, domain)) return { ok: true, via: "auth_results", trustedHeader };
  if (verdict.dmarc === "fail") return { ok: false, via: null, trustedHeader };
  if (dkimCovers(await alignedDkimDomains(args.raw, resolver), domain)) return { ok: true, via: "dkim", trustedHeader };
  return { ok: false, via: null, trustedHeader };
}

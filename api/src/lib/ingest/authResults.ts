// Sender authentication from the receiving server's own verdict. Pure module.
//
// Cloudflare Email Routing checks SPF/DKIM/DMARC on the way in and PREPENDS
// an `Authentication-Results: mx.cloudflare.net; ...` header (plus an ARC
// copy). Anything below it came from the sender, who can write whatever they
// like, so only the TOPMOST header of each kind is read, and only when its
// authserv-id is one we trust. No trusted verdict at all = not authenticated
// (fail closed).

export type AuthVerdict = {
  /** The authserv-id of the header we read, or null when none was trusted. */
  authservId: string | null;
  spf: string | null; // pass | fail | softfail | neutral | none | ...
  spfDomain: string | null; // smtp.mailfrom domain
  dkimPassDomains: string[]; // header.d of every dkim=pass
  dmarc: string | null;
  dmarcDomain: string | null; // header.from
};

export const DEFAULT_TRUSTED_AUTHSERV_IDS = ["mx.cloudflare.net"];

export type HeaderLine = { key: string; line: string };

const EMPTY: AuthVerdict = { authservId: null, spf: null, spfDomain: null, dkimPassDomains: [], dmarc: null, dmarcDomain: null };

/** The value of a raw header line ("Key: value", folded lines unfolded). */
function valueOf(line: string): string {
  const unfolded = line.replace(/\r?\n[ \t]+/g, " ");
  const i = unfolded.indexOf(":");
  return (i < 0 ? unfolded : unfolded.slice(i + 1)).trim();
}

const domainOf = (v: string | undefined) => {
  if (!v) return null;
  const s = v.replace(/^["<]+|[">]+$/g, "").toLowerCase();
  return (s.includes("@") ? s.slice(s.lastIndexOf("@") + 1) : s) || null;
};

/** Parse one Authentication-Results value (RFC 8601). ARC copies start with "i=N;". */
export function parseAuthResults(value: string): AuthVerdict {
  const v = value.replace(/\([^()]*\)/g, " ").replace(/\s+/g, " ").trim();
  const parts = v.split(";").map((p) => p.trim()).filter(Boolean);
  if (/^i=\d+$/i.test(parts[0] ?? "")) parts.shift();
  const authservId = (parts.shift() ?? "").split(/\s+/)[0].toLowerCase() || null;
  const out: AuthVerdict = { ...EMPTY, authservId, dkimPassDomains: [] };
  for (const p of parts) {
    const m = p.match(/^(spf|dkim|dmarc)\s*=\s*([a-z]+)(.*)$/i);
    if (!m) continue;
    const method = m[1].toLowerCase();
    const result = m[2].toLowerCase();
    const props = Object.fromEntries([...m[3].matchAll(/([a-z]+\.[a-z-]+)\s*=\s*("[^"]*"|[^\s;]+)/gi)].map((x) => [x[1].toLowerCase(), x[2]]));
    if (method === "spf" && out.spf === null) {
      out.spf = result;
      out.spfDomain = domainOf(props["smtp.mailfrom"] ?? props["smtp.helo"]);
    } else if (method === "dkim" && result === "pass") {
      const d = domainOf(props["header.d"] ?? props["header.i"]);
      if (d) out.dkimPassDomains.push(d);
    } else if (method === "dmarc" && out.dmarc === null) {
      out.dmarc = result;
      out.dmarcDomain = domainOf(props["header.from"]);
    }
  }
  return out;
}

/**
 * The trusted verdict for a message: its topmost Authentication-Results, else
 * its topmost ARC-Authentication-Results, provided the authserv-id is trusted.
 * `headerLines` in message order (mailparser's `headerLines`).
 */
export function trustedVerdict(headerLines: readonly HeaderLine[], trusted: string[] = DEFAULT_TRUSTED_AUTHSERV_IDS): AuthVerdict {
  const ids = trusted.map((t) => t.trim().toLowerCase()).filter(Boolean);
  for (const key of ["authentication-results", "arc-authentication-results"]) {
    const top = headerLines.find((h) => h.key.toLowerCase() === key);
    if (!top) continue;
    const parsed = parseAuthResults(valueOf(top.line));
    // Topmost only: a forged copy further down never counts, and neither does
    // a topmost one from a server we don't run behind.
    return parsed.authservId && ids.includes(parsed.authservId) ? parsed : EMPTY;
  }
  return EMPTY;
}

const within = (d: string | null, domain: string) => !!d && (d === domain || d.endsWith(`.${domain}`));

/**
 * Did `domain` really send this? DMARC must not fail, and either DKIM passed
 * for the domain (or a subdomain) or SPF passed for it.
 */
export function authenticatedFor(v: AuthVerdict, domain: string): boolean {
  if (!v.authservId) return false;
  if (v.dmarc && !["pass", "none", "bestguesspass"].includes(v.dmarc)) return false;
  const dkim = v.dkimPassDomains.some((d) => within(d, domain));
  const spf = v.spf === "pass" && within(v.spfDomain, domain);
  return dkim || spf;
}

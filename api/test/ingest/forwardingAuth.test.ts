import { generateKeyPairSync } from "node:crypto";
import { dkimSign } from "mailauth";
import { simpleParser } from "mailparser";
import { describe, expect, it } from "vitest";
import { authenticatedFor, parseAuthResults, trustedVerdict } from "../../src/lib/ingest/authResults.js";
import { CONFIRMATION_SENDER_DOMAIN, detectForwardingConfirmation, safeConfirmUrl } from "../../src/lib/ingest/classify.js";
import { confirmationAuthentic } from "../../src/lib/ingest/dkim.js";

// Fabricated Gmail forwarding confirmation (same shape as Google's real one).
const BODY = [
  "user@example.com has requested to automatically forward mail to your email",
  "address vault+abc123@in.spendvault.3pandalabs.com.",
  "Confirmation code: 123456789",
  "",
  "To allow user@example.com to automatically forward mail to your address,",
  "please click the link below to confirm the request:",
  "",
  "https://mail-settings.google.com/mail/vf-%5BANGjdJ_fake%5D-fakefake",
].join("\r\n");

const CF_PASS =
  "Authentication-Results: mx.cloudflare.net;\r\n\tdkim=pass header.d=google.com header.s=20230601 header.b=AbCdEf;\r\n\tdmarc=pass header.from=google.com policy.dmarc=reject;\r\n\tspf=pass (mx.cloudflare.net: domain of forwarding-noreply@google.com designates 209.85.0.1 as permitted sender) smtp.mailfrom=forwarding-noreply@google.com";
const CF_FAIL = "Authentication-Results: mx.cloudflare.net; dkim=none; dmarc=fail header.from=google.com policy.dmarc=reject; spf=fail smtp.mailfrom=attacker.example";
const FORGED_PASS = "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=google.com; dmarc=pass header.from=google.com; spf=pass smtp.mailfrom=google.com";

function raw(authHeaders: string[], from = "Gmail Team <forwarding-noreply@google.com>") {
  return Buffer.from(
    [
      ...authHeaders,
      "Received: from mail-sor-f41.google.com (mail-sor-f41.google.com [209.85.0.1])",
      `From: ${from}`,
      "To: vault+abc123@in.spendvault.3pandalabs.com",
      "Subject: (#123456789) Gmail Forwarding Confirmation - Receive Mail from user@example.com",
      "Date: Fri, 27 Nov 2026 10:00:00 +0000",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      BODY,
    ].join("\r\n"),
  );
}

async function verdictOf(buf: Buffer) {
  const mail = await simpleParser(buf);
  const from = mail.from?.value[0]?.address ?? "";
  const conf = detectForwardingConfirmation(from, mail.subject ?? null, mail.text ?? null);
  const v = trustedVerdict(mail.headerLines);
  return { conf, v, ok: !!conf && authenticatedFor(v, CONFIRMATION_SENDER_DOMAIN.gmail[0]) && from.endsWith("@google.com") };
}

describe("Gmail forwarding confirmation", () => {
  it("extracts code, link and the forwarding mailbox", async () => {
    const { conf, ok } = await verdictOf(raw([CF_PASS]));
    expect(conf).toEqual({
      provider: "gmail",
      code: "123456789",
      forwardFrom: "user@example.com",
      confirmUrl: "https://mail-settings.google.com/mail/vf-%5BANGjdJ_fake%5D-fakefake",
    });
    expect(ok).toBe(true);
  });

  it("rejects a forged confirmation with no authentication results at all", async () => {
    const { conf, v, ok } = await verdictOf(raw([]));
    expect(conf?.provider).toBe("gmail"); // it LOOKS like one...
    expect(v.authservId).toBeNull();
    expect(ok).toBe(false); // ...but isn't trusted
  });

  it("rejects a forged 'pass' header hidden under Cloudflare's real failing verdict", async () => {
    const { ok, v } = await verdictOf(raw([CF_FAIL, FORGED_PASS]));
    expect(v.dmarc).toBe("fail");
    expect(ok).toBe(false);
  });

  it("rejects a topmost verdict from a server we don't run behind", async () => {
    const { ok } = await verdictOf(raw([FORGED_PASS.replace("mx.cloudflare.net", "mx.attacker.example")]));
    expect(ok).toBe(false);
  });

  it("rejects a pass for some other domain", async () => {
    const other = "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=attacker.example; spf=pass smtp.mailfrom=attacker.example; dmarc=none";
    const { ok } = await verdictOf(raw([other]));
    expect(ok).toBe(false);
  });

  it("falls back to the ARC copy when there is no plain header", async () => {
    const arc = CF_PASS.replace("Authentication-Results: mx.cloudflare.net;", "ARC-Authentication-Results: i=1; mx.cloudflare.net;");
    const { ok } = await verdictOf(raw([arc]));
    expect(ok).toBe(true);
  });

  it("parses RFC 8601 results", () => {
    const v = parseAuthResults("mx.cloudflare.net; dkim=pass header.d=google.com; dkim=pass header.d=gmail.com; spf=softfail smtp.mailfrom=x@y.example; dmarc=pass header.from=google.com");
    expect(v).toMatchObject({ authservId: "mx.cloudflare.net", spf: "softfail", spfDomain: "y.example", dkimPassDomains: ["google.com", "gmail.com"], dmarc: "pass" });
    expect(authenticatedFor(v, "google.com")).toBe(true);
    expect(authenticatedFor({ ...v, dkimPassDomains: [] }, "google.com")).toBe(false);
  });

  it("only shows https Google links", () => {
    expect(safeConfirmUrl("gmail", "https://mail-settings.google.com/mail/vf-x")).toBe("https://mail-settings.google.com/mail/vf-x");
    expect(safeConfirmUrl("gmail", "http://mail-settings.google.com/mail/vf-x")).toBeNull();
    expect(safeConfirmUrl("gmail", "https://google.com.attacker.example/x")).toBeNull();
    expect(safeConfirmUrl("gmail", null)).toBeNull();
  });
});

// Our own DKIM check, for deliveries where Cloudflare's verdict didn't reach the Worker.
describe("Gmail confirmation without a Cloudflare verdict (own DKIM check)", () => {
  // A throwaway key standing in for google.com's: the test resolver serves its public half.
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const p = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const resolver = async (name: string, type: string) => {
    if (type === "TXT" && name === "test1._domainkey.google.com") return [[`v=DKIM1; k=rsa; p=${p}`]];
    const err = Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    throw err;
  };
  async function signed(buf: Buffer, signingDomain = "google.com") {
    const res = await dkimSign(buf, { canonicalization: "relaxed/relaxed", signatureData: [{ signingDomain, selector: "test1", privateKey: pem }] });
    return Buffer.concat([Buffer.from(res.signatures), buf]);
  }
  async function check(buf: Buffer) {
    const mail = await simpleParser(buf);
    return confirmationAuthentic({ raw: buf, headerLines: mail.headerLines, from: mail.from?.value[0]?.address ?? null, provider: "gmail" }, resolver);
  }

  it("accepts a correctly signed google.com confirmation", async () => {
    expect(await check(await signed(raw([])))).toMatchObject({ ok: true, via: "dkim" });
  });

  it("accepts it when Cloudflare's only header is an empty ARC verdict", async () => {
    expect(await check(await signed(raw(["ARC-Authentication-Results: i=1; mx.cloudflare.net; arc=none"])))).toMatchObject({ ok: true, via: "dkim" });
  });

  it("rejects a forged confirmation: unsigned, no verdict", async () => {
    expect(await check(raw([]))).toMatchObject({ ok: false });
  });

  it("rejects a forged confirmation whose body was changed after signing (e.g. a swapped link)", async () => {
    const good = (await signed(raw([]))).toString("latin1");
    const tampered = Buffer.from(good.replace("vf-%5BANGjdJ_fake%5D-fakefake", "phish"), "latin1");
    expect(await check(tampered)).toMatchObject({ ok: false });
  });

  it("rejects a valid signature by someone else's domain", async () => {
    expect(await check(await signed(raw([]), "attacker.example"))).toMatchObject({ ok: false });
  });

  it("rejects even a valid signature when Cloudflare says DMARC failed", async () => {
    expect(await check(await signed(raw([CF_FAIL])))).toMatchObject({ ok: false });
  });

  it("rejects a From that isn't Google, whatever the verdict", async () => {
    expect(await check(raw([CF_PASS], "Gmail Team <forwarding-noreply@google.com.attacker.example>"))).toMatchObject({ ok: false });
  });

  it("accepts Cloudflare's passing verdict without needing DNS", async () => {
    expect(await check(raw([CF_PASS]))).toMatchObject({ ok: true, via: "auth_results" });
  });
});

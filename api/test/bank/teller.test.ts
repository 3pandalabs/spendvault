import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  classifyTellerError,
  createTellerProvider,
  PAGE_SIZE,
  parseTellerAccount,
  parseTellerTransaction,
  tellerEventFrom,
  verifyConnectSignatures,
  verifyTellerSignature,
} from "../../src/lib/bank/teller.js";
import { BankProviderError, type HttpRequest, type Transport } from "../../src/lib/bank/types.js";
import { ACCOUNTS, CARD_TXNS, CHECKING_TXNS, CONNECT_SUCCESS, WEBHOOK_DISCONNECTED, WEBHOOK_TXNS } from "../fixtures/teller.js";

const TOKEN = CONNECT_SUCCESS.accessToken;
const SECRET = "whsec_fake_secret";

function fakeTeller(routes: Record<string, { status: number; body: unknown }>, seen: HttpRequest[] = []): Transport {
  return async (req) => {
    seen.push(req);
    const path = req.url.replace("https://api.teller.io", "");
    const key = Object.keys(routes).find((k) => path === k || path.startsWith(`${k}?`));
    if (!key) return { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "nope" } }) };
    const r = routes[key];
    return { status: r.status, body: r.body === null ? "" : JSON.stringify(r.body) };
  };
}

const provider = (t: Transport, signingKey?: string) => createTellerProvider({ applicationId: "app_fake", environment: "sandbox", webhookSecrets: [SECRET], signingKey, transport: t });

describe("teller: parsing (fabricated fixtures shaped like the docs)", () => {
  it("maps accounts: credit → credit_card, depository → bank, last 4, closed", () => {
    const [card, checking, savings] = ACCOUNTS.map(parseTellerAccount);
    expect(card).toMatchObject({ id: "acc_fake001", itemId: "enr_fake001", institutionId: "chase", kind: "credit_card", last4: "4242", currency: "USD", open: true });
    expect(checking).toMatchObject({ kind: "bank", last4: "0099", name: "Total Checking" });
    expect(savings?.open).toBe(false);
    expect(parseTellerAccount({ id: "x" })).toBeNull();
  });

  it("maps transactions: negative = debit, positive = credit, counterparty = merchant, pending flagged", () => {
    const [coffee, amazon, payment, pending] = CARD_TXNS.map(parseTellerTransaction);
    expect(coffee).toMatchObject({ id: "txn_fake101", accountId: "acc_fake001", postedOn: "2026-11-20", amount: 86.46, direction: "debit", merchant: "Starbucks", categoryHint: "dining", pending: false });
    expect(amazon).toMatchObject({ amount: 42.47, direction: "debit", merchant: "Amazon" });
    expect(payment).toMatchObject({ amount: 250, direction: "credit", merchant: null });
    expect(pending?.pending).toBe(true);
    expect(parseTellerTransaction(CHECKING_TXNS[0])).toMatchObject({ direction: "credit", amount: 2500 });
    expect(parseTellerTransaction({ ...CARD_TXNS[0], amount: "0.00" })).toBeNull();
    expect(parseTellerTransaction({ ...CARD_TXNS[0], date: "20/11/2026" })).toBeNull();
  });

  it("classifies errors: disconnected → reauth, closed → gone, 5xx → unavailable", () => {
    expect(classifyTellerError(404, "enrollment.disconnected.user_action.mfa_required")).toBe("reauth");
    expect(classifyTellerError(403, null)).toBe("reauth");
    expect(classifyTellerError(410, "account.closed")).toBe("gone");
    expect(classifyTellerError(429, null)).toBe("rate_limited");
    expect(classifyTellerError(502, null)).toBe("unavailable");
    expect(classifyTellerError(400, null)).toBe("bad_request");
  });
});

describe("teller: provider over a fake transport", () => {
  it("sends HTTP Basic with the token as username and an empty password", async () => {
    const seen: HttpRequest[] = [];
    const accts = await provider(fakeTeller({ "/accounts": { status: 200, body: ACCOUNTS } }, seen)).listAccounts(TOKEN);
    expect(accts).toHaveLength(3);
    expect(seen[0].headers.authorization).toBe(`Basic ${Buffer.from(`${TOKEN}:`).toString("base64")}`);
  });

  it("syncs posted + pending rows of open accounts, skips closed, reports a complete window", async () => {
    const seen: HttpRequest[] = [];
    const p = provider(
      fakeTeller(
        {
          "/accounts": { status: 200, body: ACCOUNTS },
          "/accounts/acc_fake001/transactions": { status: 200, body: CARD_TXNS },
          "/accounts/acc_fake002/transactions": { status: 200, body: CHECKING_TXNS },
        },
        seen,
      ),
    );
    const res = await p.syncTransactions(TOKEN, "2026-11-25", "2026-11-28");
    expect(res.transactions.map((t) => t.id).sort()).toEqual(["txn_fake101", "txn_fake102", "txn_fake103", "txn_fake104"]);
    expect(res.transactions.find((t) => t.id === "txn_fake104")!.pending).toBe(true);
    // 10-day rewind before the cursor; payroll on 11-10 is outside it.
    const q = new URL(seen.find((r) => r.url.includes("acc_fake001/transactions"))!.url).searchParams;
    expect(q.get("start_date")).toBe("2026-11-15");
    expect(q.get("end_date")).toBe("2026-11-28");
    expect(seen.some((r) => r.url.includes("acc_fake003"))).toBe(false);
    expect(res.completeWindow).toEqual({ start: "2026-11-15", end: "2026-11-28", accountIds: ["acc_fake001", "acc_fake002"] });
    expect(res.nextCursor).toBe("2026-11-28");
  });

  it("pages backwards with from_id while pages are full", async () => {
    const page1 = Array.from({ length: PAGE_SIZE }, (_, i) => ({ ...CARD_TXNS[0], id: `txn_p1_${i}` }));
    const page2 = [{ ...CARD_TXNS[1], id: "txn_p2_0" }];
    const calls: string[] = [];
    const t: Transport = async (req) => {
      calls.push(req.url);
      if (req.url.endsWith("/accounts")) return { status: 200, body: JSON.stringify([ACCOUNTS[0]]) };
      return { status: 200, body: JSON.stringify(new URL(req.url).searchParams.get("from_id") ? page2 : page1) };
    };
    const res = await provider(t).syncTransactions(TOKEN, null, "2026-11-28");
    expect(res.transactions).toHaveLength(PAGE_SIZE + 1);
    expect(new URL(calls[2]).searchParams.get("from_id")).toBe(`txn_p1_${PAGE_SIZE - 1}`);
  });

  it("a disconnected enrollment throws a reauth error that never carries the token", async () => {
    const p = provider(fakeTeller({ "/accounts": { status: 404, body: { error: { code: "enrollment.disconnected.credentials_invalid", message: "x" } } } }));
    const err = await p.listAccounts(TOKEN).catch((e) => e);
    expect(err).toBeInstanceOf(BankProviderError);
    expect(err.kind).toBe("reauth");
    expect(`${err.message} ${JSON.stringify(err)}`).not.toContain(TOKEN);
  });

  it("revoke = DELETE /accounts; an already-disconnected enrollment counts as revoked", async () => {
    const seen: HttpRequest[] = [];
    await provider(fakeTeller({ "/accounts": { status: 204, body: null } }, seen)).revoke(TOKEN);
    expect(seen[0]).toMatchObject({ method: "DELETE", url: "https://api.teller.io/accounts" });
    await expect(provider(fakeTeller({})).revoke(TOKEN)).resolves.toBeUndefined();
    await expect(provider(fakeTeller({ "/accounts": { status: 502, body: {} } })).revoke(TOKEN)).rejects.toBeInstanceOf(BankProviderError);
  });

  it("exchangeEnrollment validates the Connect payload", async () => {
    const p = provider(fakeTeller({}));
    await expect(p.exchangeEnrollment(CONNECT_SUCCESS, { nonce: null })).resolves.toEqual({ accessToken: TOKEN, itemId: "enr_fake001", providerUserId: "usr_fake001", institutionName: "Chase" });
    await expect(p.exchangeEnrollment({ ...CONNECT_SUCCESS, accessToken: "bad token!" }, { nonce: null })).rejects.toBeInstanceOf(BankProviderError);
    await expect(p.exchangeEnrollment({ enrollment: {} }, { nonce: null })).rejects.toBeInstanceOf(BankProviderError);
  });
});

describe("teller: Connect signatures (ED25519)", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const nonce = "1796500000000.aaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const msg = [nonce, TOKEN, "usr_fake001", "enr_fake001", "sandbox"].join(".");
  const good = sign(null, Buffer.from(msg), privateKey).toString("base64");

  it("accepts a valid signature, rejects a forged one or another nonce", () => {
    const base = { nonce, accessToken: TOKEN, userId: "usr_fake001", enrollmentId: "enr_fake001", environment: "sandbox" };
    expect(verifyConnectSignatures({ ...base, signatures: [good] }, publicKey)).toBe(true);
    expect(verifyConnectSignatures({ ...base, signatures: ["AAAA", good] }, publicKey)).toBe(true); // rotation: any one
    expect(verifyConnectSignatures({ ...base, nonce: `${nonce}x`, signatures: [good] }, publicKey)).toBe(false);
    const other = generateKeyPairSync("ed25519").privateKey;
    expect(verifyConnectSignatures({ ...base, signatures: [sign(null, Buffer.from(msg), other).toString("base64")] }, publicKey)).toBe(false);
  });

  it("with a signing key configured, unsigned or badly signed enrollments are refused", async () => {
    const p = provider(fakeTeller({}), pem);
    await expect(p.exchangeEnrollment({ ...CONNECT_SUCCESS, signatures: [good] }, { nonce })).resolves.toMatchObject({ itemId: "enr_fake001" });
    await expect(p.exchangeEnrollment({ ...CONNECT_SUCCESS, signatures: [] }, { nonce })).rejects.toMatchObject({ code: "unsigned_enrollment" });
    await expect(p.exchangeEnrollment({ ...CONNECT_SUCCESS, signatures: [good] }, { nonce: null })).rejects.toMatchObject({ code: "unsigned_enrollment" });
    await expect(p.exchangeEnrollment({ ...CONNECT_SUCCESS, user: { id: "usr_other" }, signatures: [good] }, { nonce })).rejects.toMatchObject({ code: "bad_enrollment_signature" });
  });
});

describe("teller: webhook signatures", () => {
  const body = JSON.stringify(WEBHOOK_TXNS);
  const now = 1_796_500_000;
  const sig = (b: string, t: number, secret = SECRET) => createHmac("sha256", secret).update(`${t}.${b}`).digest("hex");

  it("accepts a good signature (and any v1 during rotation)", () => {
    expect(verifyTellerSignature(body, `t=${now},v1=${sig(body, now)}`, [SECRET], now)).toBe(true);
    expect(verifyTellerSignature(body, `t=${now},v1=${sig(body, now, "new")},v1=${sig(body, now)}`, [SECRET], now)).toBe(true);
    expect(verifyTellerSignature(body, `t=${now},v1=${sig(body, now, "new")}`, ["old", "new"], now)).toBe(true);
  });

  it("rejects forged, tampered, stale, missing", () => {
    expect(verifyTellerSignature(body, `t=${now},v1=${sig(body, now, "attacker")}`, [SECRET], now)).toBe(false);
    expect(verifyTellerSignature(`${body} `, `t=${now},v1=${sig(body, now)}`, [SECRET], now)).toBe(false);
    expect(verifyTellerSignature(body, `t=${now - 181},v1=${sig(body, now - 181)}`, [SECRET], now)).toBe(false);
    expect(verifyTellerSignature(body, undefined, [SECRET], now)).toBe(false);
    expect(verifyTellerSignature(body, `t=${now},v1=${sig(body, now)}`, [], now)).toBe(false);
    expect(verifyTellerSignature(body, `v1=${sig(body, now)}`, [SECRET], now)).toBe(false);
  });

  it("provider.verifyWebhook reads the Teller-Signature header and maps the event", () => {
    const p = provider(fakeTeller({}));
    const t = Math.floor(Date.now() / 1000);
    expect(p.verifyWebhook(body, { "teller-signature": `t=${t},v1=${sig(body, t)}` })).toEqual({ id: "wh_fake001", type: "transactions.processed", itemId: "enr_fake001", action: "sync", reason: null });
    expect(p.verifyWebhook(body, { "teller-signature": `t=${t},v1=${"0".repeat(64)}` })).toBeNull();
    expect(tellerEventFrom(JSON.stringify(WEBHOOK_DISCONNECTED))).toMatchObject({ action: "reauth", reason: "disconnected.credentials_invalid" });
    expect(tellerEventFrom(JSON.stringify({ id: "wh_3", type: "webhook.test", payload: {} }))).toMatchObject({ action: "ignore" });
    expect(tellerEventFrom("not json")).toBeNull();
  });
});

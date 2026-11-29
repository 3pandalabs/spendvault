"use client";

// "Connect your bank (beta)": the provider window GET /bank/config names (Stripe
// Financial Connections or Teller Connect) + the connections list. Rendered only
// when GET /me says features.bankLinking (the API's BANK_LINKING flag), and the
// provider's script (js.stripe.com / cdn.teller.io) loads only when the user clicks Connect.

import { Landmark, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { ErrorText, Panel, Spinner } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { deleteBankConnection, enrollBank, errorMessage, getBankConfig, listBankConnections, startBankSession } from "@/lib/api";
import { fmtTimestamp } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import type { BankConnection } from "@/lib/types";

type TellerHandle = { open: () => void };
type TellerSetup = {
  applicationId: string;
  environment: string;
  products: string[];
  nonce: string;
  enrollmentId?: string;
  onSuccess: (enrollment: unknown) => void;
  onExit?: () => void;
};
type StripeFcResult = { financialConnectionsSession?: { id: string; accounts: unknown[] }; error?: { message?: string } };
type StripeJs = { collectFinancialConnectionsAccounts: (o: { clientSecret: string }) => Promise<StripeFcResult> };
declare global {
  interface Window {
    TellerConnect?: { setup: (o: TellerSetup) => TellerHandle };
    Stripe?: (publishableKey: string) => StripeJs;
  }
}

let scriptPromise: Promise<void> | null = null;
function loadConnect(src: string): Promise<void> {
  if (window.TellerConnect || (src.startsWith("https://js.stripe.com/") && window.Stripe)) return Promise.resolve();
  scriptPromise ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptPromise = null;
      reject(new Error("Couldn't load the bank sign-in window. Check your connection and try again."));
    };
    document.body.appendChild(s);
  });
  return scriptPromise;
}

const STATUS: Record<BankConnection["status"], { label: string; variant: "good" | "outline" | "muted" }> = {
  active: { label: "Connected", variant: "good" },
  reauth: { label: "Reconnect needed", variant: "outline" },
  error: { label: "Sync problem", variant: "outline" },
  revoked: { label: "Disconnected", variant: "muted" },
};

export function BankConnectCard() {
  const list = useAsync(listBankConnections, "bank-connections");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const saved = () => {
    setNote("Connected. Your transactions will appear in a few minutes.");
    list.reload();
  };

  async function connect(enrollmentId?: string) {
    setError(null);
    setNote(null);
    setBusy(enrollmentId ?? "connect");
    try {
      const cfg = await getBankConfig();
      await loadConnect(cfg.connectJs);
      if (cfg.provider === "stripe") {
        if (!window.Stripe) throw new Error("The bank sign-in window didn't load. Try again.");
        const { clientSecret } = await startBankSession();
        const result = await window.Stripe(cfg.publishableKey).collectFinancialConnectionsAccounts({ clientSecret });
        if (result.error) throw new Error(result.error.message || "The bank sign-in didn't finish. Try again.");
        const session = result.financialConnectionsSession;
        if (!session || !session.accounts.length) {
          setBusy(null);
          return; // closed the window without linking anything
        }
        setBusy("saving");
        await enrollBank("stripe", cfg.nonce, { sessionId: session.id });
        saved();
        setBusy(null);
        return;
      }
      if (!window.TellerConnect) throw new Error("The bank sign-in window didn't load. Try again.");
      window.TellerConnect.setup({
        applicationId: cfg.applicationId,
        environment: cfg.environment,
        products: cfg.products,
        nonce: cfg.nonce,
        ...(enrollmentId ? { enrollmentId } : {}),
        onSuccess: (enrollment) => {
          setBusy("saving");
          enrollBank("teller", cfg.nonce, enrollment)
            .then(saved)
            .catch((e) => setError(errorMessage(e)))
            .finally(() => setBusy(null));
        },
        onExit: () => setBusy(null),
      }).open();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(null);
    }
  }

  async function disconnect(c: BankConnection) {
    if (!window.confirm(`Disconnect ${c.institutionName ?? "this bank"}? We'll delete the connection. Transactions already imported stay.`)) return;
    setError(null);
    setBusy(c.id);
    try {
      await deleteBankConnection(c.id);
      setNote("Disconnected. We deleted the connection and stopped syncing.");
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  const connections = list.data?.connections ?? [];
  return (
    <Panel id="bank" className="scroll-mt-24">
      <div className="mb-4 flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-white/[0.04] text-fg-muted [&_svg]:size-4">
          <Landmark />
        </span>
        <div className="min-w-0">
          <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold">
            Connect your bank <Badge variant="outline">beta</Badge>
          </h2>
          <p className="text-sm text-fg-muted">
            Optional. Email forwarding and uploads keep working without it. Connecting syncs new card and bank transactions every day, read-only.
          </p>
        </div>
      </div>
      <ul className="mb-3 space-y-1 text-sm text-fg-muted">
        <li>We never see your bank password: you sign in with your bank in Stripe&apos;s (or Teller&apos;s) secure window, not ours.</li>
        <li>Read-only: we can&apos;t move money.</li>
        <li>You can disconnect any time. Disconnecting deletes the connection; transactions already imported stay unless you delete them.</li>
      </ul>
      {list.loading ? (
        <p className="text-sm text-fg-muted">
          <Spinner className="size-3" /> Loading connections…
        </p>
      ) : connections.length ? (
        <ul className="mb-3 divide-y divide-line rounded-xl border border-white/10">
          {connections.map((c) => {
            const s = STATUS[c.status] ?? STATUS.error;
            return (
              <li key={c.id} className="flex flex-col gap-2 px-3 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-medium">
                    {c.institutionName ?? "Bank"} <Badge variant={s.variant}>{s.label}</Badge>
                  </p>
                  <p className="text-xs text-fg-muted">
                    {c.accounts.length ? c.accounts.map((a) => `${a.label ?? (a.kind === "credit_card" ? "Card" : "Account")}${a.last4 ? ` ··${a.last4}` : ""}`).join(", ") : "No accounts yet"}
                    {" · "}Last sync {c.lastSyncedAt ? fmtTimestamp(c.lastSyncedAt) : "pending"}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  {c.status === "reauth" ? (
                    <Button size="sm" variant="outline" onClick={() => connect()} disabled={busy !== null}>
                      <RefreshCw /> Reconnect
                    </Button>
                  ) : null}
                  <Button size="sm" variant="outline" onClick={() => disconnect(c)} disabled={busy !== null}>
                    {busy === c.id ? <Spinner /> : <Trash2 />} Disconnect
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      <Button onClick={() => connect()} disabled={busy !== null}>
        {busy === "connect" || busy === "saving" ? <Spinner /> : <Landmark />} {connections.length ? "Connect another bank" : "Connect your bank"}
      </Button>
      {note ? (
        <p className="mt-2 text-sm text-emerald-200" role="status">
          {note}
        </p>
      ) : null}
      <div className="mt-2">
        <ErrorText>{error ?? (list.error ? errorMessage(list.error) : null)}</ErrorText>
      </div>
    </Panel>
  );
}

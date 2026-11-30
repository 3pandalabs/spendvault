"use client";

// "Linked accounts" (0009): accounts synced through bank linking with their latest
// balance + a "Refresh balances" button. Rendered only when GET /me says
// features.bankLinking (the API's BANK_LINKING pilot gate). Balances refresh
// automatically once a week; the button refreshes each account at most once every
// 6 hours (every refresh costs money at the bank data provider), and the API
// enforces both.

import { Building2, CreditCard, Landmark, RefreshCw, TrendingUp } from "lucide-react";
import Link from "@/components/Link";
import { useState } from "react";
import { ErrorText, Panel, PanelTitle, Spinner } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError, errorMessage, listLinkedAccounts, refreshBankBalances } from "@/lib/api";
import { fmtTimestamp, money } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import type { LinkedAccount } from "@/lib/types";
import { cn } from "@/lib/utils";

const KIND: Record<LinkedAccount["kind"], { label: string; Icon: typeof Building2 }> = {
  bank: { label: "Bank", Icon: Building2 },
  credit_card: { label: "Card", Icon: CreditCard },
  investment: { label: "Investments", Icon: TrendingUp },
};

/** Gate wrapper: nothing at all unless bank linking is on for this user. */
export function LinkedAccountsPanel(props: { onRefreshed?: () => void; className?: string }) {
  const { me } = useSession();
  if (!me.features?.bankLinking) return null;
  return <LinkedAccountsInner {...props} />;
}

function LinkedAccountsInner({ onRefreshed, className }: { onRefreshed?: () => void; className?: string }) {
  const list = useAsync(listLinkedAccounts, "linked-accounts");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const data = list.data;
  const accounts = data?.accounts ?? [];
  const hours = data?.manualRefreshHours ?? 6;
  const nextAt = data?.nextManualRefreshAt ?? null;
  // The API only sends a time when it is still in the future (and 429s a too-early click anyway).
  const waiting = nextAt !== null;
  const refreshable = accounts.some((a) => a.canRefresh && a.connectionStatus === "active");

  async function refresh() {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await refreshBankBalances();
      setNote(
        r.started
          ? `Asked your bank${r.started > 1 ? "s" : ""} for ${r.started} fresh balance${r.started > 1 ? "s" : ""}. They usually arrive within a few minutes.`
          : "Nothing to refresh right now. Your bank may not allow another refresh yet.",
      );
      list.reload();
      onRefreshed?.();
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) list.reload();
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel id="linked-accounts" className={cn("scroll-mt-24", className)}>
      <PanelTitle
        aside={
          refreshable ? (
            <Button size="sm" variant="outline" onClick={refresh} disabled={busy || waiting} title={waiting ? `Next refresh ${fmtTimestamp(nextAt)}` : undefined}>
              {busy ? <Spinner /> : <RefreshCw />} Refresh balances
            </Button>
          ) : null
        }
      >
        <span className="inline-flex items-center gap-2">
          <Landmark className="size-4" aria-hidden /> Linked accounts
        </span>
      </PanelTitle>
      {list.loading && !data ? (
        <p className="text-sm text-fg-muted">
          <Spinner className="size-3" /> Loading linked accounts…
        </p>
      ) : list.error ? (
        <ErrorText>{errorMessage(list.error)}</ErrorText>
      ) : accounts.length === 0 ? (
        <p className="text-sm text-fg-muted">
          No linked accounts yet.{" "}
          <Link href="/setup#bank" className="text-accent-strong hover:underline">
            Connect your bank
          </Link>{" "}
          to see balances here.
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {accounts.map((a) => (
            <Row key={a.id} a={a} />
          ))}
        </ul>
      )}
      {accounts.length ? (
        <p className="mt-3 text-xs text-fg-muted">
          Balances refresh automatically once a week. You can refresh each account once every {hours} hours
          {waiting ? <> (next: {fmtTimestamp(nextAt)})</> : null}. Investment accounts show their balance only; their trades aren&apos;t counted as spending.
        </p>
      ) : null}
      {note ? (
        <p className="mt-2 text-sm text-emerald-200" role="status">
          {note}
        </p>
      ) : null}
      <div className="mt-2">
        <ErrorText>{error}</ErrorText>
      </div>
    </Panel>
  );
}

function Row({ a }: { a: LinkedAccount }) {
  const k = KIND[a.kind] ?? KIND.bank;
  const owed = a.balance !== null && a.balance < 0;
  const name = [a.institutionName, a.label].filter(Boolean).join(" · ") || k.label;
  return (
    <li className="flex items-center justify-between gap-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <k.Icon className="size-4 shrink-0 text-fg-muted" aria-hidden />
        <div className="min-w-0">
          <p className={cn("flex flex-wrap items-center gap-2 text-sm font-medium", !a.includeInNetWorth && "text-fg-muted")}>
            <span className="truncate">
              {name}
              {a.last4 ? ` ··${a.last4}` : ""}
            </span>
            <Badge variant="muted">{k.label}</Badge>
          </p>
          <p className="text-xs text-fg-muted">
            {a.connectionStatus !== "active"
              ? "Reconnect needed"
              : a.refreshStatus === "pending"
                ? "Refreshing…"
                : a.balanceAsOf
                  ? `As of ${fmtTimestamp(a.balanceAsOf)}`
                  : "No balance yet"}
            {a.includeInNetWorth ? "" : " · not counted in net worth. We won't fetch the latest balance for this account until you switch it back on in Net worth."}
          </p>
        </div>
      </div>
      <span className={cn("shrink-0 text-sm font-semibold tabular", owed ? "text-red-300" : "text-down", !a.includeInNetWorth && "opacity-50")}>
        {a.balance === null ? "—" : owed ? `${money(Math.abs(a.balance), a.currency)} owed` : money(a.balance, a.currency)}
      </span>
    </li>
  );
}

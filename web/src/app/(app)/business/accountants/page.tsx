"use client";

import { Briefcase, LogOut, Mail, ShieldCheck, UserPlus, X } from "lucide-react";
import Link from "@/components/Link";
import { useState } from "react";
import { Eyebrow } from "@/components/app-ui";
import { EmptyState, ErrorText, LoadError, PageHeader, Panel, PanelTitle, Skeleton, Spinner } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorMessage, getMe, inviteAccountant, leaveClient, listAccountants, listClients, revokeAccountant } from "@/lib/api";
import { fmtDate, fmtTimestamp } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import type { AccountantGrant } from "@/lib/types";

const STATUS: Record<AccountantGrant["status"], { label: string; variant: "good" | "warn" | "muted" | "bad" }> = {
  active: { label: "Has access", variant: "good" },
  pending: { label: "Invited", variant: "warn" },
  expired: { label: "Invite expired", variant: "muted" },
  revoked: { label: "Removed", variant: "muted" },
};

export default function AccountantsPage() {
  const { me } = useSession();
  return (
    <>
      <PageHeader eyebrow="Business" title="Accountant access" subtitle="Read-only access to your business records, and the businesses that shared theirs with you." />
      <div className="max-w-2xl space-y-4">
        {me.businessMode ? <OwnerSide /> : (
          <EmptyState
            icon={<Briefcase />}
            title="Turn on business mode to share your books"
            body="In Settings, switch on “I run a business”. Then you can invite your accountant here."
            action={
              <Link href="/settings">
                <Button variant="outline">Open Settings</Button>
              </Link>
            }
          />
        )}
        {(me.accountantClients ?? 0) > 0 ? <AccountantSide /> : null}
      </div>
    </>
  );
}

function OwnerSide() {
  const grants = useAsync(listAccountants, "accountants");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);

  async function act(key: string, fn: () => Promise<unknown>, done?: string) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      grants.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  const live = grants.data?.items.filter((g) => g.status !== "revoked") ?? [];
  const old = grants.data?.items.filter((g) => g.status === "revoked") ?? [];

  return (
    <>
      <section className="spa-tile spa-glow spa-in rounded-2xl p-5 sm:p-6">
        <Eyebrow>Read-only</Eyebrow>
        <p className="spa-display mt-2 text-2xl font-bold">What your accountant sees</p>
        <ul className="mt-2 space-y-1 text-sm text-fg-muted">
          <li className="flex gap-2">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-300" aria-hidden /> Transactions you marked Business or split, with their receipts
          </li>
          <li className="flex gap-2">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-300" aria-hidden /> Your Schedule C summary and the QuickBooks, Xero and accountant CSVs
          </li>
          <li className="flex gap-2">
            <X className="mt-0.5 size-4 shrink-0 text-red-300" aria-hidden /> Never personal or unmarked spending, statements, PDF passwords or settings. They can&apos;t change anything.
          </li>
        </ul>
      </section>

      <Panel>
        <PanelTitle>
          <span className="inline-flex items-center gap-2">
            <UserPlus className="size-4" aria-hidden /> Invite your accountant
          </span>
        </PanelTitle>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!email.trim()) return;
            void act(
              "invite",
              async () => {
                const r = await inviteAccountant(email.trim());
                setEmail("");
                if (!r.emailed) throw new Error("Invite saved, but the email didn't go out. Try again in a few minutes.");
              },
              "Invite sent. The link works for 14 days.",
            );
          }}
        >
          <Input type="email" autoComplete="off" aria-label="Accountant's email" placeholder="cpa@example.com" value={email} onChange={(e) => setEmail(e.target.value)} className="min-w-0 flex-1" />
          <Button type="submit" disabled={busy !== null || !email.trim()}>
            {busy === "invite" ? <Spinner /> : <Mail />} Send invite
          </Button>
        </form>
        <p className="mt-2 text-xs text-fg-muted">They sign in (or create a free SpendVault account) with this email and press Accept. Nothing is shared until they do.</p>
        {notice ? <p className="mt-2 text-sm text-down">{notice}</p> : null}
        <ErrorText>{error}</ErrorText>
      </Panel>

      <Panel>
        <PanelTitle>People with access</PanelTitle>
        {grants.error ? (
          <LoadError error={grants.error} onRetry={grants.reload} />
        ) : !grants.data ? (
          <Skeleton className="h-24" />
        ) : live.length === 0 ? (
          <p className="text-sm text-fg-muted">No one yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {live.map((g) => (
              <li key={g.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span className="truncate">{g.accountantName ? `${g.accountantName} · ${g.email}` : g.email}</span>
                    <Badge variant={STATUS[g.status].variant}>{STATUS[g.status].label}</Badge>
                  </p>
                  <p className="text-xs text-fg-muted">
                    {g.status === "active"
                      ? `Since ${fmtDate(g.acceptedAt!.slice(0, 10))} · last viewed ${g.lastAccessAt ? fmtTimestamp(g.lastAccessAt) : "never"}`
                      : g.status === "pending"
                        ? `Invited ${fmtDate(g.invitedAt.slice(0, 10))} · link expires ${fmtDate(g.expiresAt.slice(0, 10))}`
                        : `Invited ${fmtDate(g.invitedAt.slice(0, 10))}`}
                  </p>
                </div>
                {confirm === g.id ? (
                  <span className="flex gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
                      Keep
                    </Button>
                    <Button size="sm" variant="destructive" disabled={busy !== null} onClick={() => act(g.id, () => revokeAccountant(g.id), "Access removed.").then(() => setConfirm(null))}>
                      {busy === g.id ? <Spinner /> : null} Remove access
                    </Button>
                  </span>
                ) : (
                  <Button size="sm" variant="ghost" onClick={() => setConfirm(g.id)}>
                    <X /> {g.status === "active" ? "Remove" : "Cancel"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {old.length ? <p className="mt-2 text-xs text-zinc-500">{old.length} removed earlier.</p> : null}
      </Panel>
    </>
  );
}

function AccountantSide() {
  const { setMe } = useSession();
  const clients = useAsync(listClients, "clients");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <Panel>
      <PanelTitle>Businesses you can view</PanelTitle>
      {clients.error ? (
        <LoadError error={clients.error} onRetry={clients.reload} />
      ) : !clients.data ? (
        <Skeleton className="h-16" />
      ) : (
        <ul className="divide-y divide-line">
          {clients.data.items.map((c) => (
            <li key={c.ownerId} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <div className="min-w-0 text-sm">
                <p className="font-medium">{c.businessName}</p>
                <p className="text-xs text-fg-muted">
                  {c.ownerName} · since {fmtDate(c.since.slice(0, 10))}
                </p>
              </div>
              <span className="flex gap-2">
                <Link href={`/business?client=${encodeURIComponent(c.ownerId)}`}>
                  <Button size="sm" variant="outline">
                    View
                  </Button>
                </Link>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={async () => {
                    setBusy(c.ownerId);
                    setError(null);
                    try {
                      await leaveClient(c.ownerId);
                      clients.reload();
                      getMe().then(setMe, () => undefined);
                    } catch (e) {
                      setError(errorMessage(e));
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  {busy === c.ownerId ? <Spinner /> : <LogOut />} Give back access
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <ErrorText>{error}</ErrorText>
    </Panel>
  );
}

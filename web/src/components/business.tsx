"use client";

// Business mode (0006): settings panel, marker pills + controls, the
// business-vs-personal card and the accountant "Viewing <business>" switcher.

import { Briefcase, Building2, User } from "lucide-react";
import Link from "@/components/Link";
import { useState } from "react";
import { ErrorText, Field, Panel, PanelTitle, Spinner, Toggle, selectClass } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addBusinessRule, errorMessage, getBusinessSummary, listClients, markTransactions, updateMe } from "@/lib/api";
import { money } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import type { BizUse, ScheduleCLineKey, Transaction } from "@/lib/types";
import { cn } from "@/lib/utils";

/** Schedule C lines in form order (mirrors api/src/lib/business/scheduleC.ts). */
export const SCHEDULE_C: Array<{ key: ScheduleCLineKey; line: string; label: string }> = [
  { key: "advertising", line: "8", label: "Advertising" },
  { key: "car_truck", line: "9", label: "Car and truck expenses" },
  { key: "commissions", line: "10", label: "Commissions and fees" },
  { key: "contract_labor", line: "11", label: "Contract labor" },
  { key: "insurance", line: "15", label: "Insurance (other than health)" },
  { key: "interest", line: "16", label: "Interest" },
  { key: "legal_professional", line: "17", label: "Legal and professional services" },
  { key: "office", line: "18", label: "Office expense" },
  { key: "rent", line: "20", label: "Rent or lease" },
  { key: "repairs", line: "21", label: "Repairs and maintenance" },
  { key: "supplies", line: "22", label: "Supplies" },
  { key: "taxes_licenses", line: "23", label: "Taxes and licenses" },
  { key: "travel", line: "24a", label: "Travel" },
  { key: "meals", line: "24b", label: "Meals (50%)" },
  { key: "utilities", line: "25", label: "Utilities" },
  { key: "other", line: "27a", label: "Other expenses" },
];

export const lineName = (k: ScheduleCLineKey | null | undefined) => {
  const l = SCHEDULE_C.find((x) => x.key === k);
  return l ? `L${l.line} ${l.label}` : "Not on Schedule C";
};

export const NOT_TAX_ADVICE = "Not tax advice. These are the transactions you marked as business, grouped by a default category → Schedule C mapping. Confirm with your accountant or tax preparer before you file.";

/** "Business" / "Personal" / "60% biz" pill. */
export function BizPill({ use, pct, byRule, className }: { use: BizUse | null | undefined; pct?: number | null; byRule?: boolean; className?: string }) {
  if (!use) return null;
  const tone =
    use === "business" ? "border-sky-400/30 bg-sky-400/10 text-sky-200" : use === "split" ? "border-violet-400/30 bg-violet-400/10 text-violet-200" : "border-white/15 bg-white/5 text-zinc-300";
  const label = use === "business" ? "Business" : use === "split" ? `${pct ?? 50}% biz` : "Personal";
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-px text-[10px] font-medium tracking-wide uppercase", tone, className)}
      title={byRule ? "Marked by one of your business rules" : undefined}
    >
      {use === "personal" ? <User className="size-3" aria-hidden /> : <Briefcase className="size-3" aria-hidden />}
      {label}
      {byRule ? <span className="normal-case opacity-70">· rule</span> : null}
    </span>
  );
}

/** Business / Personal / Split % / Clear buttons for one or many transactions. */
export function MarkControls({ ids, current, onDone, compact }: { ids: string[]; current?: { use: BizUse | null; pct: number | null }; onDone: (n: number) => void; compact?: boolean }) {
  const [pct, setPct] = useState(String(current?.use === "split" && current.pct ? current.pct : 50));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function mark(use: BizUse | null) {
    if (!ids.length) return;
    const p = Math.round(Number(pct));
    if (use === "split" && !(p >= 1 && p <= 99)) {
      setError("Business share has to be between 1% and 99%.");
      return;
    }
    setBusy(use ?? "clear");
    setError(null);
    try {
      const r = await markTransactions({ ids, use, ...(use === "split" ? { pct: p } : {}) });
      onDone(r.updated);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }
  const sz = compact ? "sm" : "default";
  const on = (u: BizUse) => current?.use === u;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size={sz} variant={on("business") ? "default" : "outline"} disabled={busy !== null} onClick={() => mark("business")}>
          {busy === "business" ? <Spinner /> : <Briefcase />} Business
        </Button>
        <Button size={sz} variant={on("personal") ? "default" : "outline"} disabled={busy !== null} onClick={() => mark("personal")}>
          {busy === "personal" ? <Spinner /> : <User />} Personal
        </Button>
        <span className="inline-flex items-center gap-1">
          <Input
            aria-label="Business share in percent"
            inputMode="numeric"
            className="h-9 w-16 text-center"
            value={pct}
            onChange={(e) => setPct(e.target.value.replace(/[^0-9]/g, "").slice(0, 2))}
          />
          <Button size={sz} variant={on("split") ? "default" : "outline"} disabled={busy !== null} onClick={() => mark("split")}>
            {busy === "split" ? <Spinner /> : null} % business
          </Button>
        </span>
        {current?.use || !current ? (
          <Button size={sz} variant="ghost" disabled={busy !== null} onClick={() => mark(null)}>
            {busy === "clear" ? <Spinner /> : null} Clear
          </Button>
        ) : null}
      </div>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

/** Settings: "I run a business" + business name. */
export function BusinessSettings() {
  const { me, setMe } = useSession();
  const [name, setName] = useState(me.businessName ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  async function patch(key: string, b: Parameters<typeof updateMe>[0]) {
    setBusy(key);
    setError(null);
    setSaved(false);
    try {
      setMe(await updateMe(b));
      if (key === "name") setSaved(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }
  return (
    <Panel>
      <PanelTitle>
        <span className="inline-flex items-center gap-2">
          <Building2 className="size-4" aria-hidden /> Business
        </span>
      </PanelTitle>
      <Toggle
        id="business-mode"
        label="I run a business"
        description="For sole proprietors and single-member LLCs who use the same cards for business and personal spending. Mark each charge Business, Personal or a split, see a Schedule C summary, export for QuickBooks or Xero, and give your accountant read-only access."
        checked={Boolean(me.businessMode)}
        disabled={busy === "mode"}
        onChange={(v) => patch("mode", { businessMode: v })}
      />
      {me.businessMode ? (
        <>
          <form
            className="mt-2 flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void patch("name", { businessName: name.trim() || null });
            }}
          >
            <Field label="Business name (optional)" htmlFor="business-name" className="min-w-0 flex-1" hint="Shown to your accountant and on your exports.">
              <Input id="business-name" maxLength={80} placeholder="e.g. Dana's Salon LLC" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Button type="submit" variant="outline" disabled={busy === "name" || name.trim() === (me.businessName ?? "")}>
              {busy === "name" ? <Spinner /> : null} Save
            </Button>
          </form>
          {saved ? <p className="mt-2 text-sm text-down">Saved.</p> : null}
          <p className="mt-3 text-sm">
            <Link href="/business" className="text-amber-300 hover:underline">
              Open Business →
            </Link>
          </p>
        </>
      ) : null}
      <ErrorText>{error}</ErrorText>
    </Panel>
  );
}

/** Overview card: this month's business vs personal spend. */
export function BusinessSplitCard({ month, currency }: { month: string; currency: string }) {
  const s = useAsync(() => getBusinessSummary({ month }), `biz-summary:${month}`);
  if (s.error || !s.data) return null;
  const d = s.data;
  const total = d.business + (d.personal ?? 0) + (d.unmarked ?? 0);
  const part = (v: number) => (total > 0 ? `${Math.max(2, (v / total) * 100)}%` : "0%");
  return (
    <section className="spa-tile spa-in rounded-2xl p-4 sm:p-5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="inline-flex items-center gap-2 text-base font-semibold">
          <Briefcase className="size-4 text-sky-300" aria-hidden /> Business vs personal
        </h2>
        <Link href="/business" className="text-sm text-amber-300 hover:underline">
          Business →
        </Link>
      </div>
      <div className="grid grid-cols-3 gap-3 text-sm">
        <div>
          <p className="text-xs text-fg-muted">Business</p>
          <p className="font-semibold text-sky-200">{money(d.business, currency)}</p>
        </div>
        <div>
          <p className="text-xs text-fg-muted">Personal</p>
          <p className="font-semibold">{money(d.personal ?? 0, currency)}</p>
        </div>
        <div>
          <p className="text-xs text-fg-muted">Not marked</p>
          <p className="font-semibold text-zinc-400">{money(d.unmarked ?? 0, currency)}</p>
        </div>
      </div>
      {total > 0 ? (
        <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-white/[0.06]" aria-hidden>
          <div className="bg-sky-400" style={{ width: part(d.business) }} />
          <div className="bg-zinc-300" style={{ width: part(d.personal ?? 0) }} />
          <div className="bg-white/10" style={{ width: part(d.unmarked ?? 0) }} />
        </div>
      ) : null}
      {(d.unmarkedCount ?? 0) > 0 ? (
        <p className="mt-2 text-xs text-fg-muted">
          {d.unmarkedCount} charge{d.unmarkedCount === 1 ? "" : "s"} not marked yet.{" "}
          <Link href="/transactions?biz=unmarked" className="text-amber-300 hover:underline">
            Mark them
          </Link>
        </p>
      ) : null}
    </section>
  );
}

/** "Viewing <business>" switcher for anyone with accountant access (and their own books when business mode is on). */
export function ClientSwitcher({ client, onChange }: { client: string | null; onChange: (c: string | null) => void }) {
  const { me } = useSession();
  const clients = useAsync(listClients, (me.accountantClients ?? 0) > 0 ? "clients" : null);
  const items = clients.data?.items ?? [];
  if (!items.length) return null;
  const current = items.find((c) => c.ownerId === client);
  return (
    <div className="spa-in mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-sky-400/25 bg-sky-400/[0.06] px-3 py-2 text-sm">
      <span className="text-sky-100">
        {current ? (
          <>
            Viewing <b>{current.businessName}</b> <span className="text-sky-200/70">(read-only)</span>
          </>
        ) : (
          "Viewing your own business"
        )}
      </span>
      <select
        aria-label="Switch business"
        className={`${selectClass} ml-auto h-9 w-auto min-w-0 max-w-full`}
        value={client ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
      >
        {me.businessMode ? <option value="">My own business</option> : <option value="">Pick a business</option>}
        {items.map((c) => (
          <option key={c.ownerId} value={c.ownerId}>
            {c.businessName} ({c.ownerName})
          </option>
        ))}
      </select>
    </div>
  );
}

/** One transaction's business controls: marker, Schedule C line, and "always for this merchant". */
export function BizRowPanel({ t, onDone }: { t: Transaction; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const lineValue = t.scheduleCLineOverride ?? "";
  /** `stay` keeps the panel open (to show a notice) and refreshes the list a moment later. */
  async function run(key: string, fn: () => Promise<unknown>, stay = false) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      if (stay) window.setTimeout(onDone, 1500);
      else onDone();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className="mt-2 space-y-2 rounded-lg border border-sky-400/20 bg-sky-400/[0.05] p-2.5 text-sm">
      <MarkControls compact ids={[t.id]} current={{ use: t.bizUse ?? null, pct: t.bizPct ?? null }} onDone={onDone} />
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`line-${t.id}`} className="text-xs text-fg-muted">
          Schedule C line
        </label>
        <select
          id={`line-${t.id}`}
          className={`${selectClass} h-9 w-auto min-w-0 max-w-full`}
          value={lineValue}
          disabled={busy !== null}
          onChange={(e) => run("line", () => markTransactions({ ids: [t.id], scheduleCLine: (e.target.value || null) as ScheduleCLineKey | "none" | null }))}
        >
          <option value="">By category ({lineName(t.scheduleCLineOverride ? null : t.scheduleCLine)})</option>
          {SCHEDULE_C.map((l) => (
            <option key={l.key} value={l.key}>
              L{l.line} {l.label}
            </option>
          ))}
          <option value="none">Not on Schedule C</option>
        </select>
        {t.bizUse ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onClick={() =>
              run(
                "rule",
                async () => {
                  const r = await addBusinessRule({ merchant: t.merchant, use: t.bizUse!, ...(t.bizUse === "split" ? { pct: t.bizPct ?? 50 } : {}) });
                  setNotice(`Every ${t.merchant} charge you haven't marked is now ${t.bizUse === "split" ? `${t.bizPct}% business` : t.bizUse} (${r.matched} now).`);
                },
                true,
              )
            }
          >
            {busy === "rule" ? <Spinner /> : null} Always for {t.merchant}
          </Button>
        ) : null}
      </div>
      {notice ? <p className="text-xs text-down">{notice}</p> : null}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

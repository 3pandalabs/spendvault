"use client";

import { Briefcase, Download, FileSpreadsheet, Plus, ReceiptText, Trash2, UserCheck } from "lucide-react";
import Link from "@/components/Link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Eyebrow } from "@/components/app-ui";
import { CategoryChip } from "@/components/bits";
import { BizPill, ClientSwitcher, lineName, NOT_TAX_ADVICE, SCHEDULE_C } from "@/components/business";
import { EmptyState, ErrorText, Field, LoadError, Loading, PageHeader, Panel, PanelTitle, Skeleton, Spinner, selectClass } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  addBusinessRule,
  deleteBusinessRule,
  downloadBusinessExport,
  errorMessage,
  getBusinessProfile,
  getScheduleC,
  listBusinessRules,
  listBusinessTransactions,
} from "@/lib/api";
import { fmtDate, fmtTimestamp, moneyExact } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import type { BizUse, BusinessProfile, ScheduleCLineKey } from "@/lib/types";

export default function BusinessPage() {
  return (
    <Suspense fallback={<Loading />}>
      <Business />
    </Suspense>
  );
}

function Business() {
  const { me } = useSession();
  const router = useRouter();
  const params = useSearchParams();
  const client = params.get("client");
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const hasClients = (me.accountantClients ?? 0) > 0;
  const profile = useAsync(() => getBusinessProfile(client), me.businessMode || client ? `bizprof:${client ?? "me"}` : null);

  const switchTo = (c: string | null) => router.replace(c ? `/business?client=${encodeURIComponent(c)}` : "/business");

  if (!me.businessMode && !client) {
    return (
      <>
        <PageHeader eyebrow="Business" title="Business mode" />
        <ClientSwitcher client={null} onChange={switchTo} />
        <EmptyState
          icon={<Briefcase />}
          title={hasClients ? "Pick a business above to view its records" : "Business mode is off"}
          body={
            hasClients
              ? "You have read-only accountant access. Choose a business to see its Schedule C summary, business transactions, receipts and exports."
              : "Run a business on the same cards as your personal spending? Turn on business mode in Settings to mark charges, see a Schedule C summary and export for your accountant."
          }
          action={
            <Link href="/settings">
              <Button variant="outline">Open Settings</Button>
            </Link>
          }
        />
      </>
    );
  }
  if (profile.error) return <LoadError error={profile.error} onRetry={profile.reload} />;
  if (!profile.data) return <Loading />;
  const p = profile.data;
  const years = [thisYear, thisYear - 1, thisYear - 2, thisYear - 3];

  return (
    <>
      <PageHeader
        eyebrow={p.readOnly ? "Accountant view" : "Business"}
        title={p.businessName}
        subtitle={p.readOnly ? `Read-only records shared by ${p.ownerName}. Personal spending is never shown.` : "Your business side: Schedule C summary, exports and who can see them."}
        actions={
          <select aria-label="Tax year" className={`${selectClass} w-28`} value={year} onChange={(e) => setYear(Number(e.target.value))}>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        }
      />
      <ClientSwitcher client={client} onChange={switchTo} />
      <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <ScheduleCPanel year={year} client={client} profile={p} />
        <div className="space-y-4">
          <ExportsPanel year={year} client={client} readOnly={p.readOnly} />
          {!p.readOnly ? <OwnerLinks /> : null}
        </div>
      </div>
      <div className="mt-4 space-y-4">
        <BizTransactions year={year} client={client} readOnly={p.readOnly} />
        {!p.readOnly ? <RulesPanel /> : null}
      </div>
    </>
  );
}

function ScheduleCPanel({ year, client, profile }: { year: number; client: string | null; profile: BusinessProfile }) {
  const sc = useAsync(() => getScheduleC(year, client), `sc:${client ?? "me"}:${year}`);
  const cur = profile.currency;
  return (
    <Panel className="spa-glow">
      <PanelTitle aside={<Eyebrow>Tax year {year}</Eyebrow>}>Schedule C summary</PanelTitle>
      {sc.error ? (
        <LoadError error={sc.error} onRetry={sc.reload} />
      ) : !sc.data ? (
        <Skeleton className="h-64" />
      ) : (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat label="Business expenses" value={moneyExact(sc.data.totalExpenses, cur)} />
            <Stat label="Deductible (meals at 50%)" value={moneyExact(sc.data.totalDeductible, cur)} accent />
            <Stat label="Business income marked" value={moneyExact(sc.data.grossReceipts, cur)} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[20rem] text-sm">
              <thead>
                <tr className="text-left text-xs text-fg-muted">
                  <th className="py-1.5 pr-2 font-medium">Line</th>
                  <th className="py-1.5 pr-2 font-medium">Expense</th>
                  <th className="py-1.5 pr-2 text-right font-medium">Business</th>
                  <th className="py-1.5 text-right font-medium">Deductible</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {sc.data.lines.map((l) => (
                  <tr key={l.key} className={l.amount === 0 ? "text-zinc-500" : ""}>
                    <td className="py-1.5 pr-2 font-mono text-xs">{l.line}</td>
                    <td className="py-1.5 pr-2">
                      {l.label}
                      {l.count ? <span className="ml-1 text-xs text-fg-muted">· {l.count}</span> : null}
                    </td>
                    <td className="py-1.5 pr-2 text-right tabular-nums">{moneyExact(l.amount, cur)}</td>
                    <td className="py-1.5 text-right tabular-nums">{moneyExact(l.deductible, cur)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {sc.data.unmapped.count > 0 ? (
            <p className="mt-3 text-xs text-amber-200">
              {moneyExact(sc.data.unmapped.amount, cur)} of business spend ({sc.data.unmapped.count} {sc.data.unmapped.count === 1 ? "item" : "items"}) has no Schedule C line, for example transfers or entertainment.
              {profile.readOnly ? null : " Set a line on those transactions if they belong on the form (a Zelle payment to a helper is usually contract labor)."}
            </p>
          ) : null}
          <p className="mt-3 text-xs text-fg-muted">
            Totals are in {cur} only: business mode doesn&apos;t convert currencies.
            {(sc.data.otherCurrency?.count ?? 0) > 0
              ? ` ${sc.data.otherCurrency!.count} business ${sc.data.otherCurrency!.count === 1 ? "charge" : "charges"} in ${sc.data.otherCurrency!.currencies.join(", ")} ${sc.data.otherCurrency!.count === 1 ? "is" : "are"} left out of this summary.`
              : null}
          </p>
          {(sc.data.unmarkedCount ?? 0) > 0 ? (
            <p className="mt-2 text-xs text-fg-muted">
              {sc.data.unmarkedCount} charges in {year} aren&apos;t marked business or personal yet.{" "}
              <Link href={`/transactions?biz=unmarked&from=${year}-01-01&to=${year}-12-31`} className="text-amber-300 hover:underline">
                Mark them
              </Link>
            </p>
          ) : null}
          <p className="mt-3 rounded-lg border border-amber-400/25 bg-amber-400/[0.06] p-2.5 text-xs text-amber-100">{NOT_TAX_ADVICE}</p>
        </>
      )}
    </Panel>
  );
}

function Stat({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
      <p className="text-xs text-fg-muted">{label}</p>
      <p className={accent ? "spa-display mt-1 text-lg font-bold text-emerald-200" : "spa-display mt-1 text-lg font-bold"}>{value}</p>
    </div>
  );
}

function ExportsPanel({ year, client, readOnly }: { year: number; client: string | null; readOnly: boolean }) {
  const [mode, setMode] = useState<"year" | "range">("year");
  const [from, setFrom] = useState(`${year}-01-01`);
  const [to, setTo] = useState(`${year}-12-31`);
  const [businessOnly, setBusinessOnly] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(kind: "quickbooks" | "xero" | "accountant") {
    setBusy(kind);
    setError(null);
    try {
      const range = mode === "year" ? { year } : { from, to };
      await downloadBusinessExport(kind, { ...range, businessOnly: readOnly ? true : businessOnly }, client);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }
  const btn = (kind: "quickbooks" | "xero" | "accountant", label: string, hint: string) => (
    <button type="button" className="spa-tile flex w-full items-center gap-3 rounded-xl p-3 text-left" disabled={busy !== null} onClick={() => run(kind)}>
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-amber-400/10 text-amber-300">{busy === kind ? <Spinner /> : <FileSpreadsheet className="size-4" />}</span>
      <span className="min-w-0 text-sm">
        <span className="font-medium">{label}</span>
        <span className="block text-xs text-fg-muted">{hint}</span>
      </span>
      <Download className="ml-auto size-4 text-zinc-500" aria-hidden />
    </button>
  );
  return (
    <Panel>
      <PanelTitle>Exports</PanelTitle>
      <div className="mb-3 flex flex-wrap gap-2 text-sm">
        <label className="inline-flex items-center gap-1.5">
          <input type="radio" name="range" checked={mode === "year"} onChange={() => setMode("year")} /> Tax year {year}
        </label>
        <label className="inline-flex items-center gap-1.5">
          <input type="radio" name="range" checked={mode === "range"} onChange={() => setMode("range")} /> Date range
        </label>
      </div>
      {mode === "range" ? (
        <div className="mb-3 grid grid-cols-2 gap-2">
          <Field label="From" htmlFor="exp-from">
            <Input id="exp-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="To" htmlFor="exp-to">
            <Input id="exp-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
        </div>
      ) : null}
      {!readOnly ? (
        <label className="mb-3 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={businessOnly} onChange={(e) => setBusinessOnly(e.target.checked)} /> Business only (splits export their business share)
        </label>
      ) : null}
      <div className="grid gap-2">
        {btn("quickbooks", "QuickBooks Online", "Bank upload CSV: Date, Description, Amount")}
        {btn("xero", "Xero", "Bank statement CSV: Date, Amount, Payee, Description, Reference")}
        {btn("accountant", "Accountant CSV", "Business %, Schedule C line, receipt links, notes, tags")}
      </div>
      <p className="mt-2 text-xs text-fg-muted">Files only: nothing is sent to QuickBooks or Xero. Import them there yourself.</p>
      <p className="mt-1 text-xs text-fg-muted">Base currency only: amounts are exported as the bank reported them, with no currency conversion. If you have charges in another currency, check them before you import.</p>
      <ErrorText>{error}</ErrorText>
    </Panel>
  );
}

function OwnerLinks() {
  return (
    <Panel>
      <PanelTitle>Your accountant</PanelTitle>
      <p className="text-sm text-fg-muted">Give your accountant read-only access to your business transactions, receipts, this summary and the exports. They never see personal spending, statements or passwords.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Link href="/business/accountants">
          <Button size="sm" variant="outline">
            <UserCheck /> Manage access
          </Button>
        </Link>
        <Link href="/transactions?biz=unmarked">
          <Button size="sm" variant="ghost">
            Mark transactions
          </Button>
        </Link>
      </div>
    </Panel>
  );
}

function BizTransactions({ year, client, readOnly }: { year: number; client: string | null; readOnly: boolean }) {
  const [use, setUse] = useState<"business" | "split" | "personal" | "unmarked" | "all">("business");
  const [cursor, setCursor] = useState<string | null>(null);
  const res = useAsync(() => listBusinessTransactions({ year, use, limit: 100, cursor }, client), `biztx:${client ?? "me"}:${year}:${use}:${cursor ?? ""}`);
  const receiptHref = (id: string) => (client ? `/business/receipt?id=${encodeURIComponent(id)}&client=${encodeURIComponent(client)}` : `/receipts/detail?id=${encodeURIComponent(id)}`);
  return (
    <Panel>
      <PanelTitle
        aside={
          <select aria-label="Show" className={`${selectClass} h-9 w-auto`} value={use} onChange={(e) => (setUse(e.target.value as typeof use), setCursor(null))}>
            <option value="business">Business + split</option>
            <option value="split">Split only</option>
            {!readOnly ? (
              <>
                <option value="personal">Personal</option>
                <option value="unmarked">Not marked</option>
                <option value="all">Everything</option>
              </>
            ) : null}
          </select>
        }
      >
        Transactions in {year}
      </PanelTitle>
      {res.error ? (
        <LoadError error={res.error} onRetry={res.reload} />
      ) : !res.data ? (
        <Skeleton className="h-40" />
      ) : res.data.items.length === 0 ? (
        <p className="py-4 text-sm text-fg-muted">{readOnly ? "Nothing marked as business in this year yet." : "Nothing here yet. Mark charges on the Transactions page, or add a rule below."}</p>
      ) : (
        <ul className="divide-y divide-line">
          {res.data.items.map((t) => (
            <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
              <span className="w-20 shrink-0 text-xs text-fg-muted">{fmtDate(t.postedOn)}</span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5">
                  {readOnly ? (
                    <span className="truncate font-medium">{t.merchant}</span>
                  ) : (
                    <Link href={`/transactions/detail?id=${encodeURIComponent(t.id)}`} className="truncate font-medium hover:underline">
                      {t.merchant}
                    </Link>
                  )}
                  <BizPill use={t.bizUse} pct={t.bizPct} byRule={t.bizByRule} />
                  {t.receiptId ? (
                    <Link href={receiptHref(t.receiptId)} className="inline-flex items-center gap-1 text-xs text-emerald-300 hover:underline">
                      <ReceiptText className="size-3" aria-hidden /> Receipt
                    </Link>
                  ) : null}
                </span>
                <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-fg-muted">
                  <CategoryChip category={t.category} />
                  <span>{lineName(t.scheduleCLine)}</span>
                  {t.note ? <span className="truncate">· {t.note}</span> : null}
                </span>
              </span>
              <span className="text-right tabular-nums">
                <span className={t.direction === "credit" ? "text-down" : ""}>{moneyExact(t.direction === "credit" ? -t.amount : t.amount, t.currency)}</span>
                {t.businessAmount !== null && t.businessAmount !== t.amount ? <span className="block text-xs text-sky-200">biz {moneyExact(t.businessAmount, t.currency)}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
      {res.data?.nextCursor || cursor ? (
        <div className="mt-3 flex gap-2">
          {cursor ? (
            <Button size="sm" variant="ghost" onClick={() => setCursor(null)}>
              Back to newest
            </Button>
          ) : null}
          {res.data?.nextCursor ? (
            <Button size="sm" variant="outline" onClick={() => setCursor(res.data!.nextCursor)}>
              Older
            </Button>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}

const USE_LABEL: Record<BizUse, string> = { business: "Business", personal: "Personal", split: "Split" };

function RulesPanel() {
  const rules = useAsync(listBusinessRules, "biz-rules");
  const [merchant, setMerchant] = useState("");
  const [use, setUse] = useState<BizUse>("business");
  const [pct, setPct] = useState("50");
  const [line, setLine] = useState<ScheduleCLineKey | "none" | "">("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <Panel>
      <PanelTitle>Business rules</PanelTitle>
      <p className="mb-3 text-sm text-fg-muted">
        &quot;This merchant is always business&quot; (or personal, or a split). Rules mark every unmarked charge from that merchant, past and future. Marking a charge by hand always wins.
      </p>
      <form
        className="grid gap-2 sm:grid-cols-[1fr_auto_auto_auto_auto] sm:items-end"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!merchant.trim()) return;
          setBusy("add");
          setError(null);
          setNotice(null);
          try {
            const p = Math.round(Number(pct));
            const r = await addBusinessRule({ merchant: merchant.trim(), use, ...(use === "split" ? { pct: p } : {}), scheduleCLine: line || null });
            setMerchant("");
            setNotice(`Saved. It now marks ${r.matched} unmarked ${r.matched === 1 ? "charge" : "charges"}.`);
            rules.reload();
          } catch (err) {
            setError(errorMessage(err));
          } finally {
            setBusy(null);
          }
        }}
      >
        <Field label="Merchant" htmlFor="rule-merchant">
          <Input id="rule-merchant" placeholder="e.g. Sally Beauty" maxLength={80} value={merchant} onChange={(e) => setMerchant(e.target.value)} />
        </Field>
        <Field label="Mark as" htmlFor="rule-use">
          <select id="rule-use" className={selectClass} value={use} onChange={(e) => setUse(e.target.value as BizUse)}>
            <option value="business">Business</option>
            <option value="personal">Personal</option>
            <option value="split">Split</option>
          </select>
        </Field>
        {use === "split" ? (
          <Field label="Business %" htmlFor="rule-pct">
            <Input id="rule-pct" inputMode="numeric" className="w-20" value={pct} onChange={(e) => setPct(e.target.value.replace(/[^0-9]/g, "").slice(0, 2))} />
          </Field>
        ) : (
          <span className="hidden sm:block" />
        )}
        <Field label="Schedule C line" htmlFor="rule-line">
          <select id="rule-line" className={selectClass} value={line} onChange={(e) => setLine(e.target.value as ScheduleCLineKey | "none" | "")}>
            <option value="">By category</option>
            {SCHEDULE_C.map((l) => (
              <option key={l.key} value={l.key}>
                L{l.line} {l.label}
              </option>
            ))}
            <option value="none">Not on Schedule C</option>
          </select>
        </Field>
        <Button type="submit" disabled={busy !== null || !merchant.trim()}>
          {busy === "add" ? <Spinner /> : <Plus />} Add rule
        </Button>
      </form>
      {notice ? <p className="mt-2 text-sm text-down">{notice}</p> : null}
      <ErrorText>{error}</ErrorText>
      {rules.data?.items.length ? (
        <ul className="mt-3 divide-y divide-line">
          {rules.data.items.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-3 py-2 text-sm">
              <span className="min-w-0">
                <span className="font-medium">{r.merchant}</span>
                <span className="ml-2 text-fg-muted">
                  → {r.use === "split" ? `${r.pct}% business` : USE_LABEL[r.use]}
                  {r.scheduleCLine ? ` · ${r.scheduleCLine === "none" ? "not on Schedule C" : lineName(r.scheduleCLine)}` : ""}
                </span>
                <span className="block text-xs text-zinc-500">since {fmtTimestamp(r.createdAt)}</span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Delete rule for ${r.merchant}`}
                disabled={busy !== null}
                onClick={async () => {
                  setBusy(r.id);
                  try {
                    await deleteBusinessRule(r.id);
                    rules.reload();
                  } catch (err) {
                    setError(errorMessage(err));
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                {busy === r.id ? <Spinner /> : <Trash2 />}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
  );
}

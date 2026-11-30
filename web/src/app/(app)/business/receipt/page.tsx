"use client";

// Read-only receipt for business mode: what an accountant sees (no editing,
// no matching, no refunds). Owners get the full editor at /receipts/detail.

import { ArrowLeft, ScanLine } from "lucide-react";
import Link from "@/components/Link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { BizPill } from "@/components/business";
import { EmptyState, LoadError, Loading, PageHeader, Panel, PanelTitle } from "@/components/common";
import { ItemStrip, ReceiptImage, ReceiptItemsTable, ReceiptSummaryLine } from "@/components/receipts";
import { getBusinessReceipt } from "@/lib/api";
import { fmtDate, moneyExact } from "@/lib/format";
import { useAsync } from "@/lib/hooks";

export default function BusinessReceiptPage() {
  return (
    <Suspense fallback={<Loading />}>
      <Detail />
    </Suspense>
  );
}

function Detail() {
  const params = useSearchParams();
  const id = params.get("id") ?? "";
  const client = params.get("client");
  const res = useAsync(() => getBusinessReceipt(id, client), id ? `bizreceipt:${client ?? "me"}:${id}` : null);
  const back = (
    <Link href={client ? `/business?client=${encodeURIComponent(client)}` : "/business"} className="inline-flex items-center gap-1 text-sm text-fg-muted hover:text-zinc-100">
      <ArrowLeft className="size-4" /> Business
    </Link>
  );
  if (!id) return <EmptyState title="No receipt selected" action={back} />;
  if (res.error) return <LoadError error={res.error} onRetry={res.reload} />;
  if (!res.data) return <Loading />;
  const r = res.data;
  const t = r.transaction;
  return (
    <>
      <div className="mb-3">{back}</div>
      <PageHeader
        eyebrow={client ? "Receipt · read-only" : "Receipt"}
        title={r.merchant || "Receipt"}
        subtitle={[r.purchasedOn ? fmtDate(r.purchasedOn) : null, r.total != null ? moneyExact(r.total, r.currency) : null].filter(Boolean).join(" · ") || undefined}
      />
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          {t ? (
            <Panel>
              <PanelTitle>Transaction</PanelTitle>
              <p className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-medium">{t.merchant}</span>
                <span className="text-fg-muted">{fmtDate(t.postedOn)}</span>
                <span className="tabular-nums">{moneyExact(t.amount, t.currency)}</span>
                <BizPill use={t.bizUse} pct={t.bizPct} byRule={t.bizByRule} />
              </p>
            </Panel>
          ) : null}
          <Panel>
            <PanelTitle>
              <span className="inline-flex items-center gap-2">
                <ScanLine className="size-4 text-emerald-300" aria-hidden /> Items
              </span>
            </PanelTitle>
            {r.items.length && r.total != null ? (
              <div className="mb-3 space-y-2">
                <ReceiptSummaryLine amount={t?.amount ?? r.total} currency={r.currency} merchant={r.merchant} items={r.items} />
                <ItemStrip items={r.items} amount={t?.amount ?? r.total} />
              </div>
            ) : null}
            {r.items.length ? <ReceiptItemsTable items={r.items} currency={r.currency} /> : <p className="text-sm text-fg-muted">No line items were read from this receipt.</p>}
          </Panel>
        </div>
        <Panel>
          <PanelTitle>Original</PanelTitle>
          {r.hasImage ? <ReceiptImage receipt={r} client={client} /> : <p className="text-sm text-fg-muted">The original was deleted after it was read (the owner&apos;s privacy setting).</p>}
        </Panel>
      </div>
    </>
  );
}

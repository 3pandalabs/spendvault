"use client";

// "Report" under an AI answer (Google Play AI-generated content policy).
// Sends only the reason and the user's own comment (POST /ask/report), never
// the question or the answer. Not a payment: shown inside the Android app too.

import { Flag } from "lucide-react";
import { useId, useState } from "react";
import { ErrorText, Spinner } from "@/components/common";
import { errorMessage, reportAskAnswer } from "@/lib/api";
import { REPORT_COMMENT_MAX, REPORT_REASONS, reportBody, type ReportFeature, type ReportReason } from "@/lib/askReport";

export function ReportAnswer({ feature = "ask" }: { feature?: ReportFeature }) {
  const groupName = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (done) return <p className="mt-1 text-xs text-fg-muted">Thanks, we&apos;ll look at it.</p>;

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="mt-1 inline-flex items-center gap-1 text-xs text-fg-muted hover:text-zinc-200 hover:underline">
        <Flag className="size-3" aria-hidden /> Report
      </button>
    );
  }

  async function send() {
    if (!reason || busy) return;
    setBusy(true);
    setError(null);
    try {
      await reportAskAnswer(reportBody(reason, comment, feature));
      setDone(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="mt-2 space-y-2 rounded-lg border border-white/10 bg-black/20 p-2 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <fieldset className="space-y-1">
        <legend className="mb-1 text-fg-muted">What&apos;s wrong with this answer?</legend>
        {REPORT_REASONS.map((r) => (
          <label key={r.value} className="flex items-center gap-2">
            <input type="radio" name={groupName} value={r.value} checked={reason === r.value} onChange={() => setReason(r.value)} disabled={busy} />
            {r.label}
          </label>
        ))}
      </fieldset>
      <textarea
        aria-label="Comment (optional)"
        placeholder="Comment (optional). Please don't include account numbers or other account details."
        maxLength={REPORT_COMMENT_MAX}
        rows={2}
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        disabled={busy}
        className="w-full rounded-md border border-white/15 bg-white/[0.03] px-2 py-1 text-xs text-zinc-100 placeholder:text-fg-muted"
      />
      <ErrorText>{error}</ErrorText>
      <div className="flex items-center gap-3">
        <button type="submit" disabled={!reason || busy} className="inline-flex items-center gap-1 rounded-md bg-amber-400/90 px-2.5 py-1 font-medium text-black disabled:opacity-50">
          {busy ? <Spinner /> : null} Send
        </button>
        <button type="button" onClick={() => setOpen(false)} disabled={busy} className="text-fg-muted hover:underline">
          Cancel
        </button>
      </div>
    </form>
  );
}

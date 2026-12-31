// "Report" on an AI answer (POST /ask/report). Pure, unit-tested in askReport.test.ts.
// The question and answer are never sent: only the reason and the user's own comment.

export type ReportReason = "wrong" | "offensive" | "unsafe" | "other";
export type ReportFeature = "ask" | "coach";
export type AskReportBody = { reason: ReportReason; comment?: string; feature?: ReportFeature };

export const REPORT_REASONS: { value: ReportReason; label: string }[] = [
  { value: "wrong", label: "Wrong or misleading" },
  { value: "offensive", label: "Offensive" },
  { value: "unsafe", label: "Unsafe advice" },
  { value: "other", label: "Other" },
];

export const REPORT_COMMENT_MAX = 500;

export function reportBody(reason: ReportReason, comment: string, feature: ReportFeature = "ask"): AskReportBody {
  const c = comment.trim().slice(0, REPORT_COMMENT_MAX);
  return { reason, feature, ...(c ? { comment: c } : {}) };
}

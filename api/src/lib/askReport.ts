import type { Mail } from "./mailer.js";

// "Report" on an AI answer (Ask SpendVault, habit coach): Google Play's
// AI-generated content policy wants an in-app way to flag offensive or wrong
// AI output. One email to the org inbox (same recipient as the new-user alert).
//
// Only what the user chose to send: reason + their optional comment, plus the
// user id and time. NEVER the question or the answer (financial data).
//
// Pure: no env/db imports (the mailer is injected by the route), so vitest runs it as is.

export const REPORT_REASONS = ["wrong", "offensive", "unsafe", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const REPORT_FEATURES = ["ask", "coach"] as const;
export type ReportFeature = (typeof REPORT_FEATURES)[number];
export const REPORT_COMMENT_MAX = 500;
export const REPORTS_PER_DAY = 10;

const REASON_LABEL: Record<ReportReason, string> = {
  wrong: "Wrong or misleading",
  offensive: "Offensive",
  unsafe: "Unsafe advice",
  other: "Other",
};
const FEATURE_LABEL: Record<ReportFeature, string> = { ask: "Ask SpendVault", coach: "Habit coach" };

export type AskReport = { userId: string; reason: ReportReason; feature: ReportFeature; comment?: string; at?: Date };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function askReportMail(to: string, r: AskReport): Mail {
  const at = (r.at ?? new Date()).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const comment = (r.comment ?? "").trim().slice(0, REPORT_COMMENT_MAX);
  const rows: [string, string][] = [
    ["App", "SpendVault"],
    ["Feature", FEATURE_LABEL[r.feature]],
    ["Reason", REASON_LABEL[r.reason]],
    ["User id", r.userId],
    ["Reported", at],
  ];
  return {
    to,
    subject: "SpendVault Ask report",
    text: `A user reported an AI answer.\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nComment:\n${comment || "(none)"}\n`,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;max-width:560px">
  <p style="font-size:15px"><b>A user reported an AI answer</b></p>
  <table style="font-size:14px;border-collapse:collapse">${rows
    .map(([k, v]) => `<tr><td style="color:#6b7280;padding:2px 12px 2px 0">${esc(k)}</td><td>${esc(v)}</td></tr>`)
    .join("")}</table>
  <p style="font-size:14px;color:#6b7280;margin-bottom:4px">Comment</p>
  <p style="font-size:14px;white-space:pre-wrap">${comment ? esc(comment) : "(none)"}</p>
</div>`,
  };
}

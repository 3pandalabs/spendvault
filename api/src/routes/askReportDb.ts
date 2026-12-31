// Production wiring for routes/askReport.ts: the real mailer.
import { mailerConfigured, sendMail } from "../lib/mailer.js";
import { askReportRoutesWith } from "./askReport.js";

export const askReportRoutes = askReportRoutesWith({ send: sendMail, configured: mailerConfigured });

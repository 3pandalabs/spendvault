import type { users } from "../db/schema.js";
import { randomToken } from "./crypto.js";
import { toNum } from "./money.js";

type UserRow = typeof users.$inferSelect;

/** The `User` shape from ROUTES.md. */
export function userView(u: UserRow) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    baseCurrency: u.baseCurrency,
    alertEmails: u.alertEmails,
    deleteOriginals: u.deleteOriginals,
    monthlyBudget: toNum(u.monthlyBudget),
    timezone: u.timezone ?? null,
    digestWeekly: u.digestWeekly,
    digestMonthly: u.digestMonthly,
    pennyvaultNudge: u.pennyvaultNudge,
    pennyvaultPush: u.pennyvaultPush,
    businessMode: u.businessMode,
    businessName: u.businessName ?? null,
    dealsHidden: u.dealsHidden,
    dealsZip: u.dealsZip ?? null,
    cardUtilThreshold: u.cardUtilThreshold ?? null,
    createdAt: u.createdAt.toISOString(),
  };
}

/** Local part of the forwarding address. 12 chars from a 32-letter alphabet = 60 bits. */
export const newInboundToken = () => randomToken(12);

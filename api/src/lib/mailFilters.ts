// Ready-made mail filters for forwarding bank mail to a SpendVault address.
// Pure module (no env/db).
import { gmailFilterSenders, GMAIL_FILTER_WORDS } from "./institutions.js";

const xmlAttr = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/**
 * Gmail's filter import format (Settings → Filters and Blocked Addresses →
 * Import filters): an Atom feed with one entry per filter. One entry: from any
 * known bank/card sender AND a statement/alert word → forward to `address`.
 * Gmail only accepts the forward action once `address` is a verified
 * forwarding address, so the setup page asks for that first.
 */
export function gmailFilterXml(address: string, now = new Date()): string {
  const updated = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const props: Array<[string, string]> = [
    ["from", gmailFilterSenders().join(" OR ")],
    ["hasTheWord", GMAIL_FILTER_WORDS],
    ["forwardTo", address],
    ["sizeOperator", "s_sl"],
    ["sizeUnit", "s_smb"],
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:apps="http://schemas.google.com/apps/2006">
  <title>Mail Filters</title>
  <id>tag:mail.google.com,2008:filters:spendvault</id>
  <updated>${updated}</updated>
  <author>
    <name>SpendVault</name>
  </author>
  <entry>
    <category term="filter"></category>
    <title>Mail Filter</title>
    <id>tag:mail.google.com,2008:filter:spendvault1</id>
    <updated>${updated}</updated>
    <content></content>
${props.map(([k, v]) => `    <apps:property name="${k}" value="${xmlAttr(v)}"/>`).join("\n")}
  </entry>
</feed>
`;
}

export const GMAIL_IMPORT_STEPS = [
  "First confirm SpendVault as a forwarding address (step above). Gmail won't import a forwarding filter before that.",
  "Download the filter file (mailFilters.xml) with the button below.",
  "In Gmail on a computer: gear icon → See all settings → \"Filters and Blocked Addresses\".",
  "At the bottom, click \"Import filters\", choose mailFilters.xml, then \"Open file\".",
  "Tick the SpendVault filter and click \"Create filters\". Tick \"Apply new filters to existing email\" only if you want old bank mail forwarded too.",
];

/** Sender domains for an Outlook rule ("Sender address includes"). */
export const outlookSenders = () => gmailFilterSenders();

export const OUTLOOK_STEPS = [
  "Open Outlook.com (or new Outlook) → Settings (gear) → Mail → Rules → \"Add new rule\". Name it SpendVault.",
  "Condition: \"Sender address includes\" (or \"From\" → \"Sender address contains\" in classic Outlook). Add the bank domains below, one per line.",
  "Action: \"Forward to\" → paste your SpendVault address. Keep \"Stop processing more rules\" off.",
  "Save. Outlook doesn't send a confirmation code; the next bank mail should show up in your Inbox here.",
  "Work or school Microsoft 365 accounts often block forwarding outside the company. Use a personal Outlook.com account, or upload files instead.",
];

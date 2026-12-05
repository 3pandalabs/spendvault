// processDocument: decrypt → extract → categorize → dedupe → store. Idempotent:
// re-running it on the same document maps every line onto the same
// fingerprint, so nothing is inserted twice. DB-bound (the Temporal activity
// and the inline queue both call this).
import Anthropic from "@anthropic-ai/sdk";
import { and, eq, sql } from "drizzle-orm";
import { db, type DbOrTx } from "../../db/index.js";
import { accounts, categoryRules, documents, pdfPasswords, receipts, transactions, users } from "../../db/schema.js";
import { env } from "../../env.js";
import { categorize, isCategory, type Category } from "../categories.js";
import { decrypt, decryptString, encrypt } from "../crypto.js";
import { homeCountryOf } from "../currency.js";
import { institutionByKey, institutionFromText, type Institution } from "../institutions.js";
import { toDbAmount } from "../money.js";
import { replySafely } from "../whatsapp.js";
import { recomputeAlertsForUser } from "../insights/sweep.js";
import { rematchReceiptsForUser } from "../receipts/db.js";
import { looksLikeReceipt } from "../receipts/detect.js";
import { processReceipt } from "../receipts/process.js";
import { looksLikeAlert, parseAlertText } from "./alert.js";
import { fileTypeOf } from "./classify.js";
import { categorizeWithLlm, extractStatementWithLlm, type LlmClient } from "./llm.js";
import { errKind, ingestLog } from "./log.js";
import { extractPdfText } from "./pdf.js";
import { fingerprints, reconcile } from "./reconcile.js";
import { parseStatementText } from "./statement.js";
import { parseCsvBuffer, parseXlsBuffer, parseXlsxBuffer, UnsupportedFormatError } from "./tabular.js";
import { looksLikeOfx, looksLikeQif, parseOfxBuffer, parseQifBuffer } from "./ofx.js";
import { categoryFromHint } from "./presets.js";
import { ALERT_MATCH_DAYS, pickAlertMatch, type MatchCandidate } from "./alertMatch.js";
import type { ParseResult } from "./types.js";
// Manual cash rows (source_kind 'manual') are in neither list: superseding never touches them.
import { COVERING_KINDS, SUPERSEDABLE_KINDS } from "../manualTxn.js";
import { BANK_KIND } from "../bank/dedupe.js";

export type ProcessOptions = { password?: string; savePassword?: boolean };

type DocRow = typeof documents.$inferSelect;

let llmClient: LlmClient | null = null;
function llm(): LlmClient | null {
  if (!env.ANTHROPIC_API_KEY) return null;
  llmClient ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 120_000 });
  return llmClient;
}

class NeedsPassword extends Error {}
class UserFacingError extends Error {}

// ---------------------------------------------------------------- passwords

type Candidate = { secret: string; savedId: string | null };

async function passwordCandidates(userId: string, institution: string | null, given?: string): Promise<Candidate[]> {
  const saved = await db.select().from(pdfPasswords).where(eq(pdfPasswords.userId, userId));
  const rank = (p: (typeof saved)[number]) => (institution && p.institution === institution ? 0 : p.institution === null ? 1 : 2);
  saved.sort((a, b) => rank(a) - rank(b) || (b.lastUsedAt?.getTime() ?? 0) - (a.lastUsedAt?.getTime() ?? 0));
  const out: Candidate[] = given ? [{ secret: given, savedId: null }] : [];
  for (const p of saved) {
    try {
      out.push({ secret: decryptString(p.secretEnc, env.DATA_KEY), savedId: p.id });
    } catch {
      ingestLog.warn({ passwordId: p.id }, "saved password not decryptable");
    }
  }
  return out;
}

// ---------------------------------------------------------------- extraction

async function fromStatementText(pages: string[], inst: Institution | undefined, homeCountry: "IN" | "US"): Promise<ParseResult> {
  const client = llm();
  if (client) {
    try {
      const r = await extractStatementWithLlm(client, env.ANTHROPIC_MODEL, { pages });
      if (r.txns.length) return r;
    } catch (err) {
      ingestLog.warn({ err: errKind(err) }, "llm extraction failed; using rules");
    }
  }
  const text = pages.join("\n");
  const rules = parseStatementText(text, { country: inst?.country, kinds: inst?.kinds, homeCountry });
  if (!rules.txns.length && text.length < 4000 && looksLikeAlert(text)) return parseAlertText(text);
  return rules;
}

// `text`: the readable text (PDF/plain), kept so a zero-transaction statement
// that turns out to be a receipt/invoice can be rerouted without re-reading.
type Extracted = { result: ParseResult; inst: Institution | undefined; usedPassword: Candidate | null; text?: string };

async function extract(doc: DocRow, buf: Buffer, opts: ProcessOptions, homeCountry: "IN" | "US"): Promise<Extracted> {
  let inst = institutionByKey(doc.institution);
  const table = () => ({ country: inst?.country, kinds: inst?.kinds, homeCountry });
  let type = fileTypeOf(doc.mimeType, doc.filename, buf.subarray(0, 8));
  // A Quicken/Money download saved as .txt/.csv (or mislabelled) is still OFX/QIF.
  if (type === "text" || type === "csv") {
    const head = buf.subarray(0, 4000).toString("utf8");
    if (looksLikeOfx(head)) type = "ofx";
    else if (looksLikeQif(head)) type = "qif";
  }
  switch (type) {
    case "ofx": {
      const result = parseOfxBuffer(buf);
      inst ??= institutionFromText(result.institutionName ?? undefined);
      if (!result.txns.length) throw new UserFacingError("No transactions found in this OFX/QFX file.");
      return { result, inst, usedPassword: null };
    }
    case "qif": {
      const result = parseQifBuffer(buf, { homeCountry });
      if (!result.txns.length) throw new UserFacingError("No transactions found in this QIF file.");
      return { result, inst, usedPassword: null };
    }
    case "pdf": {
      const candidates = await passwordCandidates(doc.userId, doc.institution, opts.password);
      const pdf = await extractPdfText(buf, candidates.map((c) => c.secret));
      if (!pdf.ok) throw new NeedsPassword();
      inst ??= institutionFromText(pdf.pages[0]?.slice(0, 3000));
      const result = await fromStatementText(pdf.pages, inst, homeCountry);
      return { result, inst, usedPassword: pdf.passwordIndex === null ? null : candidates[pdf.passwordIndex], text: pdf.pages.join("\n") };
    }
    case "csv":
      return { result: parseCsvBuffer(buf, table()), inst, usedPassword: null };
    case "xlsx":
      return { result: await parseXlsxBuffer(buf, table()), inst, usedPassword: null };
    case "xls":
      return { result: parseXlsBuffer(buf, table()), inst, usedPassword: null };
    case "text": {
      const text = buf.toString("utf8");
      inst ??= institutionFromText(text.slice(0, 3000));
      const fallbackDate = text.match(/\[email-date: (\d{4}-\d{2}-\d{2})\]/)?.[1] ?? doc.createdAt.toISOString().slice(0, 10);
      if (doc.kind === "alert") {
        let result = parseAlertText(text, { order: inst?.country === "US" ? "MDY" : undefined, fallbackDate });
        const client = llm();
        if (!result.txns.length && client) {
          try {
            const r = await extractStatementWithLlm(client, env.ANTHROPIC_MODEL, { pages: [text] });
            result = { ...r, parser: "llm", sourceKind: "alert" };
          } catch (err) {
            ingestLog.warn({ documentId: doc.id, err: errKind(err) }, "llm alert fallback failed");
          }
        }
        return { result, inst, usedPassword: null };
      }
      return { result: await fromStatementText([text], inst, homeCountry), inst, usedPassword: null, text };
    }
    case "image": {
      const client = llm();
      if (!client) throw new UserFacingError("Photos need AI parsing, which isn't enabled. Send the statement PDF instead.");
      const mediaType = (["image/png", "image/webp"].includes(doc.mimeType) ? doc.mimeType : "image/jpeg") as "image/jpeg" | "image/png" | "image/webp";
      const result = await extractStatementWithLlm(client, env.ANTHROPIC_MODEL, { image: { mediaType, data: buf } });
      return { result, inst, usedPassword: null };
    }
    default:
      throw new UserFacingError("Unsupported file type");
  }
}

// ---------------------------------------------------------------- categorize

export async function categorizeAll(userId: string, result: Pick<ParseResult, "txns">) {
  const rules = await db.select({ merchant: categoryRules.merchant, category: categoryRules.category }).from(categoryRules).where(eq(categoryRules.userId, userId));
  const map = new Map<string, Category>();
  for (const r of rules) if (isCategory(r.category)) map.set(r.merchant.toLowerCase(), r.category);
  const cats = result.txns.map((t) => {
    const c = categorize(t.description, t.direction, map);
    if (c.matched) return c;
    // Another app's category (Mint/YNAB/QIF...) beats a guess, never a user rule or our merchant rules.
    const hinted = categoryFromHint(t.categoryHint);
    return hinted ? { ...c, category: hinted, matched: true } : c;
  });
  const client = llm();
  const unmatched = cats.map((c, i) => ({ c, i })).filter((x) => !x.c.matched);
  if (client && unmatched.length) {
    try {
      const batch = unmatched.slice(0, 100);
      const res = await categorizeWithLlm(
        client,
        env.ANTHROPIC_MODEL,
        batch.map((x) => ({ description: result.txns[x.i].description, direction: result.txns[x.i].direction })),
      );
      for (const [j, v] of res) {
        const i = batch[j].i;
        // A user rule on the LLM's merchant name still wins.
        cats[i] = { merchant: v.merchant, category: map.get(v.merchant.toLowerCase()) ?? v.category, matched: true };
      }
    } catch (err) {
      ingestLog.warn({ err: errKind(err) }, "llm categorization failed");
    }
  }
  return cats;
}

// ---------------------------------------------------------------- persist

const ACCOUNT_MATCH = (alias: string, accountId: string | null, institution: string, last4: string) => sql`(
  ${sql.raw(alias)}.account_id IS NULL
  OR ${sql.raw(alias)}.account_id = ${accountId}::uuid
  OR ((a.institution = ${institution}::text OR a.institution = 'unknown' OR ${institution}::text = 'unknown')
      AND (a.last4 = '' OR ${last4}::text = '' OR a.last4 = ${last4}::text)))`;

const kindList = (kinds: readonly string[]) => sql.join(kinds.map((k) => sql`${k}`), sql`, `);

export type Side = { amount: string; direction: string; postedOn: string; description: string; merchant: string };

/** Rows of `kinds` that could be the same purchase as `t` (amount, direction, ±ALERT_MATCH_DAYS, compatible account). */
// `uncoveredFor`: only rows that don't already cover a row of that source kind
// (one statement line covers one alert; a bank row covers at most one alert AND one statement line).
// 0012: a PENDING bank row is never a candidate: it neither covers nor gets covered until it posts.
export async function matchCandidates(tx: DbOrTx, userId: string, kinds: readonly string[], t: Side, accountId: string | null, institution: string, last4: string, uncoveredFor: string | null, lock: boolean) {
  const res = await tx.execute<{ id: string; posted_on: string; description_raw: string; merchant: string; last4: string | null; source_kind: string }>(sql`
    SELECT x.id, x.posted_on::text AS posted_on, x.description_raw, x.merchant, a.last4, x.source_kind
    FROM transactions x LEFT JOIN accounts a ON a.id = x.account_id
    WHERE x.user_id = ${userId} AND x.source_kind IN (${kindList(kinds)}) AND x.superseded_by IS NULL AND x.pending = false
      AND x.amount = ${t.amount}::numeric AND x.direction = ${t.direction}
      AND x.posted_on BETWEEN ${t.postedOn}::date - ${ALERT_MATCH_DAYS}::int AND ${t.postedOn}::date + ${ALERT_MATCH_DAYS}::int
      AND ${ACCOUNT_MATCH("x", accountId, institution, last4)}
      ${uncoveredFor ? sql`AND NOT EXISTS (SELECT 1 FROM transactions y WHERE y.user_id = ${userId} AND y.superseded_by = x.id AND y.source_kind = ${uncoveredFor})` : sql``}
    ORDER BY abs(x.posted_on - ${t.postedOn}::date), x.created_at
    LIMIT 10
    ${lock ? sql`FOR UPDATE OF x SKIP LOCKED` : sql``}`);
  return res.rows.map((r): MatchCandidate & { kind: string } => ({ id: r.id, postedOn: r.posted_on, description: r.description_raw, merchant: r.merchant, last4: r.last4 || null, kind: r.source_kind }));
}

/** A new statement line replaces the purchase-alert row for the same purchase (lib/ingest/alertMatch.ts). */
async function supersedeAlertFor(tx: DbOrTx, userId: string, stmt: Side & { id: string }, accountId: string | null, institution: string, last4: string) {
  const cands = await matchCandidates(tx, userId, SUPERSEDABLE_KINDS, stmt, accountId, institution, last4, null, true);
  const hit = pickAlertMatch({ postedOn: stmt.postedOn, description: stmt.description, merchant: stmt.merchant, last4: last4 || null }, cands);
  if (hit) await tx.execute(sql`UPDATE transactions SET superseded_by = ${stmt.id} WHERE id = ${hit} AND user_id = ${userId}`);
}

/** A new alert row arriving after its statement line (or bank row) is born superseded. */
async function coveringStatementTxn(tx: DbOrTx, userId: string, t: Side, accountId: string | null, institution: string, last4: string): Promise<string | null> {
  const cands = await matchCandidates(tx, userId, COVERING_KINDS, t, accountId, institution, last4, "alert", false);
  return pickAlertMatch({ postedOn: t.postedOn, description: t.description, merchant: t.merchant, last4: last4 || null }, cands);
}

/** 0008: a statement/CSV line for a purchase a linked bank already synced is born superseded by the bank row. */
async function coveringBankTxn(tx: DbOrTx, userId: string, kind: string, t: Side, accountId: string | null, institution: string, last4: string): Promise<string | null> {
  const cands = await matchCandidates(tx, userId, [BANK_KIND], t, accountId, institution, last4, kind, false);
  return cands.length ? pickAlertMatch({ postedOn: t.postedOn, description: t.description, merchant: t.merchant, last4: last4 || null }, cands) : null;
}

type Outcome = { txnCount: number; parsedCount: number; institution: string | null };

async function persist(doc: DocRow, ex: Extracted, user: typeof users.$inferSelect): Promise<Outcome> {
  const { result } = ex;
  const inst = ex.inst ?? institutionFromText(result.institutionName ?? undefined);
  const institution = inst?.key ?? "unknown";
  const last4 = result.last4 ?? "";
  const currency = (result.currency || (inst?.country === "US" ? "USD" : user.baseCurrency)).toUpperCase();
  const cats = result.txns.length ? await categorizeAll(doc.userId, result) : [];
  const rec = reconcile({ accountKind: result.accountKind, previousBalance: result.previousBalance, totalDue: result.totalDue, closingBalance: result.closingBalance, txns: result.txns });

  return db.transaction(async (tx) => {
    let accountId: string | null = null;
    if (result.txns.length) {
      const [acct] = await tx
        .insert(accounts)
        .values({ userId: doc.userId, institution, kind: result.accountKind, last4, currency })
        .onConflictDoUpdate({ target: [accounts.userId, accounts.institution, accounts.kind, accounts.last4], set: { currency } })
        .returning({ id: accounts.id });
      accountId = acct.id;
    }
    const isAlert = result.sourceKind === "alert";
    // 0008: only users with bank-synced rows pay for the bank-match query per line.
    const hasBankRows = isAlert
      ? false
      : Boolean((await tx.execute<{ e: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM transactions WHERE user_id = ${doc.userId} AND source_kind = ${BANK_KIND}) AS e`)).rows[0]?.e);
    const fps = fingerprints(accountId, result.txns, isAlert ? "alert" : "statement");
    for (let i = 0; i < result.txns.length; i += 200) {
      const slice = result.txns.slice(i, i + 200);
      const values = [];
      for (let j = 0; j < slice.length; j++) {
        const t = slice[j];
        const amount = toDbAmount(t.amount);
        const merchant = cats[i + j].merchant.slice(0, 80) || "Unknown";
        const side = { amount, direction: t.direction, postedOn: t.postedOn, description: t.description, merchant };
        const supersededBy = isAlert
          ? await coveringStatementTxn(tx, doc.userId, side, accountId, institution, last4)
          : hasBankRows
            ? await coveringBankTxn(tx, doc.userId, result.sourceKind, side, accountId, institution, last4)
            : null;
        values.push({
          userId: doc.userId,
          accountId,
          documentId: doc.id,
          postedOn: t.postedOn,
          descriptionRaw: t.description,
          merchant,
          category: cats[i + j].category,
          amount,
          direction: t.direction,
          currency,
          sourceKind: result.sourceKind,
          fingerprint: fps[i + j],
          supersededBy,
        });
      }
      const inserted = await tx
        .insert(transactions)
        .values(values)
        .onConflictDoNothing({ target: [transactions.userId, transactions.fingerprint] })
        .returning({ id: transactions.id, amount: transactions.amount, direction: transactions.direction, postedOn: transactions.postedOn, description: transactions.descriptionRaw, merchant: transactions.merchant });
      if (!isAlert) {
        for (const s of inserted) await supersedeAlertFor(tx, doc.userId, s, accountId, institution, last4);
      }
    }
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(transactions)
      .where(and(eq(transactions.userId, doc.userId), eq(transactions.documentId, doc.id)));

    const parsedOk = result.txns.length > 0;
    const keepOriginal = !user.deleteOriginals;
    await tx
      .update(documents)
      .set({
        status: parsedOk ? "parsed" : "ignored",
        error: parsedOk ? null : "no transactions found",
        kind: doc.kind === "unknown" ? (isAlert ? "alert" : "statement") : doc.kind,
        institution: inst?.key ?? doc.institution,
        accountId,
        periodStart: result.periodStart ?? null,
        periodEnd: result.periodEnd ?? null,
        statementTotal: rec.statementTotal === null ? null : toDbAmount(rec.statementTotal),
        extractedDebits: parsedOk ? toDbAmount(rec.extractedDebits) : null,
        reconciled: rec.reconciled,
        openingBalance: rec.openingBalance === null ? null : toDbAmount(rec.openingBalance),
        closingBalance: rec.closingBalance === null ? null : toDbAmount(rec.closingBalance),
        extractedCredits: parsedOk ? toDbAmount(rec.extractedCredits) : null,
        reconcileDiff: rec.difference === null ? null : toDbAmount(rec.difference),
        dueDate: result.dueDate ?? null,
        minimumDue: result.minimumDue == null ? null : toDbAmount(result.minimumDue),
        creditLimit: result.creditLimit == null ? null : toDbAmount(result.creditLimit),
        purchaseApr: result.purchaseApr == null ? null : result.purchaseApr.toFixed(2),
        txnCount: n,
        parser: result.parser,
        processedAt: new Date(),
        ...(keepOriginal ? {} : { contentEnc: null }),
      })
      .where(eq(documents.id, doc.id));
    return { txnCount: n, parsedCount: result.txns.length, institution: inst?.key ?? doc.institution };
  });
}

// ---------------------------------------------------------------- notify

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtDate(d: string, withYear: boolean) {
  const [y, m, day] = d.split("-").map(Number);
  return `${day} ${MON[m - 1]}${withYear ? ` ${y}` : ""}`;
}
export function formatPeriod(start: string | null, end: string | null): string | null {
  if (!start && !end) return null;
  if (!start || !end || start === end) return fmtDate((start ?? end)!, true);
  return `${fmtDate(start, start.slice(0, 4) !== end.slice(0, 4))} – ${fmtDate(end, true)}`;
}

async function notifyWhatsApp(documentId: string, message: string) {
  const [d] = await db.select({ source: documents.source, whatsappFrom: documents.whatsappFrom }).from(documents).where(eq(documents.id, documentId)).limit(1);
  if (d?.source !== "whatsapp" || !d.whatsappFrom) return;
  await replySafely(d.whatsappFrom, message, (msg) => ingestLog.warn({ documentId }, msg));
}

// ---------------------------------------------------------------- entry

export async function processDocument(documentId: string, opts: ProcessOptions = {}): Promise<void> {
  const [doc] = await db.select().from(documents).where(eq(documents.id, documentId)).limit(1);
  if (!doc) return;
  const [user] = await db.select().from(users).where(eq(users.id, doc.userId)).limit(1);
  if (!user || user.deletedAt) return;
  if (!doc.contentEnc) {
    if (doc.status !== "parsed" && doc.status !== "ignored") {
      await db.update(documents).set({ status: "failed", error: "original deleted" }).where(eq(documents.id, doc.id));
    }
    return;
  }
  await db.update(documents).set({ status: "processing", error: null }).where(eq(documents.id, doc.id));
  try {
    const buf = decrypt(doc.contentEnc, env.DATA_KEY);
    const type = fileTypeOf(doc.mimeType, doc.filename, buf.subarray(0, 8));

    // Receipts (photos, e-receipts, invoices the ingest step recognised).
    if (doc.kind === "receipt" && type) {
      let text: string | undefined;
      let readable = true;
      if (type === "pdf") {
        const pdf = await extractPdfText(buf, []);
        if (pdf.ok) text = pdf.pages.join("\n");
        else readable = false; // a locked PDF is a statement, not a receipt
      }
      if (readable && (await processReceipt(doc, buf, user, llm(), env.ANTHROPIC_MODEL, { type, text })) === "done") {
        return notifyWhatsApp(doc.id, "Receipt saved. See it in SpendVault > Receipts.");
      }
      if (doc.kind === "receipt") {
        // Not a receipt after all (e.g. a locked PDF): drop the placeholder receipt row.
        await db.delete(receipts).where(and(eq(receipts.documentId, doc.id), eq(receipts.userId, doc.userId)));
        await db.update(documents).set({ kind: "statement" }).where(eq(documents.id, doc.id));
        doc.kind = "statement";
      }
    }

    const ex = await extract(doc, buf, opts, homeCountryOf(user.baseCurrency));

    // A "statement" with no transactions whose text reads like an invoice/e-bill.
    if (!ex.result.txns.length && doc.kind !== "alert" && type && ex.text && looksLikeReceipt(ex.text)) {
      doc.kind = "receipt";
      if ((await processReceipt(doc, buf, user, llm(), env.ANTHROPIC_MODEL, { type, text: ex.text })) === "done") {
        return notifyWhatsApp(doc.id, "Receipt saved. See it in SpendVault > Receipts.");
      }
    }

    if (ex.usedPassword?.savedId) {
      await db.update(pdfPasswords).set({ lastUsedAt: new Date() }).where(and(eq(pdfPasswords.id, ex.usedPassword.savedId), eq(pdfPasswords.userId, doc.userId)));
    } else if (ex.usedPassword && opts.savePassword) {
      const instKey = ex.inst?.key ?? doc.institution ?? null;
      const name = institutionByKey(instKey)?.name;
      await db.insert(pdfPasswords).values({
        userId: doc.userId,
        institution: instKey,
        label: name ? `${name} statement password` : "Statement password",
        secretEnc: encrypt(ex.usedPassword.secret, env.DATA_KEY),
      });
    }

    const out = await persist(doc, ex, user);
    ingestLog.info({ documentId, userId: doc.userId, parser: ex.result.parser, txns: out.txnCount }, "document processed");
    if (out.parsedCount > 0) {
      try {
        await recomputeAlertsForUser(doc.userId);
      } catch (err) {
        ingestLog.warn({ userId: doc.userId, err: errKind(err) }, "alert recompute failed");
      }
      // New statement lines may be what a waiting receipt was paid with.
      try {
        await rematchReceiptsForUser(doc.userId);
      } catch (err) {
        ingestLog.warn({ userId: doc.userId, err: errKind(err) }, "receipt rematch failed");
      }
      const name = institutionByKey(out.institution)?.name ?? "your statement";
      const period = formatPeriod(ex.result.periodStart ?? null, ex.result.periodEnd ?? null);
      await notifyWhatsApp(doc.id, `${out.txnCount} transaction${out.txnCount === 1 ? "" : "s"} added from ${name}${period ? ` (${period})` : ""}`);
    } else {
      await notifyWhatsApp(doc.id, "No transactions found in that file. If it's a statement, try the PDF the bank emailed you.");
    }
  } catch (err) {
    if (err instanceof NeedsPassword) {
      await db.update(documents).set({ status: "needs_password", error: opts.password ? "password incorrect" : "password required" }).where(eq(documents.id, doc.id));
      await notifyWhatsApp(
        doc.id,
        opts.password
          ? "That password didn't work — reply with the correct password, or add it in SpendVault > Setup."
          : "This PDF is password-protected — reply with the password, or add it in SpendVault > Setup.",
      );
      return;
    }
    const message = err instanceof UserFacingError || err instanceof UnsupportedFormatError ? err.message : "Could not read this document";
    await db.update(documents).set({ status: "failed", error: message.slice(0, 200), processedAt: new Date() }).where(eq(documents.id, doc.id));
    ingestLog.error({ documentId, err: errKind(err) }, "document processing failed");
    await notifyWhatsApp(doc.id, `Couldn't read that file: ${message}`);
  }
}

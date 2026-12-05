// PennyVault generic state store (0023): the schema WE own, JSON merge patch
// (RFC 7386), the 16 KB cap and If-Match parsing. Pure (no env/db).
// Points are cosmetic only: never redeemable, never prizes.
import { z } from "zod";

export const STATE_MAX_BYTES = 16 * 1024;
/** PATCH body limit (the patch itself; the merged doc is checked separately). */
export const STATE_BODY_LIMIT = 32 * 1024;

const slug = z.string().regex(/^[a-z0-9_-]{1,40}$/);
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hour = z.number().int().min(0).max(23);

const uniqueBy = <T>(key: (x: T) => string) => (xs: T[]) => new Set(xs.map(key)).size === xs.length;

export const pennyStateSchema = z
  .object({
    streak: z
      .object({
        type: z.enum(["daily", "weekly"]).optional(),
        weekendsOff: z.boolean().optional(),
        weeklyBar: z
          .number()
          .finite()
          .min(0.01)
          .max(1_000_000)
          .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, "at most 2 decimals")
          .optional(),
      })
      .strict()
      .optional(),
    milestones: z
      .object({ reached: z.array(slug).max(50).refine(uniqueBy((s) => s), "duplicate ids").optional() })
      .strict()
      .optional(),
    quests: z
      .object({
        items: z
          .array(z.object({ id: slug, progress: z.number().int().min(0).max(10_000).optional(), done: z.boolean().optional(), doneOn: ymd.optional() }).strict())
          .max(200)
          .refine(uniqueBy((q) => q.id), "duplicate quest ids")
          .optional(),
      })
      .strict()
      .optional(),
    points: z.object({ total: z.number().int().min(0).max(10_000_000).optional() }).strict().optional(),
    reminders: z
      .object({ enabled: z.boolean().optional(), quietHours: z.object({ from: hour, to: hour }).strict().optional() })
      .strict()
      .optional(),
  })
  .strict();

export type PennyState = z.infer<typeof pennyStateSchema>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** RFC 7386 JSON merge patch: objects merge, null deletes, everything else replaces. */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isObj(patch)) return patch;
  const out: Record<string, unknown> = isObj(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

export const stateBytes = (doc: unknown) => Buffer.byteLength(JSON.stringify(doc), "utf8");

export type StateCheck = { ok: true; state: PennyState } | { ok: false; error: "invalid_state"; issues: Array<{ path: string; message: string }> } | { ok: false; error: "state_too_large" };

/** Validates a full (merged) document, then its size. */
export function checkState(doc: unknown): StateCheck {
  const parsed = pennyStateSchema.safeParse(doc);
  if (!parsed.success) {
    return { ok: false, error: "invalid_state", issues: parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })) };
  }
  if (stateBytes(parsed.data) > STATE_MAX_BYTES) return { ok: false, error: "state_too_large" };
  return { ok: true, state: parsed.data };
}

/** `If-Match: 3`, `If-Match: "3"` or `W/"3"` → 3; missing → undefined; junk → NaN. */
export function parseIfMatch(h: string | string[] | undefined): number | undefined {
  if (h === undefined) return undefined;
  const s = (Array.isArray(h) ? h[0] : h).trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
  return /^\d{1,9}$/.test(s) ? Number(s) : NaN;
}

/** Defaults for keys PennyVault left out. */
export function stateSettings(s: PennyState) {
  return {
    type: s.streak?.type ?? "daily",
    weekendsOff: s.streak?.weekendsOff ?? false,
    weeklyBar: s.streak?.weeklyBar ?? null,
    remindersEnabled: s.reminders?.enabled ?? false,
    quietHours: s.reminders?.quietHours ?? null,
  } as const;
}

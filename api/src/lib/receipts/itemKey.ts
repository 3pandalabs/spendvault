// Item keys for "Could this be cheaper?" (receipts/compare.ts). Pure module (no env/db).
//
// A key = sorted, singular, expanded words of the product name + an optional size
// of ONE unit in a base unit (g, ml or count). Two lines are "the same item" only
// when their key words are IDENTICAL; nothing fuzzy. Source:
//   1. the AI's canonical name + size (receipt_items 0019), when present;
//   2. else a deterministic normalizer over the printed name ("ORG BNNA 2LB").
// Uncertain keys (an unknown vowel-less abbreviation, or no word of ≥ 3 letters)
// are returned with `certain: false` and never compared.

import { normalizeItemName } from "./prices.js";

export const SIZE_UNITS = ["g", "kg", "oz", "lb", "fl_oz", "ml", "l", "gal", "ct"] as const;
export type SizeUnit = (typeof SIZE_UNITS)[number];
export type Dimension = "mass" | "volume" | "count";

/** Base units: grams, millilitres, count. */
const UNIT_INFO: Record<SizeUnit, { dim: Dimension; base: number; label: string }> = {
  g: { dim: "mass", base: 1, label: "g" },
  kg: { dim: "mass", base: 1000, label: "kg" },
  oz: { dim: "mass", base: 28.349523125, label: "oz" },
  lb: { dim: "mass", base: 453.59237, label: "lb" },
  fl_oz: { dim: "volume", base: 29.5735295625, label: "fl oz" },
  ml: { dim: "volume", base: 1, label: "ml" },
  l: { dim: "volume", base: 1000, label: "l" },
  gal: { dim: "volume", base: 3785.411784, label: "gal" },
  ct: { dim: "count", base: 1, label: "ct" },
};

export const isSizeUnit = (u: unknown): u is SizeUnit => typeof u === "string" && (SIZE_UNITS as readonly string[]).includes(u);
export const unitLabel = (u: SizeUnit) => UNIT_INFO[u].label;
/** How many base units (g / ml / count) one `unit` is. */
export const unitBase = (u: SizeUnit) => UNIT_INFO[u].base;

export type ItemSize = { value: number; unit: SizeUnit; dim: Dimension; base: number };

export function makeSize(value: number | null | undefined, unit: string | null | undefined): ItemSize | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0 || !isSizeUnit(unit)) return null;
  const info = UNIT_INFO[unit];
  return { value, unit, dim: info.dim, base: value * info.base };
}

// Common US/Indian grocery receipt abbreviations → words. Keep entries unambiguous:
// an abbreviation that could mean two products does NOT belong here.
const ABBREV: Record<string, string> = {
  org: "organic", orgnc: "organic", og: "organic",
  bnna: "banana", bnn: "banana", ban: "banana", bnns: "banana",
  mlk: "milk", whl: "whole", wht: "white", brn: "brown",
  chkn: "chicken", chk: "chicken", brst: "breast", bnls: "boneless", sknls: "skinless", grnd: "ground", bf: "beef",
  egg: "egg", lg: "large", lrg: "large", med: "medium", sm: "small", xl: "extra large",
  grn: "green", rd: "red", ylw: "yellow", blk: "black",
  tom: "tomato", tmto: "tomato", pot: "potato", ptto: "potato", ptt: "potato", onn: "onion", onio: "onion",
  avcdo: "avocado", avoc: "avocado", appl: "apple", strwb: "strawberry", strw: "strawberry", blubry: "blueberry", bluebr: "blueberry",
  lttc: "lettuce", spnch: "spinach", brcli: "broccoli", brcc: "broccoli", crt: "carrot", crrt: "carrot", cuc: "cucumber", ccmbr: "cucumber",
  brd: "bread", bgl: "bagel", trtl: "tortilla", tort: "tortilla",
  chs: "cheese", ched: "cheddar", chdr: "cheddar", mozz: "mozzarella", yog: "yogurt", ygrt: "yogurt", yogt: "yogurt", bttr: "butter", btr: "butter",
  crm: "cream", sr: "sour", ff: "fat free", rf: "reduced fat", lf: "low fat",
  oj: "orange juice", jce: "juice", jc: "juice", wtr: "water", sprk: "sparkling", sda: "soda",
  cof: "coffee", cff: "coffee", tea: "tea",
  ppr: "paper", twl: "towel", twls: "towel", tp: "toilet paper", tsu: "tissue", dtrg: "detergent", lndry: "laundry", dsh: "dish",
  ric: "rice", pst: "pasta", sce: "sauce", snc: "sauce", ol: "oil", olv: "olive", evoo: "extra virgin olive oil",
  sgr: "sugar", slt: "salt", flr: "flour", ckie: "cookie", ckies: "cookie", crkr: "cracker", chp: "chip", chps: "chip",
  frz: "frozen", frzn: "frozen", frsh: "fresh", pk: "pack", pkg: "pack", bg: "bag", btl: "bottle", cn: "can",
  gv: "great value", ks: "kirkland signature",
};

const STOP = new Set(["the", "and", "of", "w", "with", "ea", "each", "per", "for", "a", "an", "@", "x", "qty", "pc", "pcs", "item", "sale", "reg", "price", "fresh"]);

// Size printed in the name: "2LB", "64 FL OZ", "12CT", "1.5 L", "500g", "dozen".
const SIZE_RE = /(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|floz|lbs?|oz|kg|g|gm|gms|ml|ltr|l|gal|ct|count|pk|pack)\b/;

function sizeFromName(lower: string): { size: ItemSize | null; rest: string } {
  if (/\bdozen\b|\bdoz\b/.test(lower)) return { size: makeSize(12, "ct"), rest: lower.replace(/\b(dozen|doz)\b/g, " ") };
  const m = SIZE_RE.exec(lower);
  if (!m) return { size: null, rest: lower };
  const raw = m[2].replace(/[.\s]/g, "");
  const unit: SizeUnit | null =
    raw === "floz" ? "fl_oz" : raw === "lb" || raw === "lbs" ? "lb" : raw === "oz" ? "oz" : raw === "kg" ? "kg"
    : raw === "g" || raw === "gm" || raw === "gms" ? "g" : raw === "ml" ? "ml" : raw === "l" || raw === "ltr" ? "l"
    : raw === "gal" ? "gal" : "ct"; // ct, count, pk, pack
  return { size: makeSize(Number(m[1]), unit), rest: lower.slice(0, m.index) + " " + lower.slice(m.index + m[0].length) };
}

/** "berries" → "berry", "tomatoes" → "tomato", "boxes" → "box", "eggs" → "egg"; "glass" stays. */
export function singular(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("oes")) return w.slice(0, -2);
  if (/(ss|x|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) return w.slice(0, -1);
  return w;
}

const KNOWN = new Set(Object.values(ABBREV).flatMap((v) => v.split(" ")));

function words(text: string): { words: string[]; certain: boolean } {
  let certain = true;
  const out: string[] = [];
  for (const raw of text.split(/\s+/)) {
    const t = raw.replace(/^\.+|\.+$/g, "");
    if (!t || STOP.has(t) || /^[\d.]+$/.test(t)) continue; // "2%" stays: 2% milk ≠ whole milk
    const expanded = ABBREV[t] ?? ABBREV[singular(t)];
    if (expanded) {
      for (const e of expanded.split(" ")) if (!STOP.has(e)) out.push(singular(e));
      continue;
    }
    if (t.length === 1) continue;
    // A vowel-less token we don't know ("bnna", "chz") is an abbreviation we can't read.
    if (!/[aeiouy0-9]/.test(t) && !KNOWN.has(t)) certain = false;
    out.push(singular(t));
  }
  const uniq = [...new Set(out)].sort();
  if (!uniq.some((w) => w.length >= 3)) certain = false;
  return { words: uniq, certain };
}

export type ItemKey = { name: string; size: ItemSize | null; certain: boolean; source: "ai" | "normalizer" };

export type KeyInput = { name: string; canonicalName?: string | null; sizeValue?: number | null; sizeUnit?: string | null };

/** The comparison key of one receipt line, or null when there's nothing to key on. */
export function itemKey(i: KeyInput): ItemKey | null {
  const printed = sizeFromName(normalizeItemName(i.name));
  if (i.canonicalName && i.canonicalName.trim()) {
    const c = sizeFromName(normalizeItemName(i.canonicalName));
    const w = words(c.rest);
    if (!w.words.length) return null;
    const size = makeSize(i.sizeValue, i.sizeUnit) ?? c.size ?? printed.size;
    // The AI already expanded the name: an unknown word there is a real word, not an abbreviation.
    return { name: w.words.join(" "), size, certain: w.words.some((x) => x.length >= 3), source: "ai" };
  }
  const w = words(printed.rest);
  if (!w.words.length) return null;
  return { name: w.words.join(" "), size: printed.size, certain: w.certain, source: "normalizer" };
}

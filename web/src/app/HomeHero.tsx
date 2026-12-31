"use client";

// Home hero + "Works with" strip. US visitors see the US version (also what the
// server renders). Visitors whose browser is on India time (Asia/Kolkata, the same
// check as guessBaseCurrency in lib/format.ts; no IP lookup) get the India version
// after hydration: ₹ examples, Indian banks, upload / forward statement emails as
// the main path, and no US-bank or bank-linking line. Styles: app/home.css.

import { ArrowRight, BadgeCheck, Bell, BellRing, FileText, Mail, Receipt, ShieldCheck } from "lucide-react";
import { useSyncExternalStore } from "react";
import Link from "@/components/Link";
import { CATEGORY_META } from "@/lib/categories";
import { guessBaseCurrency } from "@/lib/format";

const noSubscribe = () => () => undefined;
const indiaNow = () => guessBaseCurrency() === "INR";

/** True when the browser is on India time. Always false on the server (US version first). */
function useIndiaVisitor(): boolean {
  return useSyncExternalStore(noSubscribe, indiaNow, () => false);
}

type Market = {
  inbox: Array<{ from: string; subject: string; kind: string; icon: typeof Mail }>;
  demo: ReadonlyArray<{ key: keyof typeof CATEGORY_META; amount: number; share: number }>;
  total: number;
  usual: number;
  banks: string[];
  money: (n: number) => string;
};

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

// Example rows and amounts (not real emails or people).
const US: Market = {
  inbox: [
    { from: "Chase", subject: "Your statement is ready", kind: "PDF", icon: FileText },
    { from: "Capital One", subject: "A purchase was made", kind: "Alert", icon: BellRing },
    { from: "Target", subject: "Your receipt", kind: "Photo", icon: Receipt },
  ],
  demo: [
    { key: "groceries", amount: 742, share: 0.21 },
    { key: "food_delivery", amount: 608, share: 0.17 },
    { key: "shopping", amount: 531, share: 0.15 },
    { key: "transport", amount: 284, share: 0.08 },
    { key: "subscriptions", amount: 167, share: 0.05 },
  ],
  total: 3486,
  usual: 375,
  // US banks first; Indian banks (HDFC, ICICI, SBI Card, Axis, Kotak, ...) are supported too.
  banks: ["Chase", "Amex", "Citi", "Capital One", "Bank of America", "Wells Fargo", "Discover", "+ Indian banks", "and more"],
  money: (n) => usd.format(n),
};

const IN: Market = {
  inbox: [
    { from: "HDFC Bank", subject: "Your credit card statement", kind: "PDF", icon: FileText },
    { from: "ICICI Bank", subject: "Transaction alert", kind: "Alert", icon: BellRing },
    { from: "Grocery store", subject: "Your bill", kind: "Photo", icon: Receipt },
  ],
  demo: [
    { key: "groceries", amount: 9840, share: 0.25 },
    { key: "food_delivery", amount: 6120, share: 0.16 },
    { key: "shopping", amount: 5450, share: 0.14 },
    { key: "transport", amount: 2860, share: 0.07 },
    { key: "subscriptions", amount: 1499, share: 0.04 },
  ],
  total: 38600,
  usual: 3780,
  banks: ["HDFC Bank", "ICICI Bank", "SBI Card", "SBI", "Axis Bank", "Kotak", "IDFC FIRST", "IndusInd", "YES Bank", "and more"],
  money: (n) => inr.format(n),
};

const delay = (s: number) => ({ "--d": `${s}s` }) as React.CSSProperties;

const PRIMARY =
  "spv-btn-shine inline-flex h-12 items-center gap-2 rounded-xl bg-amber-400 px-6 text-base font-semibold text-zinc-950 shadow-[0_10px_40px_-10px_rgba(251,191,36,.7)] hover:bg-amber-300";

function ExampleTag() {
  return <span className="shrink-0 rounded-full border border-white/10 px-2 py-0.5 text-[10px] tracking-wider text-zinc-500 uppercase">Example</span>;
}

export function HomeHero() {
  const india = useIndiaVisitor();
  const m = india ? IN : US;
  return (
    <>
      {/* Hero */}
      <section className="mx-auto grid w-full max-w-6xl items-center gap-12 px-4 sm:px-6 pt-8 pb-16 sm:pt-14 lg:grid-cols-[1.05fr_1fr]">
        <div className="min-w-0">
          <p className="mb-5 inline-flex items-center gap-2 rounded-full border border-amber-400/30 bg-amber-400/10 px-3 py-1 text-xs font-medium tracking-wide text-amber-200 uppercase">
            <ShieldCheck className="size-3.5" /> No bank login. No inbox access.
          </p>
          <h1 className="spv-display text-[2.4rem] leading-[1.05] font-extrabold text-balance sm:text-6xl">
            Every card, every receipt.{" "}
            <span className="spv-scribble">
              <span className="spv-shimmer">Down to the line item.</span>
              <svg viewBox="0 0 300 12" preserveAspectRatio="none" aria-hidden>
                <path d="M2 8 C 60 2, 120 11, 180 5 S 270 3, 298 7" fill="none" stroke="#fbbf24" strokeWidth="3" strokeLinecap="round" />
              </svg>
            </span>
          </h1>
          {india ? (
            <>
              <p className="mt-7 max-w-xl text-lg text-zinc-400">
                <strong className="font-medium text-zinc-200">SpendVault</strong> reads your bank and card statements, alerts and bills, shows where
                your money goes, and flags the subscriptions and fees worth cutting.
              </p>
              <p className="mt-4 max-w-xl text-base font-medium text-zinc-200">
                Upload your statement or forward statement emails. Password-protected PDFs work too.
              </p>
            </>
          ) : (
            <p className="mt-7 max-w-xl text-lg text-zinc-400">
              <strong className="font-medium text-zinc-200">SpendVault</strong> reads the statements, purchase alerts and receipts you forward,
              shows where your money goes right down to what was in the cart, and flags the subscriptions and fees worth cutting.
            </p>
          )}
          <div className="mt-7 flex flex-wrap gap-3">
            <Link href="/signup" className={PRIMARY}>
              Get started free <ArrowRight className="size-4" />
            </Link>
            <Link
              href="/login"
              className="inline-flex h-12 items-center rounded-xl border border-white/15 bg-white/5 px-6 text-base font-medium text-zinc-100 hover:bg-white/10"
            >
              Log in
            </Link>
          </div>
          <p className="mt-6 flex items-center gap-2 text-sm text-zinc-500">
            <span className="spv-live size-2 shrink-0 rounded-full bg-emerald-400" aria-hidden />
            {india ? "Free while in early access. Works with Indian banks and cards." : "Free while in early access. Made for US banks and cards."}
          </p>
        </div>

        <HeroStage m={m} />
      </section>

      {/* Works with: marquee */}
      <section aria-label="Works with" className="border-y border-white/10 bg-white/[0.02] py-5">
        <p className="mb-3 text-center font-mono text-[11px] tracking-[0.25em] text-zinc-500 uppercase">Works with</p>
        <div className="spv-marquee">
          <div className="spv-marquee-track">
            {[0, 1].map((copy) => (
              <div key={copy} aria-hidden={copy === 1 || undefined} className="flex shrink-0 items-center">
                {m.banks.map((b) => (
                  <span key={b} className="spv-display flex items-center gap-6 px-6 text-2xl font-semibold whitespace-nowrap text-zinc-400 sm:text-3xl">
                    {b}
                    <span className="size-1.5 rounded-full bg-amber-400/60" aria-hidden />
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}

function HeroStage({ m }: { m: Market }) {
  return (
    <div
      className="relative mx-auto w-full max-w-md min-w-0"
      role="img"
      aria-label="Example: a statement, a purchase alert and a receipt forwarded from an inbox become a spending dashboard"
    >
      {/* Inbox */}
      <div className="spv-tilt relative z-10 mx-2 rounded-2xl border border-white/10 bg-zinc-900/90 p-3 shadow-2xl backdrop-blur sm:mx-6">
        <div className="flex items-center justify-between gap-2 px-1 pb-2">
          <p className="flex items-center gap-1.5 text-xs font-medium text-zinc-400">
            <Mail className="size-3.5" aria-hidden /> Inbox
          </p>
          <ExampleTag />
        </div>
        <ul className="space-y-1.5">
          {m.inbox.map((r, i) => (
            <li
              key={r.from}
              data-first={i === 0 || undefined}
              className="spv-row flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2"
              style={delay(i * 3)}
            >
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-medium text-zinc-200">{r.from}</span>
                <span className="flex items-center gap-1 truncate text-[11px] text-zinc-500">
                  <r.icon className="size-3 shrink-0" aria-hidden /> {r.subject} · {r.kind}
                </span>
              </span>
              <span
                data-first={i === 0 || undefined}
                className="spv-sent shrink-0 rounded-full bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                style={delay(i * 3)}
              >
                Forwarded
              </span>
            </li>
          ))}
        </ul>
      </div>

      {/* Pipe into the vault */}
      <div className="relative mx-auto h-16 w-[3px]" aria-hidden>
        <div className="spv-pipe absolute inset-0 rounded-full" />
        <span className="spv-drop absolute top-0 left-1/2 grid size-6 place-items-center rounded-md bg-amber-400 text-zinc-950 shadow-[0_0_24px_rgba(251,191,36,.7)]">
          <Mail className="size-3.5" />
        </span>
      </div>

      {/* Dashboard */}
      <div className="spv-float">
        <div className="spv-sheen rounded-2xl border border-white/10 bg-zinc-900/80 p-5 shadow-[0_30px_80px_-30px_rgba(251,191,36,.35)] backdrop-blur">
          <div className="flex items-baseline justify-between gap-3">
            <p className="font-mono text-xs tracking-widest text-amber-300/80 uppercase">Spent in November</p>
            <p className="text-xs font-medium text-up">↑ 18% vs 3-month avg</p>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="text-3xl font-semibold tracking-tight tabular">{m.money(m.total)}</p>
            <span className="spv-in inline-flex items-center gap-1 rounded-full bg-emerald-400/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300" style={delay(1.2)}>
              <BadgeCheck className="size-3" aria-hidden /> Reconciled
            </span>
          </div>
          <div className="mt-4 flex h-2.5 overflow-hidden rounded-full bg-white/5">
            {m.demo.map((d, i) => (
              <div
                key={d.key}
                className="spv-grow"
                style={{ width: `${d.share * 100}%`, background: CATEGORY_META[d.key].color, ...delay(0.3 + i * 0.12) }}
              />
            ))}
          </div>
          <ul className="mt-4 space-y-2.5">
            {m.demo.map((d, i) => (
              <li key={d.key} className="spv-in flex items-center justify-between gap-3 text-sm" style={delay(0.5 + i * 0.12)}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="size-2.5 shrink-0 rounded-full" style={{ background: CATEGORY_META[d.key].color }} />
                  <span className="truncate text-zinc-300">{CATEGORY_META[d.key].label}</span>
                </span>
                <span className="font-medium tabular">{m.money(d.amount)}</span>
              </li>
            ))}
          </ul>
          <div className="spv-alert mt-4 flex gap-3 rounded-lg border border-red-400/30 bg-red-400/10 p-3 text-sm">
            <Bell className="mt-0.5 size-4 shrink-0 text-red-300" />
            <p>
              <span className="font-medium text-red-100">Food delivery is up 62%</span>
              <span className="text-zinc-400"> this month vs your usual {m.money(m.usual)}.</span>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

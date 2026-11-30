import { FollowUs } from "@/components/FollowUs";
import { CONTAINER, CONTAINER_NARROW } from "@/components/container";
import Link from "@/components/Link";

const LINK = "text-zinc-400 hover:text-zinc-200";

// The © / All rights reserved line is the canonical org footer copied verbatim
// from 3pandalabs/brand `footer/` (via AdVault) — do not reword it. The links
// row above it is an ADDITION, same pattern AdVault uses for its legal links.
// "Built by pandas. Loved by people." is brand `.footer-tagline` (DECIDED
// 2026-11-22). The footer uses the same container as the page it sits on, so
// its edges line up with the header and content.
export function Footer({ narrow = false }: { narrow?: boolean }) {
  return (
    <footer className="border-t border-white/10 py-8 text-sm">
      <div className={narrow ? CONTAINER_NARROW : CONTAINER}>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Link href="/calculators" className={LINK}>
              Calculators
            </Link>
            <Link href="/privacy" className={LINK}>
              Privacy
            </Link>
            <Link href="/terms" className={LINK}>
              Terms
            </Link>
            <a href="https://3pandalabs.com/contact" className={LINK}>
              Contact us
            </a>
            <Link href="/delete-account" className={LINK}>
              Delete account
            </Link>
          </nav>
          <FollowUs className="text-zinc-400" />
        </div>
        <div className="mt-6 flex flex-col gap-3 border-t border-white/5 pt-6 text-zinc-500 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-1">
            <p>
              <span>&copy; 3PandaLabs LLC, USA.</span>
              <span aria-hidden="true"> · </span>
              <span>All rights reserved.</span>
            </p>
            <p className="text-xs">Built by pandas. Loved by people.</p>
          </div>
          <div className="space-y-1 text-xs sm:text-right">
            <p>SpendVault is not financial advice.</p>
            <p>Some suggestions may earn us a commission. We never sell your data.</p>
          </div>
        </div>
      </div>
    </footer>
  );
}

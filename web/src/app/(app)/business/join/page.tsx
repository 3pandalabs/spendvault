"use client";

import { Briefcase } from "lucide-react";
import Link from "@/components/Link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Eyebrow } from "@/components/app-ui";
import { EmptyState, ErrorText, LoadError, Loading, Spinner } from "@/components/common";
import { Button } from "@/components/ui/button";
import { acceptAccountantInvite, errorMessage, getMe, previewAccountantInvite } from "@/lib/api";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";

export default function AccountantJoinPage() {
  return (
    <Suspense fallback={<Loading />}>
      <Join />
    </Suspense>
  );
}

const CODE_COPY: Record<string, string> = {
  invalid_or_expired_token: "This invite has expired, was cancelled or was already used. Ask for a new one.",
  wrong_account: "This invite was sent to a different email address. Sign in with that address to accept it.",
  cannot_accept_own_invite: "This is your own invite. Send it to your accountant's email instead.",
};

function Join() {
  const token = useSearchParams().get("token") ?? "";
  const { me, setMe } = useSession();
  const router = useRouter();
  const preview = useAsync(() => previewAccountantInvite(token), token ? `acct-invite:${token}` : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!token) return <EmptyState icon={<Briefcase />} title="No invite link" body="Open the link from your invite email." />;
  if (preview.error) return <LoadError error={preview.error} onRetry={preview.reload} />;
  if (!preview.data) return <Loading />;
  const p = preview.data;

  return (
    <div className="mx-auto max-w-lg py-6">
      <section className="spa-tile spa-glow spa-in rounded-2xl p-6">
        <Eyebrow>Accountant access</Eyebrow>
        <p className="spa-display mt-2 text-2xl font-bold">{p.ownerName ? `${p.ownerName} shared ${p.businessName ?? "their business"}` : "Business records invite"}</p>
        {p.valid ? (
          <>
            <p className="mt-2 text-sm text-fg-muted">
              You&apos;ll get read-only access to the transactions they marked as business, their receipts, a Schedule C summary and CSV exports for QuickBooks, Xero
              or your own sheet. You can&apos;t change anything and you won&apos;t see personal spending. Either of you can end it at any time.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button
                className="spa-shine"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    const r = await acceptAccountantInvite(token);
                    setMe(await getMe());
                    router.replace(`/business?client=${encodeURIComponent(r.ownerId)}`);
                  } catch (e) {
                    setError(errorMessage(e));
                    setBusy(false);
                  }
                }}
              >
                {busy ? <Spinner /> : <Briefcase />} Accept and view
              </Button>
              <Link href="/dashboard">
                <Button variant="ghost">Not now</Button>
              </Link>
            </div>
          </>
        ) : (
          <p className="mt-2 text-sm text-amber-200">
            {CODE_COPY[p.code ?? ""] ?? "This invite can't be used."} {p.code === "wrong_account" ? `(You're signed in as ${me.email}.)` : null}
          </p>
        )}
        <div className="mt-2">
          <ErrorText>{error}</ErrorText>
        </div>
      </section>
    </div>
  );
}

import NextLink from "next/link";
import type { ComponentProps } from "react";

/**
 * next/link with prefetch OFF by default.
 *
 * The web app runs on a Cloudflare Worker with a 10 ms CPU budget per request.
 * Next prefetches every link in the viewport, so one screen fired ~13 RSC
 * requests at once and some died with "Worker exceeded CPU time limit"
 * (users saw "Internal Server Error", 2026-11-30). Pages now load on click.
 * Pass prefetch explicitly to opt a link back in.
 */
export default function Link({ prefetch = false, ...props }: ComponentProps<typeof NextLink>) {
  return <NextLink prefetch={prefetch} {...props} />;
}

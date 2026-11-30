"use client";

import { useEffect } from "react";
import { isInAndroidApp } from "@/lib/appPayments";

/**
 * Runs the Android-app check on the first page the TWA opens (it starts at
 * /dashboard?source=twa), so the "in the app" flag is remembered for the
 * session before a redirect (e.g. to sign-in) drops the query string.
 */
export function AndroidAppMarker() {
  useEffect(() => {
    isInAndroidApp();
  }, []);
  return null;
}

// Digital Asset Links for the Android app (android/, package
// com.threepandalabs.spendvault). Chrome checks this file before it opens the
// site as a Trusted Web Activity; without a matching fingerprint the app shows
// a browser URL bar, and Play reviewers reject that as a "webview wrapper".
//
// A route handler rather than a file in public/: dot-directories are handled
// inconsistently by the Workers asset upload, and this guarantees
// `Content-Type: application/json`, which the Digital Asset Links API requires.
//
// TWO (or more) fingerprints belong here once the app exists on Play:
//   1. The UPLOAD key (below): signs the AAB we upload and any locally built APK.
//   2. The Play App Signing key(s): Google re-signs what users install.
// See android/PLAY_LISTING.md.
const SHA256_CERT_FINGERPRINTS = [
  // Upload key: C:\Users\Anil\Documents\keys\spendvault-upload.jks, alias "upload".
  "86:A9:23:C4:E9:C1:74:8F:BA:30:0B:20:56:68:F1:4B:5C:A7:E7:7D:AE:DE:C6:63:7B:A5:B3:29:5A:E0:3E:51",
  // Play App Signing keys (Play Console app 4974797314588819623, copied 2026-12-30):
  // classical key
  "48:A7:66:7C:9B:CF:D3:D1:CB:D3:76:51:E8:06:BD:A5:41:68:18:9F:D9:22:9B:9A:46:0B:D1:CA:A2:45:51:DA",
  // post-quantum (quantum-ready) key
  "FD:7A:B4:1E:93:C2:54:FB:2B:35:BA:9C:24:CD:F1:E4:D7:BF:27:A1:8E:CA:61:11:7B:C3:CC:9C:A2:AA:65:45",
];

const statements = [
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: "com.threepandalabs.spendvault",
      sha256_cert_fingerprints: SHA256_CERT_FINGERPRINTS,
    },
  },
];

export const dynamic = "force-static";

export function GET() {
  return new Response(JSON.stringify(statements, null, 2), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" },
  });
}

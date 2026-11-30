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
  // TODO(play-app-signing): after creating the app in Play Console, open
  // Test and release → Setup → App signing → "Copy all certificate fingerprints"
  // and add EVERY SHA-256 it lists here (App Signing key + any "Quantum-ready"
  // key), then deploy the web app BEFORE promoting a release. Until then,
  // installs from Play show a URL bar.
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

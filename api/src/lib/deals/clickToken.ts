// Opaque token on /go/deal links so a plain browser navigation (no bearer
// header) can still count the click for the right user. AES-256-GCM with the
// key passed in (callers use env.DATA_KEY), so the URL never shows the user id
// and can't be forged. Pure (no env/db).

import { decrypt, encrypt } from "../crypto.js";

export const CLICK_TOKEN_TTL_MS = 7 * 86_400_000;

export function makeClickToken(userId: string, offerId: string, key: string, now = Date.now()): string {
  return encrypt(`${userId}.${offerId}.${now + CLICK_TOKEN_TTL_MS}`, key).toString("base64url");
}

/** The user id, or null when the token is missing, forged, expired or for another offer. */
export function readClickToken(token: string | undefined, offerId: string, key: string, now = Date.now()): string | null {
  if (!token || token.length > 400) return null;
  try {
    const [userId, forOffer, exp] = decrypt(Buffer.from(token, "base64url"), key).toString("utf8").split(".");
    if (forOffer !== offerId || !(Number(exp) > now)) return null;
    return userId || null;
  } catch {
    return null;
  }
}

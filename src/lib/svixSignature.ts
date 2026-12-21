import { createHmac, timingSafeEqual } from "node:crypto";

// Verifies the signature of a webhook sent through Svix, which Resend uses: the headers svix-id, svix-timestamp and
// svix-signature ("v1,<base64>", several separated by spaces while a secret is being rotated). The signed text is
// "<id>.<timestamp>.<raw body>", signed with HMAC SHA-256 and the base64 part of the "whsec_" secret.
// Written here instead of added as a dependency: it is a few lines and has no other use.

/** A delivery older or newer than this is refused, so a captured request cannot be replayed later. */
export const SVIX_TOLERANCE_SECONDS = 5 * 60;

export function verifySvixSignature(args: {
  secret: string;
  rawBody: string;
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
  /** Seconds since 1970; a parameter so a test never waits for the clock. */
  nowSeconds?: number;
}): boolean {
  const { secret, rawBody, id, timestamp, signature } = args;
  if (!id || !timestamp || !signature) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > SVIX_TOLERANCE_SECONDS) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key)
    .update(`${id}.${timestamp}.${rawBody}`)
    .digest();

  for (const part of signature.split(" ")) {
    const [version, value] = part.split(",");
    if (version !== "v1" || !value) continue;
    const given = Buffer.from(value, "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      return true;
    }
  }
  return false;
}

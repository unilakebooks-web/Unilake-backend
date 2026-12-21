import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";

// ============================================================
// CLICKS ON CAMPAIGN LINKS
// ============================================================
//
// Every button and linked image in a campaign points at our own redirect (`/api/public/email/click/<token>`),
// which counts the click and sends the reader on. No pixel and no open tracking: a click is the reader's own act.
// A mail scanner that follows links can add a few clicks; a HEAD request is never counted.

/** A token is 16 random bytes in base64url (22 characters). Anything else cannot be one of ours. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,64}$/;

/** A stored target is sent to again only if it is still an https link without a `user@` part. */
export function isSafeRedirectTarget(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

/** Where the reader goes: the stored target, or the home page for an unknown token or an unsafe target. */
export async function resolveClick(
  token: string,
  count: boolean
): Promise<string> {
  const home = config.frontendUrl;
  if (!TOKEN_SHAPE.test(token)) return home;
  const link = await prisma.emailLink.findUnique({
    where: { token },
    select: { targetUrl: true, recipientId: true },
  });
  if (!link || !isSafeRedirectTarget(link.targetUrl)) return home;
  if (count) {
    // The reader is sent on whatever happens to the counting.
    try {
      await prisma.emailLink.update({
        where: { token },
        data: { clickCount: { increment: 1 } },
      });
      await prisma.broadcastRecipient.updateMany({
        where: { id: link.recipientId },
        data: { clickCount: { increment: 1 } },
      });
      await prisma.broadcastRecipient.updateMany({
        where: { id: link.recipientId, firstClickedAt: null },
        data: { firstClickedAt: new Date() },
      });
    } catch (err) {
      logger.error({ err }, "[Click] Could not count a click");
    }
  }
  return link.targetUrl;
}

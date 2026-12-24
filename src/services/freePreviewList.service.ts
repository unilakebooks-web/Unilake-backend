import { prisma } from "../lib/prisma.js";
import { getUserGeneratedCovers } from "./order.service.js";

/** Newest first, and never more than this many cards: previews live for a week, so this is generous. */
const MAX_FREE_PREVIEWS = 20;

/**
 * The signed-in customer's own free previews that have no order yet, newest first, for My Orders.
 *
 * Included: a session of this customer (never a shared link, never someone else's) that is making or
 * showing its free pages (GENERATING_PREVIEW or PREVIEW_READY), has no order, is not an admin sample,
 * has not expired and has had neither its photo nor its files deleted.
 *
 * Left out on purpose: a session with an order (the order card shows it, whatever its state), a session
 * whose paid preview was bought (the Paid previews list shows it), earlier steps (no photo or no
 * generation started yet), a failed or expired session, and a session the data deletion has cleared.
 * Nothing is written here. Opening a card goes to the existing preview page, whose own checks decide
 * what the customer may do there.
 */
export async function listUserFreePreviews(userId: string) {
  const sessions = await prisma.orderSession.findMany({
    where: {
      userId,
      isSample: false,
      order: null,
      status: { in: ["GENERATING_PREVIEW", "PREVIEW_READY"] },
      expiresAt: { gte: new Date() },
      photoDeletedAt: null,
      filesDeletedAt: null,
      OR: [
        { paidPreview: null },
        { paidPreview: { isNot: { status: "PAID" } } },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: MAX_FREE_PREVIEWS,
    select: {
      id: true,
      status: true,
      childName: true,
      coverType: true,
      createdAt: true,
      expiresAt: true,
      comic: { select: { id: true, title: true, coverThumbnailUrls: true } },
    },
  });
  const covers = await getUserGeneratedCovers(
    sessions.map((session) => session.id)
  );

  return sessions.map((session) => ({
    sessionId: session.id,
    comic: session.comic,
    // Null when nothing is generated yet: the client shows the comic's marketing thumbnail instead.
    generatedCover: covers.get(session.id) ?? null,
    childName: session.childName,
    coverType: session.coverType,
    // Still being made, or ready to look at.
    ready: session.status === "PREVIEW_READY",
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  }));
}

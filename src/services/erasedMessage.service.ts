import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import type { Prisma } from "../generated/prisma/client.js";
import { scrubPaymentPayload } from "../utils/scrubPaymentPayload.js";
import { ERASED_EMAIL_DOMAIN } from "../config/dataRequests.js";

// A payment or courier message can arrive after the person's data was erased, and carries their
// contact details. It is cut down once handled. An erased order is the only one with no name,
// street, phone or email at all.

const ERASED_ORDER = {
  notificationEmail: null,
  shippingName: null,
  shippingLine1: null,
  shippingPhone: null,
} satisfies Prisma.OrderWhereInput;

/** The same for a late message about a preview fee, whose buyer's account was erased. */
export async function scrubIfPreviewErased(
  eventId: string,
  payload: unknown,
  razorpayOrderId: string
): Promise<void> {
  try {
    const preview = await prisma.paidPreview.findFirst({
      where: {
        OR: [{ razorpayOrderId }, { supersededRazorpayOrderIds: { has: razorpayOrderId } }],
      },
      select: { userId: true },
    });
    if (!preview) return;
    const user = await prisma.user.findUnique({
      where: { id: preview.userId },
      select: { email: true },
    });
    if (user && !user.email.endsWith(`@${ERASED_EMAIL_DOMAIN}`)) return;
    await prisma.webhookEvent.updateMany({
      where: { eventId },
      data: { payloadJson: scrubPaymentPayload(payload) as Prisma.InputJsonValue },
    });
  } catch (err) {
    logger.warn({ err, eventId }, "[Data requests] could not cut down a late message");
  }
}

/** Best effort: it never fails the webhook. */
export async function scrubIfOrderErased(
  eventId: string,
  payload: unknown,
  where: Prisma.OrderWhereInput
): Promise<void> {
  try {
    const erased = await prisma.order.findFirst({
      where: { AND: [where, ERASED_ORDER] },
      select: { id: true },
    });
    if (!erased) return;
    await prisma.webhookEvent.updateMany({
      where: { eventId },
      data: {
        payloadJson: scrubPaymentPayload(payload) as Prisma.InputJsonValue,
      },
    });
  } catch (err) {
    logger.warn(
      { err, eventId },
      "[Data requests] could not cut down a late message"
    );
  }
}

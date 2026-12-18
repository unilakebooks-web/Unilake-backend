import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import type { Prisma } from "../generated/prisma/client.js";
import { scrubPaymentPayload } from "../utils/scrubPaymentPayload.js";

// A payment or courier message can arrive after the person's data was erased, and carries their
// contact details. It is cut down once handled. An erased order is the only one with no name,
// street, phone or email at all.

const ERASED_ORDER = {
  notificationEmail: null,
  shippingName: null,
  shippingLine1: null,
  shippingPhone: null,
} satisfies Prisma.OrderWhereInput;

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

import { prisma } from "../lib/prisma.js";
import { ConflictError, NotFoundError } from "../utils/errors.js";
import type { ChangeNotificationEmailInput } from "../validators/order.schema.js";

// Staff change the address an order's emails go to. The customer cannot do this once the order is paid
// (the session is locked at checkout), so support needs a way. Like the address edit, this bypasses the
// customer-side lock on purpose. Notifications read the session's copy first and the order's copy second,
// and the shipment reads the order's copy first, so both are written together or not at all.

export async function changeOrderNotificationEmail(
  orderId: string,
  input: ChangeNotificationEmailInput,
  onPreviousEmail?: (previous: string | null) => void
) {
  let previous: string | null = null;
  const result = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orderSessionId: true,
        status: true,
        notificationEmail: true,
      },
    });
    if (!order) {
      throw new NotFoundError("Order not found");
    }
    if (order.status === "CANCELLED") {
      throw new ConflictError("This order is cancelled");
    }

    // Guarded on the status that was read: a cancel that lands in between makes the write match nothing.
    const { count } = await tx.order.updateMany({
      where: { id: orderId, status: order.status },
      data: { notificationEmail: input.email },
    });
    if (count === 0) {
      throw new ConflictError(
        "The order changed while the email was being saved. Reload the page and try again."
      );
    }
    await tx.orderSession.update({
      where: { id: order.orderSessionId },
      data: { notificationEmail: input.email },
    });

    previous = order.notificationEmail;
    return { orderId, notificationEmail: input.email };
  });
  onPreviousEmail?.(previous);
  return result;
}

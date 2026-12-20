// Razorpay's refund and dispute messages. They may repeat, arrive out of order, or report a
// refund made in the Razorpay dashboard. A status never goes backwards, and nothing here
// changes where an order is in fulfilment.

import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import type { RazorpayRefund } from "../lib/razorpayRefunds.js";
import { unrefundedAmount } from "../utils/refundState.js";
import {
  emailRefundOnce,
  fromSmallestUnit,
  lockOrder,
  recomputeRefunded,
  refundMove,
  refundStatusOf,
} from "./refund.service.js";
import { recordExtraPaymentRefundEvent } from "./extraPayment.service.js";
import { recordPreviewDispute, recordPreviewRefundEvent } from "./paidPreviewRefund.service.js";

type PaymentEntity = { id?: string; order_id?: string; captured?: boolean };

export type DisputeEntity = {
  id?: string;
  payment_id?: string;
  amount?: number;
  currency?: string;
};

/** The order a payment belongs to, also when it paid an amount the customer has since replaced. */
async function orderOfPayment(
  paymentId: string,
  razorpayOrderId: string | undefined
) {
  const own = await prisma.order.findUnique({
    where: { razorpayPaymentId: paymentId },
  });
  if (own) return own;
  if (!razorpayOrderId) return null;
  return prisma.order.findFirst({
    where: {
      OR: [
        { razorpayOrderId },
        { supersededRazorpayOrderIds: { has: razorpayOrderId } },
      ],
    },
  });
}

async function linkEvent(eventId: string, orderId: string): Promise<void> {
  await prisma.webhookEvent
    .update({ where: { eventId }, data: { orderId } })
    .catch((err) =>
      logger.error(
        { err, eventId },
        "Could not link the refund event to its order"
      )
    );
}

export async function handleRefundEvent(
  eventType: string,
  eventId: string,
  refund: RazorpayRefund | undefined,
  payment: PaymentEntity | undefined
): Promise<void> {
  const paymentId = refund?.payment_id ?? payment?.id;
  if (!refund?.id || !paymentId) {
    logger.error(
      { eventId, eventType },
      "Refund event without a refund or payment id"
    );
    return;
  }
  // Razorpay returns money it never captured by itself. No sale, nothing to record.
  if (payment?.captured === false) {
    logger.info(
      { eventId, paymentId },
      "Automatic refund of an uncaptured payment"
    );
    return;
  }

  const order = await orderOfPayment(paymentId, payment?.order_id);
  if (!order) {
    // A refund of a paid preview fee has its own record.
    const previewStatus =
      eventType === "refund.processed"
        ? "PROCESSED"
        : eventType === "refund.failed"
          ? "FAILED"
          : refundStatusOf(refund.status);
    if (await recordPreviewRefundEvent(paymentId, refund, previewStatus)) return;
    logger.error(
      { eventId, paymentId, refundId: refund.id },
      "Refund event for a payment with no order here, admin follow-up needed"
    );
    return;
  }
  await linkEvent(eventId, order.id);
  // The event name is the newer word: a "created" message can still say the old status.
  const status =
    eventType === "refund.processed"
      ? "PROCESSED"
      : eventType === "refund.failed"
        ? "FAILED"
        : refundStatusOf(refund.status);

  // The refund can be reported before the payment itself was processed here; it is still
  // recorded, or it would be lost.
  const beforeCapture =
    !order.razorpayPaymentId &&
    !!payment?.order_id &&
    order.razorpayOrderId === payment.order_id;
  if (order.razorpayPaymentId !== paymentId && !beforeCapture) {
    // The refund of a payment on a replaced Razorpay order has its own record.
    if (await recordExtraPaymentRefundEvent(paymentId, refund, status)) return;
    // Money of a second payment: the order's own sale is unchanged.
    logger.error(
      { eventId, paymentId, orderId: order.id, refundId: refund.id },
      "Refund of a payment that is not the order's own, not counted"
    );
    return;
  }

  const row = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, order.id);
    const existing =
      (await tx.orderRefund.findUnique({
        where: { razorpayRefundId: refund.id },
      })) ??
      (refund.receipt
        ? await tx.orderRefund.findFirst({
            where: {
              id: refund.receipt,
              orderId: order.id,
              razorpayRefundId: null,
            },
          })
        : null);

    if (!existing) {
      const created = await tx.orderRefund.create({
        data: {
          orderId: order.id,
          razorpayPaymentId: paymentId,
          razorpayRefundId: refund.id,
          createdAt: new Date(),
          amount: fromSmallestUnit(refund.amount, order.currency),
          currency: order.currency,
          status,
          source: "RAZORPAY",
          ...(status === "PROCESSED" && { processedAt: new Date() }),
        },
      });
      logger.error(
        { orderId: order.id, refundId: created.id, orderStatus: order.status },
        "A refund made outside the admin panel was recorded, the order is not cancelled"
      );
      await recomputeRefunded(tx, order.id);
      return created;
    }

    const data = refundMove(existing, status, refund.id);
    if (!data) return existing;
    const updated = await tx.orderRefund.update({
      where: { id: existing.id },
      data,
    });
    await recomputeRefunded(tx, order.id);
    return updated;
  });

  if (row.status === "FAILED") {
    logger.error(
      { orderId: order.id, refundId: row.id },
      "A refund failed at Razorpay, admin follow-up needed"
    );
  }
  await emailRefundOnce(row);
}

const DISPUTE_RANK: Record<string, number> = {
  open: 1,
  under_review: 2,
  action_required: 2,
  won: 3,
  lost: 3,
  closed: 4,
};

export async function handleDisputeEvent(
  eventType: string,
  eventId: string,
  dispute: DisputeEntity | undefined,
  payment: PaymentEntity | undefined
): Promise<void> {
  const paymentId = dispute?.payment_id ?? payment?.id;
  const phase = eventType.replace("payment.dispute.", "");
  const status = phase === "created" ? "open" : phase;
  if (!dispute?.id || !paymentId || !DISPUTE_RANK[status]) {
    logger.error(
      { eventId, eventType },
      "Dispute event that cannot be read, check Razorpay"
    );
    return;
  }
  const order = await orderOfPayment(paymentId, payment?.order_id);
  if (!order) {
    if (await recordPreviewDispute(paymentId, payment?.order_id, dispute.id, status)) return;
    logger.error(
      { eventId, paymentId, disputeId: dispute.id },
      "Dispute on a payment with no order here, admin follow-up needed"
    );
    return;
  }
  await linkEvent(eventId, order.id);
  logger.error(
    { orderId: order.id, disputeId: dispute.id, status },
    "Payment dispute reported by Razorpay, answer it in the Razorpay dashboard"
  );
  if (order.razorpayPaymentId !== paymentId) return;
  const disputeId = dispute.id;

  await prisma.$transaction(async (tx) => {
    await lockOrder(tx, order.id);
    const current = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      select: {
        amount: true,
        currency: true,
        disputeId: true,
        disputeStatus: true,
      },
    });
    const rank = DISPUTE_RANK[current.disputeStatus ?? ""] ?? 0;
    const sameDispute = current.disputeId === disputeId;
    // An older message of this dispute, or a finished second dispute over an open one, is not shown.
    const stale = sameDispute
      ? DISPUTE_RANK[status]! < rank
      : rank > 0 && rank < 3 && DISPUTE_RANK[status]! >= 3;
    if (!stale) {
      await tx.$executeRaw`UPDATE "orders" SET "disputeId" = ${disputeId}, "disputeStatus" = ${status} WHERE "id" = ${order.id}`;
    }

    if (status !== "lost" || typeof dispute.amount !== "number") return;
    // A lost dispute takes the money back: it counts as a refund.
    const counted = await tx.orderRefund.findUnique({
      where: { razorpayDisputeId: disputeId },
    });
    if (counted) return;
    const rows = await tx.orderRefund.findMany({
      where: { orderId: order.id },
      select: { amount: true, status: true },
    });
    const amount = Prisma.Decimal.min(
      fromSmallestUnit(dispute.amount, current.currency),
      unrefundedAmount(current.amount, rows)
    );
    if (amount.lte(0)) return;
    await tx.orderRefund.create({
      data: {
        orderId: order.id,
        razorpayPaymentId: paymentId,
        razorpayDisputeId: disputeId,
        createdAt: new Date(),
        amount,
        currency: current.currency,
        status: "PROCESSED",
        source: "DISPUTE_LOST",
        processedAt: new Date(),
      },
    });
    await recomputeRefunded(tx, order.id);
  });
}

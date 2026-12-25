// Admin cancellation of a paid order that has not shipped, with a full refund.
//
// Order of work: claim the order (from then on the print, shipment and generation steps refuse
// it), cancel the courier booking outside any transaction, then ONE transaction that flips the
// order to CANCELLED, gives the coupon use back and records the refund, and only after that the
// queued jobs, the Razorpay call and the email.

import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { cancelOrder as cancelCourierOrder } from "../lib/shiprocket.js";
import {
  pdfCompilationQueue,
  sdGenerationQueue,
  shiprocketQueue,
} from "../jobs/queues.js";
import { AppError, ConflictError, NotFoundError } from "../utils/errors.js";
import {
  courierOutcome,
  saysAlreadyCancelled,
} from "../utils/courierOutcome.js";
import { withinLimit } from "../utils/queueWait.js";
import { cancelPlan, isOpenRefund, refundView } from "../utils/refundState.js";
import {
  CANCEL_RESUME_AFTER_MS,
  COURIER_CANCEL_TIMEOUT_MS,
  OPEN_DISPUTE_STATUSES,
} from "../config/refunds.js";
import { releasePaidCouponInTx } from "./couponCheckout.service.js";
import {
  emailCancellationOnce,
  lockOrder,
  openRefundInTx,
  sendRefund,
  syncRefundsBeforeAction,
} from "./refund.service.js";
import { returnUsedCreditInTx } from "./paidPreviewCredit.service.js";
import { openFeeRefundInTx, sendPreviewRefundSafely } from "./paidPreviewRefund.service.js";

export type CancelInput = {
  reason: string;
  /** Needed when the print file was already marked as handed to the printer. */
  printerInformed?: boolean;
  /** The admin cancelled the booking in the courier's panel. Needed once an AWB exists. */
  courierCancelled?: boolean;
  /** Also send back the paid preview fee this order used. Left out means yes. */
  refundPreviewFee?: boolean;
};

/**
 * "definite" means the courier answered and refused, so nothing changed there. Anything else
 * (no answer, a server error) leaves it unknown.
 */
async function cancelAtCourier(
  shiprocketOrderId: string
): Promise<"done" | "definite" | "unknown"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      cancelCourierOrder({ shiprocketOrderIds: [shiprocketOrderId] }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("courier_timeout")),
          COURIER_CANCEL_TIMEOUT_MS
        );
      }),
    ]);
    return "done";
  } catch (err) {
    logger.error(
      { err, shiprocketOrderId },
      "[Cancel] Courier cancellation failed"
    );
    const message = err instanceof Error ? err.message : "";
    // A repeat after a lost answer: already cancelled is what we wanted.
    if (saysAlreadyCancelled(err)) return "done";
    const status = Number(/failed with HTTP (\d{3})/.exec(message)?.[1]);
    return status >= 400 && status < 500 && status !== 408 && status !== 429
      ? "definite"
      : "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/** Waiting jobs of the book. A running one cannot be removed; the guards in the services stop it. */
async function removeQueuedJobs(sessionId: string): Promise<void> {
  const rows = await prisma.pageVersion.findMany({
    where: {
      orderSessionId: sessionId,
      status: { notIn: ["SD_READY", "FAILED"] },
    },
    select: { id: true },
  });
  const jobs: [typeof sdGenerationQueue, string][] = [
    ...rows.map((row): [typeof sdGenerationQueue, string] => [
      sdGenerationQueue,
      row.id,
    ]),
    [pdfCompilationQueue, sessionId],
    [shiprocketQueue, sessionId],
  ];
  for (const [queue, id] of jobs) {
    try {
      const job = await withinLimit(queue.getJob(id));
      if (job) await withinLimit(job.remove());
    } catch (err) {
      logger.warn(
        { err, sessionId, jobId: id },
        "[Cancel] Could not remove a queued job"
      );
    }
  }
}

async function couponNote(orderId: string): Promise<string | null> {
  const use = await prisma.couponRedemption.findUnique({
    where: { orderId },
    select: {
      coupon: { select: { code: true, isActive: true, usageLimit: true } },
    },
  });
  const coupon = use?.coupon;
  if (!coupon || coupon.isActive || coupon.usageLimit === null) return null;
  return `The use of coupon ${coupon.code} was given back, but the coupon is switched off. Switch it on if it should work again.`;
}

export async function cancelPaidOrder(
  orderId: string,
  input: CancelInput,
  adminId: string
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { refunds: { select: { status: true, source: true } } },
  });
  if (!order) throw new NotFoundError("Order not found");
  if (order.status === "CANCELLED") {
    // The admin confirms that a booking which could not be taken back is now cancelled.
    if (order.courierCancelFailedAt && input.courierCancelled) {
      await prisma.order.updateMany({
        where: { id: orderId, status: "CANCELLED" },
        data: { courierCancelFailedAt: null },
      });
      logger.info(
        { orderId, adminId },
        "[Cancel] Courier booking confirmed cancelled"
      );
      return {
        orderId,
        status: "CANCELLED" as const,
        refund: null,
        couponNote: null,
      };
    }
    throw new ConflictError("This order is already cancelled.");
  }

  const previousClaim = order.cancelRequestedAt;
  const plan = cancelPlan(order);
  if (plan.action !== "cancel") {
    // An order that moved past cancelling while a claim was waiting is let go again.
    if (previousClaim) {
      await prisma.order.updateMany({
        where: {
          id: orderId,
          status: order.status,
          cancelRequestedAt: previousClaim,
        },
        data: {
          cancelRequestedAt: null,
          cancelReason: null,
          cancelledById: null,
        },
      });
    }
    throw new ConflictError(
      previousClaim
        ? `${plan.reason} The hold on this order was removed.`
        : plan.reason
    );
  }
  if (!order.razorpayPaymentId) {
    throw new ConflictError(
      "This order has no Razorpay payment recorded, check it in Razorpay."
    );
  }
  if (
    order.disputeStatus &&
    OPEN_DISPUTE_STATUSES.includes(order.disputeStatus)
  ) {
    throw new ConflictError(
      "This payment is disputed at Razorpay, which does not allow a refund. Answer the dispute there."
    );
  }
  if (order.refunds.some((r) => isOpenRefund(r) && r.source !== "RAZORPAY")) {
    throw new ConflictError(
      "A refund of this order is still in progress. Wait for it to finish."
    );
  }
  if (order.sentToPrinterAt && !input.printerInformed) {
    throw new AppError(
      "This order was sent to the printer. Tell the printer to stop, then confirm.",
      409,
      "PRINTER_CONFIRMATION_REQUIRED"
    );
  }
  if (plan.courier === "panel" && !input.courierCancelled) {
    throw new AppError(
      "An AWB exists. Cancel the shipment in the Shiprocket panel, then confirm.",
      409,
      "COURIER_CONFIRMATION_REQUIRED"
    );
  }

  // Refunds made at Razorpay are recorded first: only what is left is refunded.
  await syncRefundsBeforeAction(order);

  const claimedAt = new Date();
  if (
    previousClaim &&
    claimedAt.getTime() - previousClaim.getTime() < CANCEL_RESUME_AFTER_MS
  ) {
    throw new ConflictError(
      "This order is already being cancelled. Wait a minute and reload."
    );
  }
  const claim = await prisma.order.updateMany({
    where: {
      id: orderId,
      status: order.status,
      cancelRequestedAt: previousClaim,
    },
    data: {
      cancelRequestedAt: claimedAt,
      cancelReason: input.reason,
      cancelledById: adminId,
    },
  });
  if (claim.count !== 1)
    throw new ConflictError("This order changed, reload the page.");

  if (plan.courier === "api" && !input.courierCancelled) {
    const outcome = await cancelAtCourier(order.shiprocketOrderId!);
    if (outcome === "definite") {
      await prisma.order.updateMany({
        where: {
          id: orderId,
          cancelRequestedAt: claimedAt,
          status: order.status,
        },
        // The reason stays: it tells the order page to ask for the panel confirmation.
        data: { cancelRequestedAt: null },
      });
      throw new AppError(
        "Shiprocket refused to cancel the booking. Nothing was changed. Cancel it in the Shiprocket panel, then cancel here again and confirm that.",
        502,
        "COURIER_CANCEL_FAILED"
      );
    }
    if (outcome === "unknown") {
      throw new AppError(
        "Shiprocket did not answer, so the booking may or may not be cancelled. The order is held. Press Cancel again in a minute.",
        502,
        "COURIER_CANCEL_UNKNOWN"
      );
    }
  }

  // A courier "cancelled" that our own cancellation caused (the panel, or an earlier press)
  // gives the coupon back, whatever the tracking shows by now.
  const releaseCoupon =
    plan.releaseCoupon ||
    (courierOutcome(order.trackingStatus) === "CANCELLED" &&
      (!!input.courierCancelled || !!previousClaim));

  let feeRefund: Awaited<ReturnType<typeof openFeeRefundInTx>> = null;
  const refund = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    // The courier fields are part of the guard: a booking or AWB made meanwhile must be cancelled first.
    const flip = await tx.order.updateMany({
      where: {
        id: orderId,
        status: order.status,
        cancelRequestedAt: claimedAt,
        shiprocketOrderId: order.shiprocketOrderId,
        awbNumber: order.awbNumber,
      },
      // Every courier booking was cancelled or confirmed cancelled to get here.
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        courierCancelFailedAt: null,
      },
    });
    if (flip.count !== 1)
      throw new ConflictError("This order changed, reload and cancel again.");
    if (releaseCoupon) await releasePaidCouponInTx(tx, orderId);
    // The preview fee: sent back, or else its credit can be used again (and so also refunded).
    if (order.paidPreviewId) {
      if (input.refundPreviewFee !== false) {
        feeRefund = await openFeeRefundInTx(tx, order.paidPreviewId, ["APPLIED"]);
      }
      // Not refunded, or it cannot be while the payment is disputed: the credit is returned.
      if (!feeRefund) await returnUsedCreditInTx(tx, orderId);
    }
    const current = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
    });
    // A rest too small for Razorpay must not stop the cancellation.
    return openRefundInTx(tx, current, {
      reason: input.reason,
      adminId,
      skipBelowMinimum: true,
    });
  });

  logger.info(
    {
      orderId,
      adminId,
      fromStatus: order.status,
      courier: plan.courier,
      refundId: refund?.id ?? null,
    },
    "[Cancel] Order cancelled"
  );

  // The Bill of Supply of a cancelled order is never deleted or changed: it stays as issued. The books are put
  // right by a Credit Note that the team issues by hand, so this says so loudly, and the order page shows it too.
  try {
    const bill = await prisma.billingDocument.findFirst({
      where: { docType: "BOS", orderId, status: "ISSUED" },
      select: { serial: true },
    });
    if (bill) {
      logger.warn(
        { event: "billing_cancelled_order_needs_credit_note", orderId, serial: bill.serial },
        "[Cancel] This order has a Bill of Supply. Issue a Credit Note against it"
      );
    }
  } catch (err) {
    logger.error({ err, orderId }, "[Cancel] Could not check the order for a Bill of Supply");
  }

  // From here on the order is cancelled whatever happens: each step only logs.
  await removeQueuedJobs(order.orderSessionId).catch((err) => {
    logger.error({ err, orderId }, "[Cancel] Could not remove the queued jobs");
  });
  const sent = refund
    ? await sendRefund(refund.id).catch((err) => {
        logger.error(
          { err, orderId, refundId: refund.id },
          "[Cancel] Sending the refund failed"
        );
        return refund;
      })
    : null;
  if (feeRefund) await sendPreviewRefundSafely(feeRefund);
  // Already sent when the refund was accepted; otherwise this says it is still to come.
  await emailCancellationOnce(orderId).catch((err) => {
    logger.error(
      { err, orderId },
      "[Cancel] Could not announce the cancellation"
    );
  });
  const note = releaseCoupon
    ? await couponNote(orderId).catch((err) => {
        logger.warn({ err, orderId }, "[Cancel] Could not read the coupon");
        return null;
      })
    : null;

  return {
    orderId,
    status: "CANCELLED" as const,
    refund: sent ? refundView(sent) : null,
    couponNote: note,
  };
}

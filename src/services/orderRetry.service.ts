// The two admin buttons that move a stuck order on: retry a print file,
// and run a paid order's missed steps again.
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { pdfCompilationQueue } from "../jobs/queues.js";
import { AppError, ConflictError, NotFoundError } from "../utils/errors.js";
import { canRetryPdf } from "../utils/canRetryPdf.js";
import { QueueTimeoutError, withinLimit } from "../utils/queueWait.js";
import { emitSessionPaidReady } from "../websocket/event.js";
import { notifyBookReady } from "./notification.service.js";
import { maybeMarkPaidReady } from "./session.service.js";
import { applyCapturedPayment } from "./webhook.service.js";

const queueUnreachable = () =>
  new AppError(
    "The queue is not reachable. Nothing was changed. Try again in a few minutes.",
    503,
    "QUEUE_UNAVAILABLE"
  );

/** The job kept in the queue for this print file, refused while it can still run. */
async function finishedPdfJob(sessionId: string) {
  try {
    const job = await withinLimit(pdfCompilationQueue.getJob(sessionId));
    if (!job) return undefined;
    const state = await withinLimit(job.getState());
    if (state !== "failed" && state !== "completed") {
      throw new ConflictError(
        "The print file is already being built, check again in a few minutes."
      );
    }
    return job;
  } catch (err) {
    if (!(err instanceof QueueTimeoutError)) throw err;
    throw queueUnreachable();
  }
}

/** Queues the print file again for an order whose compilation failed or stalled. */
export async function retryPdfForOrder(
  orderId: string
): Promise<{ orderId: string }> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      cancelRequestedAt: true,
      orderSessionId: true,
      orderSession: {
        select: { status: true, filesDeletedAt: true, updatedAt: true },
      },
    },
  });

  if (!order) {
    throw new NotFoundError(`Order ${orderId} not found`);
  }

  if (!canRetryPdf(order)) {
    throw new ConflictError(
      "The print file can only be retried for an order whose print file failed or stalled and whose pages still exist."
    );
  }

  const sessionId = order.orderSessionId;

  const job = await finishedPdfJob(sessionId);

  // Guarded so two clicks queue it once: the first one moves updatedAt.
  const { count } = await prisma.orderSession.updateMany({
    where: {
      id: sessionId,
      status: order.orderSession.status,
      updatedAt: order.orderSession.updatedAt,
    },
    data: { status: "CONFIRMED" },
  });
  if (count === 0) {
    throw new ConflictError("This order changed, reload the page.");
  }

  try {
    // The failed job is kept for a week under this same id, and the queue
    // silently ignores an add whose id it already has.
    if (job) await withinLimit(job.remove());
    await withinLimit(
      pdfCompilationQueue.add(
        "compile-pdf",
        { orderSessionId: sessionId },
        { jobId: sessionId }
      )
    );
  } catch (err) {
    // Nothing is queued: put the failed state back so the button stays usable.
    await prisma.orderSession.updateMany({
      where: { id: sessionId, status: "CONFIRMED" },
      data: { status: "PDF_FAILED" },
    });
    logger.error(
      { err, orderId, sessionId },
      "[Order Attention] Could not queue the print file again"
    );
    if (err instanceof QueueTimeoutError) throw queueUnreachable();
    throw err;
  }

  logger.info(
    { orderId, sessionId },
    "[Order Attention] Print file queued again"
  );
  return { orderId };
}

/**
 * Runs the paid steps of an order again when its pages were never queued. Uses
 * the same function as the payment webhook and the customer's own page, which is
 * safe to run twice: a paid order is not flipped, billed or redeemed again.
 */
export async function rerunPaidStepsForOrder(
  orderId: string
): Promise<{ orderId: string }> {
  const found = await prisma.order.findUnique({
    where: { id: orderId },
    include: { orderSession: true },
  });

  if (!found) {
    throw new NotFoundError(`Order ${orderId} not found`);
  }

  if (
    found.status !== "PAID" ||
    found.cancelRequestedAt ||
    found.paidAfterDeletionAt ||
    (found.orderSession.status !== "PAID" &&
      found.orderSession.status !== "AWAITING_PAYMENT")
  ) {
    throw new ConflictError(
      "Only a paid order whose book has not started can be run again."
    );
  }

  if (!found.razorpayOrderId || !found.razorpayPaymentId) {
    throw new ConflictError(
      "This order has no Razorpay payment recorded, check it in Razorpay."
    );
  }

  // The order is already PAID, so nothing is flipped, credited or numbered again and no payment time is needed.
  await applyCapturedPayment(
    found,
    found.razorpayOrderId,
    found.razorpayPaymentId,
    null
  );

  // Pages that were all made already queue nothing, so no worker would ever
  // finish the book. A no-op while anything is still being made.
  if ((await maybeMarkPaidReady(found.orderSessionId)) === "ready") {
    emitSessionPaidReady(found.orderSessionId);
    notifyBookReady(found.orderSessionId).catch((err) =>
      logger.error(
        { err, orderId },
        "[Order Attention] notifyBookReady failed (swallowed)"
      )
    );
  }
  return { orderId };
}

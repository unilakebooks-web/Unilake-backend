import { prisma } from "../lib/prisma.js";
import { verifyWebhookSignature } from "../lib/razorpay.js";
import { logger } from "../lib/logger.js";
import {
  enqueuePaidGenerationJobs,
  maybeMarkPaidReady,
} from "./session.service.js";
import { emitSessionPaidReady } from "../websocket/event.js";
import { Prisma, type Order, type OrderSession } from "../generated/prisma/client.js";
import { config } from "../config/env.js";
import { isValidSweepSecret } from "../utils/sweepAuth.js";
import { paymentMadeAt, paymentMatchesOrder, type PaymentFields } from "../utils/paymentMatch.js";
import { minimisePaymentPayload } from "../lib/webhookPayload.js";
import { processShiprocketStatusUpdate } from "./shiprocket.service.js";
import {
  notifyBookReady,
  notifyPaidAfterDeletion,
  notifyPaymentReceived,
} from "./notification.service.js";
import { notifyTeamNewOrder } from "./teamMail.service.js";
import { assignBillNumber } from "./billOfSupply.service.js";
import { issueBillOfSupplyInTx } from "./billing/billOfSupplyDocument.service.js";
import { finishBillingDocument } from "./billing/billingDocument.service.js";
import { isGstBillingEnabled } from "./billing/billingFlag.js";
import { runBillingStepInTx } from "./billing/billingSavepoint.js";
import { switchOffUsedUpCouponOfOrder } from "./coupon.service.js";
import {
  findOrderBySupersededRazorpayOrderId,
  redeemCouponInTx,
  releaseCouponInTx,
} from "./couponCheckout.service.js";
import { scrubIfOrderErased, scrubIfPreviewErased } from "./erasedMessage.service.js";
import { handleDisputeEvent, handleRefundEvent } from "./refundEvents.service.js";
import {
  cancelAndOpenRefundInTx,
  emailCancellationOnce,
  sendRefund,
} from "./refund.service.js";
import { refundReplacedPayment } from "./extraPayment.service.js";
import { handlePreviewPayment } from "./paidPreview.service.js";
import { returnUsedCreditInTx, useCreditInTx } from "./paidPreviewCredit.service.js";
import { refundPreviewFee } from "./paidPreviewRefund.service.js";
import { PREVIEW_CREDIT_CANCEL_REASON } from "../config/paidPreview.js";
import { toSmallestUnit } from "../lib/razorpay.js";
import { COUPON_TRANSACTION_OPTIONS } from "../config/coupon.js";
import { COUPON_LIMIT_CANCEL_REASON } from "../config/refunds.js";
import { isCancelLocked } from "../utils/refundState.js";

/**
 * Handle an incoming Razorpay webhook.
 *
 * Flow:
 *  1. Verify signature (400 on mismatch → Razorpay stops retrying).
 *  2. Parse payload.
 *  3. Insert WebhookEvent row (unique on eventId - dedupes retries).
 *  4. On `payment.captured`: flip Order + Session to PAID, enqueue paid pages.
 *  5. On `payment.failed`: log for support, no state change.
 *  6. On `refund.*` and `payment.dispute.*`: record them (refundEvents.service.ts).
 *  7. Everything else: log and ignore.
 *
 * Returns nothing meaningful; controller returns 200 as long as no throw.
 */

export async function handleRazorpayWebhook(
  rawBody: Buffer,
  signature: string | undefined,
  deliveryEventId: string | undefined
): Promise<void> {
  // 1. Signature check
  if (!signature) {
    throw new WebhookVerificationError("Missing x-razorpay-signature header");
  }

  const rawBodyStr = rawBody.toString("utf8");
  if (!verifyWebhookSignature(rawBodyStr, signature)) {
    throw new WebhookVerificationError("Invalid webhook signature");
  }

  // 2. Parse
  let payload: any;
  try {
    payload = JSON.parse(rawBodyStr);
  } catch {
    throw new WebhookVerificationError("Malformed webhook payload");
  }

  const eventType: string = payload.event;
  const paymentEntity = payload.payload?.payment?.entity;
  const refundEntity = payload.payload?.refund?.entity;
  const disputeEntity = payload.payload?.dispute?.entity;
  // A payment can have several refunds, so their own id comes first.
  const entityId: string | undefined =
    refundEntity?.id ??
    disputeEntity?.id ??
    paymentEntity?.id ??
    payload.payload?.order?.entity?.id;

  // Idempotency key.
  //
  // `x-razorpay-event-id` is unique per EVENT and stable across Razorpay's
  // retries of that event - exactly what this needs.
  //
  // It must NOT be the payment id. A single payment emits payment.authorized,
  // order.paid AND payment.captured, all carrying the same payment id. Keying on
  // it meant whichever event landed first claimed the unique constraint, and
  // every later one - including the only event that mutates state,
  // payment.captured - was discarded as a duplicate and the order was stranded
  // at CREATED forever.
  //
  // The fallback keeps eventType in the key so that collision cannot return if
  // the header is ever absent.
  const eventId: string | undefined =
    deliveryEventId ?? (entityId ? `${eventType}:${entityId}` : undefined);

  if (!eventId) {
    logger.warn(
      { eventType },
      "Razorpay webhook missing eventId, cannot dedupe, ignoring"
    );
    return;
  }

  const razorpayOrderId: string | undefined = paymentEntity?.order_id;

  // 3. Idempotency - insert WebhookEvent; P2002 = duplicate = already processed
  try {
    await prisma.webhookEvent.create({
      data: {
        source: "razorpay",
        eventId,
        eventType,
        // Stored without the payer's personal details; the code below still reads the full message.
        payloadJson: minimisePaymentPayload(payload),
        orderId: null, // filled in below if we can resolve it
      },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      logger.info(
        { eventId, eventType },
        "Duplicate Razorpay webhook, already processed, skipping"
      );
      return;
    }
    throw error;
  }

  // 4. Dispatch by event type
  switch (eventType) {
    case "payment.captured":
      await handlePaymentCaptured(razorpayOrderId, paymentEntity?.id, eventId, paymentEntity);
      break;

    case "payment.failed":
      logger.warn(
        {
          razorpayOrderId,
          razorpayPaymentId: paymentEntity?.id,
          errorCode: paymentEntity?.error_code,
          errorDescription: paymentEntity?.error_description,
        },
        "Razorpay payment failed, no state change, user can retry"
      );
      break;

    case "refund.created":
    case "refund.processed":
    case "refund.failed":
      await orDropEventRow(
        eventId,
        handleRefundEvent(eventType, eventId, refundEntity, paymentEntity)
      );
      break;

    case "payment.dispute.created":
    case "payment.dispute.under_review":
    case "payment.dispute.action_required":
    case "payment.dispute.won":
    case "payment.dispute.lost":
    case "payment.dispute.closed":
      await orDropEventRow(
        eventId,
        handleDisputeEvent(eventType, eventId, disputeEntity, paymentEntity)
      );
      break;

    default:
      logger.info({ eventType, eventId }, "Razorpay webhook event ignored");
  }

  const paidOrderId = razorpayOrderId ?? payload.payload?.order?.entity?.id;
  if (paidOrderId) {
    await scrubIfOrderErased(eventId, payload, {
      OR: [
        { razorpayOrderId: paidOrderId },
        { supersededRazorpayOrderIds: { has: paidOrderId } },
      ],
    });
    await scrubIfPreviewErased(eventId, payload, paidOrderId);
  }
}

/** A failed handling removes the dedupe row, so Razorpay's retry is processed. */
async function orDropEventRow(eventId: string, handling: Promise<void>): Promise<void> {
  try {
    await handling;
  } catch (error) {
    await prisma.webhookEvent.delete({ where: { eventId } }).catch((err) => {
      logger.error({ err, eventId }, "Failed to clean up WebhookEvent row after a refund event failed");
    });
    throw error;
  }
}

async function handlePaymentCaptured(
  razorpayOrderId: string | undefined,
  razorpayPaymentId: string | undefined,
  eventId: string,
  payment?: PaymentFields
): Promise<void> {
  if (!razorpayOrderId || !razorpayPaymentId) {
    logger.error(
      { eventId, razorpayOrderId, razorpayPaymentId },
      "payment.captured missing order_id or payment id, cannot process"
    );
    return;
  }

  // Look up our Order by the Razorpay order id
  const order = await prisma.order.findUnique({
    where: { razorpayOrderId },
    include: { orderSession: true },
  });

  if (!order) {
    // The fee of a paid preview, on time or late: never a book payment and never an orphan.
    // A failure removes the event row, so Razorpay's retry is processed.
    let isPreviewFee = false;
    await orDropEventRow(
      eventId,
      (async () => {
        isPreviewFee = await handlePreviewPayment(razorpayOrderId, razorpayPaymentId, payment ?? {});
      })()
    );
    if (isPreviewFee) return;

    // A customer who changed or removed a coupon after starting checkout got a
    // new Razorpay order; a payment on the replaced one is not an unknown order.
    const superseded = await findOrderBySupersededRazorpayOrderId(razorpayOrderId);
    if (superseded) {
      logger.warn(
        {
          razorpayOrderId,
          razorpayPaymentId,
          orderId: superseded.id,
          currentRazorpayOrderId: superseded.razorpayOrderId,
        },
        "payment.captured on a SUPERSEDED Razorpay order, the customer paid an earlier amount"
      );
      // Attach the event to the order so the admin sees the payment on the order page.
      await prisma.webhookEvent
        .update({ where: { eventId }, data: { orderId: superseded.id } })
        .catch((err) => {
          logger.error({ err, eventId }, "Could not link the superseded payment event to its order");
        });
      // It can never be applied to the order, so it is sent back. A failure to record it removes
      // the event row, so Razorpay's retry is processed.
      await orDropEventRow(
        eventId,
        refundReplacedPayment({
          orderId: superseded.id,
          razorpayOrderId,
          razorpayPaymentId,
          amount: payment?.amount,
          currency: payment?.currency,
        })
      );
      return;
    }

    logger.error(
      { razorpayOrderId, razorpayPaymentId },
      "payment.captured: no local Order found for Razorpay order, orphan payment, admin follow-up needed"
    );
    return;
  }

  // Idempotency at the state level - if Order is already past CREATED,
  // this webhook is a redelivery we've already handled at business level.
  const enqueueAlreadySucceeded =
    order.orderSession.status !== "PAID" &&
    order.orderSession.status !== "AWAITING_PAYMENT";

  if (order.status !== "CREATED" && (enqueueAlreadySucceeded || isCancelLocked(order))) {
    logger.info(
      { orderId: order.id, currentStatus: order.status, sessionStatus: order.orderSession.status },
      "payment.captured on already-processed order, skipping"
    );
    return;
  }

  // The payment must be the order's full amount in the order's currency, with nothing refunded
  // (the customer-page confirmation applies the same rule). Otherwise leave the order unpaid for an admin.
  if (!paymentMatchesOrder(payment ?? {}, order)) {
    logger.error(
      {
        eventId,
        orderId: order.id,
        razorpayPaymentId,
        paidAmount: payment?.amount,
        paidCurrency: payment?.currency,
        refunded: payment?.amount_refunded,
        orderAmount: order.amount.toString(),
        expectedCurrency: order.currency,
      },
      "payment.captured does not match the Order's amount, currency or refund state, not applied, admin follow-up needed"
    );
    // Attach the event to the order so the admin sees the payment on the order page.
    await prisma.webhookEvent
      .update({ where: { eventId }, data: { orderId: order.id } })
      .catch((err) => {
        logger.error({ err, eventId }, "Could not link the mismatched payment event to its order");
      });
    return;
  }

  // Backfill the WebhookEvent.orderId now that we resolved the order
  await prisma.webhookEvent
    .update({
      where: { eventId },
      data: { orderId: order.id },
    })
    .catch(() => {
      // Non-fatal - the event row exists, just missing the FK backfill
    });

  await applyCapturedPayment(
    order,
    razorpayOrderId,
    razorpayPaymentId,
    eventId,
    paymentMadeAt(payment ?? {})
  );
}

/**
 * Everything that happens once a captured payment has been matched to its Order:
 * flip Order and session to PAID, then enqueue the paid pages, then the email.
 *
 * Called by the Razorpay webhook (with its event id) and by the customer's own
 * payment confirmation (paymentConfirmation.service.ts, no event id: there is
 * no webhook row to remove if a step fails). Every step is guarded, so a repeat
 * call, or the webhook and the confirmation racing, ends with exactly one flip,
 * one bill number, one set of jobs and one email.
 */
export async function applyCapturedPayment(
  order: Order & { orderSession: OrderSession },
  razorpayOrderId: string,
  razorpayPaymentId: string,
  eventId: string | null,
  /** Razorpay's time of the payment, never the browser's. */
  paidAt?: Date
): Promise<void> {
  // The idempotency row exists only for a webhook delivery.
  const dropWebhookRow = async () => {
    if (eventId) await prisma.webhookEvent.delete({ where: { eventId } });
  };

  // Flip Order + Session in a transaction. Enqueue OUTSIDE.
  let repricedMeanwhile = false;
  // Automatic data deletion (feature 6): set when this session's files were already deleted.
  let paidAfterDeletion = false;
  let paidAfterDeletionFirst = false;
  // Set only by the call that flips the order, so the team is told about a new order once.
  let flippedHere = false;
  // Paid too late for its coupon: cancelled in this transaction, refunded after it.
  let couponRefused = false;
  // Paid with a preview credit that was no longer there: the same treatment.
  let creditRefused = false;
  let couponRefundId: string | undefined;
  // Another caller cancelled the order since it was looked up.
  let cancelledMeanwhile = false;
  // The Bill of Supply made in the transaction when the new billing is on, drawn and sent after the commit.
  let billDocumentId: string | undefined;
  // Read before the transaction opens: with the new billing on the numbered bill adds queries and a counter lock,
  // so the transaction gets the longer limits, and the bill is made in a savepoint (see below).
  // If the read fails the payment must still be recorded: the answer then is "on", which only means the longer
  // limits and a savepoint, and the read inside the transaction decides what is made.
  const gstBilling = await isGstBillingEnabled().catch((err) => {
    logger.warn({ err, orderId: order.id }, "Could not read the billing switch, taking it as on for the limits");
    return true;
  });
  await prisma.$transaction(async (tx) => {
    const { count: orderFlipped } = await tx.order.updateMany({
      where: { id: order.id, status: "CREATED", razorpayOrderId },
      data: {
        status: "PAID",
        razorpayPaymentId,
      },
    });

    // The customer changed the coupon after we looked the order up, so this
    // payment is now for a superseded Razorpay order. Nothing was flipped;
    // leave the order for the admin notice (as for any superseded payment).
    if (orderFlipped === 0) {
      const current = await tx.order.findUnique({
        where: { id: order.id },
        select: { status: true, cancelRequestedAt: true, razorpayOrderId: true },
      });
      // Still unpaid, or since paid or cancelled on a newer Razorpay order: either way this
      // payment's window was replaced.
      const replaced = !!current?.razorpayOrderId && current.razorpayOrderId !== razorpayOrderId;
      if (current?.status === "CREATED" || replaced) {
        repricedMeanwhile = true;
        return;
      }
      if (isCancelLocked(current)) {
        cancelledMeanwhile = true;
        return;
      }
    }

    flippedHere = orderFlipped === 1;

    // A coupon reserved for this order becomes redeemed with the payment, in the
    // same transaction. Orders without a coupon do nothing here.
    if (orderFlipped === 1 && order.paidPreviewId) {
      creditRefused = !(await useCreditInTx(tx, order.paidPreviewId, order.id, paidAt));
    }
    if (orderFlipped === 1) {
      if (creditRefused) await releaseCouponInTx(tx, order.id, "paid with a preview credit that had gone");
      else couponRefused = (await redeemCouponInTx(tx, order.id, paidAt)) === "over_limit";
    }
    const refused = couponRefused || creditRefused;
    if (refused) {
      // The order gets no sale, so a credit it just used goes back.
      if (couponRefused && order.paidPreviewId) await returnUsedCreditInTx(tx, order.id);
      const refund = await cancelAndOpenRefundInTx(
        tx,
        order.id,
        creditRefused ? PREVIEW_CREDIT_CANCEL_REASON : COUPON_LIMIT_CANCEL_REASON
      );
      couponRefundId = refund?.id;
    }

    // Bill of Supply number - INR orders only, and only by the call that
    // actually flipped the order, so a redelivered webhook never takes a
    // second number. In this transaction so a rollback takes none. A refused
    // payment is no sale and gets none.
    // With the new billing switched on the bill is a numbered document of its own, and the old number is not taken.
    // A failure of the new document never stops the payment being recorded: it is undone alone, logged, and the
    // order takes the old bill number.
    if (orderFlipped === 1 && order.currency === "INR" && !refused) {
      const billDocument = gstBilling || order.paidPreviewId
        ? await runBillingStepInTx(tx, { orderId: order.id, razorpayPaymentId }, () =>
            issueBillOfSupplyInTx(tx, order.id, paidAt ?? new Date(), order.paidPreviewId)
          )
        : await issueBillOfSupplyInTx(tx, order.id, paidAt ?? new Date(), order.paidPreviewId);
      if (billDocument) billDocumentId = billDocument.id;
      else await assignBillNumber(tx, order.id, new Date());
    }

    await tx.orderSession.updateMany({
      where: { id: order.orderSessionId, status: "AWAITING_PAYMENT" },
      data: { status: "PAID" },
    });

    // The marker is read here, after the guarded flip, so a deletion claim that committed while this webhook waited
    // for the order lock is seen (the order lock orders the two). A marked session means its files are gone: the
    // payment stays recorded but no book can be made. The flag is written in this transaction and only once.
    const marker = await tx.orderSession.findUnique({
      where: { id: order.orderSessionId },
      select: { photoDeletedAt: true, filesDeletedAt: true },
    });
    if (marker && (marker.photoDeletedAt || marker.filesDeletedAt)) {
      paidAfterDeletion = true;
      // Flag and mail only for the delivery that actually flipped the order: a redelivery only skips the book.
      if (orderFlipped === 1 && !refused) {
        const flagged = await tx.$executeRaw`UPDATE "orders" SET "paidAfterDeletionAt" = ${new Date()} WHERE "id" = ${order.id} AND "paidAfterDeletionAt" IS NULL`;
        paidAfterDeletionFirst = flagged === 1;
      }
    }
  }, order.couponCode || order.paidPreviewId || gstBilling ? COUPON_TRANSACTION_OPTIONS : undefined).catch(async (error) => {
    // The idempotency row was stored before processing. If the status change
    // failed, remove it so Razorpay's retry is processed instead of skipped as a
    // duplicate (the order would otherwise stay unpaid after the customer paid).
    await dropWebhookRow()
      .catch(() => {
        logger.error(
          { eventId, orderId: order.id },
          "Failed to clean up WebhookEvent row after the payment transaction failed"
        );
      });
    throw error;
  });

  // The payment is safe from here: draw, store and email the new Bill of Supply. Never throws, and the sweep
  // finishes it if this is lost.
  if (billDocumentId) void finishBillingDocument(billDocumentId);

  if (repricedMeanwhile) {
    logger.warn(
      { orderId: order.id, razorpayOrderId, razorpayPaymentId, eventId },
      "Payment captured on a Razorpay order that was superseded a moment ago, order left unpaid"
    );
    // The payment matched the order as it was read, so that amount is what was paid.
    await refundReplacedPayment({
      orderId: order.id,
      razorpayOrderId,
      razorpayPaymentId,
      amount: toSmallestUnit(order.amount.toNumber(), order.currency),
      currency: order.currency,
    }).catch(async (error) => {
      await dropWebhookRow().catch(() => undefined);
      throw error;
    });
    return;
  }

  if (cancelledMeanwhile) return;

  logger.info(
    {
      orderId: order.id,
      sessionId: order.orderSessionId,
      razorpayPaymentId,
    },
    "Payment captured, Order + Session flipped to PAID"
  );

  if (couponRefused || creditRefused) {
    logger.warn(
      { orderId: order.id, razorpayPaymentId },
      creditRefused
        ? "The preview credit of this order was gone before it was paid, order cancelled and refunded in full"
        : "Coupon limit was reached before this late payment, order cancelled and refunded in full"
    );
    // The refund is stored with the cancellation: whatever fails here, the sweep sends it and
    // tells the customer, so the payment is never answered with an error for it.
    if (couponRefundId) {
      await sendRefund(couponRefundId).catch((err) => {
        logger.error(
          { err, orderId: order.id, refundId: couponRefundId },
          "Sending the refund of a late coupon payment failed"
        );
      });
    }
    await emailCancellationOnce(order.id).catch((err) => {
      logger.error(
        { err, orderId: order.id },
        "Could not announce the cancellation of a late coupon payment"
      );
    });
    return;
  }

  // A book paid without any credit while this session's preview fee is unused: the fee bought
  // nothing, so it goes back. The sweep repeats this if it fails here.
  if (flippedHere && !order.paidPreviewId) {
    await refundUnusedFeeOfSession(order.orderSessionId).catch((err) => {
      logger.error({ orderId: order.id, err }, "Could not refund an unused preview fee");
    });
  }

  // The team is told after the customer's own mail, so the two do not compete for the mail provider's rate
  // limit. Called on every way out below: a retry after a failed enqueue no longer flips the order.
  const tellTeam = (customerMail?: Promise<unknown>) => {
    if (!flippedHere) return;
    Promise.resolve(customerMail)
      .then(() => notifyTeamNewOrder(order.id))
      .catch((err) => {
        logger.error({ orderId: order.id, err }, "notifyTeamNewOrder failed (swallowed)");
      });
  };

  if (paidAfterDeletion) {
    // No generation, no "creating your book" email: the photo is gone. An admin follows up (refund or a new photo).
    logger.error(
      { orderId: order.id, sessionId: order.orderSessionId, razorpayPaymentId },
      "Payment captured after the files of this preview were deleted, no book can be made, admin follow-up needed"
    );
    let deletionMail: Promise<unknown> | undefined;
    if (paidAfterDeletionFirst) {
      deletionMail = notifyPaidAfterDeletion(order.orderSessionId).catch((err) => {
        logger.error(
          { orderId: order.id, err },
          "notifyPaidAfterDeletion failed (swallowed)"
        );
      });
    }
    tellTeam(deletionMail);
    await switchOffUsedUpCouponOfOrder(order.id).catch((err) => {
      logger.warn(
        { orderId: order.id, err },
        "Could not switch off a used-up coupon after payment"
      );
    });
    return;
  }

  // Run again for an order that was cancelled: nothing is made for it.
  if (isCancelLocked(order)) return;

  // Enqueue paid-page generation OUTSIDE the transaction.
  // Never enqueue inside $transaction (Redis doesn't roll back with Prisma).
  const jobsEnqueued = await enqueuePaidGenerationJobs(
    order.orderSessionId
  ).catch(async (error) => {
    // No customer mail goes out from this call now.
    tellTeam();
    // The webhook and the customer's own confirmation can reach this point for the same payment at
    // once: the other caller is creating the same page rows (unique constraint) and queueing them.
    // This one stops here; the other one flips the session and sends the email.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      logger.warn(
        { orderId: order.id },
        "Paid-page enqueue collided with another caller for the same payment, leaving it to that caller"
      );
      // The webhook must not answer "done" for work the other caller may still fail at: it drops its row
      // and reports an error, so Razorpay re-sends it later (skipped as already processed if the other
      // caller finished, run again if that caller failed). The customer's own confirmation has no row
      // and no retry to ask for, so it just steps aside.
      if (eventId) {
        await dropWebhookRow().catch(() => undefined);
        throw error;
      }
      return null;
    }

    await dropWebhookRow()
      .catch(() => {
        // If cleanup itself fails, log and press on with the re-throw.
        // Ops will see the stuck row and can clear it manually.
        logger.error(
          { eventId, orderId: order.id },
          "Failed to clean up WebhookEvent row after enqueue failure"
        );
      });

    // `err`, not `error`: pino only runs its Error serializer on the `err` key.
    // Under any other key an Error has no enumerable fields and logs as `{}` -
    // which is how a BullMQ priority overflow passed for a vague Redis problem.
    logger.error(
      { orderId: order.id, err: error },
      "Paid-page enqueue failed, re-throwing so the caller retries (Razorpay re-sends the webhook; the customer's page asks again)"
    );
    throw error;
  });

  if (jobsEnqueued === null) return;

  // Flip session to GENERATING_PAID once jobs are in Redis
  const { count: generationStarted } = await prisma.orderSession.updateMany({
    where: { id: order.orderSessionId, status: "PAID" },
    data: { status: "GENERATING_PAID" },
  });

  logger.info(
    { orderId: order.id, jobsEnqueued },
    "Paid-page generation enqueued after payment"
  );

  // Payment-received email - exactly once. Only the delivery whose guarded
  // PAID → GENERATING_PAID flip actually matched sends it: a retry after a
  // failed enqueue never reached this line the first time, and any later
  // duplicate finds the session already past PAID (count 0). Fire-and-forget,
  // so a Resend outage can never make Razorpay retry the webhook.
  let paymentMail: Promise<unknown> | undefined;
  if (generationStarted > 0) {
    paymentMail = notifyPaymentReceived(order.orderSessionId).catch((err) => {
      logger.error(
        { orderId: order.id, err },
        "notifyPaymentReceived failed (swallowed)"
      );
    });

    // Pages that were all made before queue nothing, so no worker would finish
    // the book. A no-op while anything is still being made. Never fails a payment.
    try {
      if ((await maybeMarkPaidReady(order.orderSessionId)) === "ready") {
        emitSessionPaidReady(order.orderSessionId);
        notifyBookReady(order.orderSessionId).catch((err) => {
          logger.error(
            { orderId: order.id, err },
            "notifyBookReady failed (swallowed)"
          );
        });
      }
    } catch (err) {
      logger.error(
        { orderId: order.id, err },
        "Could not check whether the paid book is ready after payment"
      );
    }
  }

  tellTeam(paymentMail);

  // The paid use may have been the coupon's last: switch it off. One statement,
  // last and best effort, so it never delays the paid-page jobs or the reply and
  // can never fail a payment; the coupon sweep catches a miss.
  await switchOffUsedUpCouponOfOrder(order.id).catch((err) => {
    logger.warn(
      { orderId: order.id, err },
      "Could not switch off a used-up coupon after payment"
    );
  });
}

async function refundUnusedFeeOfSession(orderSessionId: string): Promise<void> {
  const preview = await prisma.paidPreview.findUnique({
    where: { orderSessionId },
    select: { id: true, status: true },
  });
  if (preview?.status === "PAID") await refundPreviewFee(preview.id);
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

// ============================================================
// SHIPROCKET WEBHOOK
// ============================================================

/**
 * Handle an incoming Shiprocket tracking webhook.
 *
 * Differences from the Razorpay handler:
 *   - Auth: plain token comparison against x-api-key header (no HMAC)
 *   - No provider-supplied event id - we synthesise one from
 *     awb + current_status_id + current_timestamp so retries of the SAME
 *     event dedupe correctly but genuinely new events (later scan, new
 *     status) process normally.
 *   - Business logic delegated to processShiprocketStatusUpdate() in
 *     shiprocket.service.ts, same pattern as razorpay -> session.service.ts.
 */
export async function handleShiprocketWebhook(
  rawBody: Buffer,
  providedToken: string | undefined
): Promise<void> {
  // 1. Token verify
  if (!providedToken) {
    throw new WebhookVerificationError("Missing x-api-key header");
  }
  // Hashed and compared in constant time, so a wrong token reveals nothing about the right one.
  if (!isValidSweepSecret(providedToken, config.shiprocket.webhookToken)) {
    throw new WebhookVerificationError("Invalid webhook token");
  }

  // 2. Parse
  const rawBodyStr = rawBody.toString("utf8");
  let payload: any;
  try {
    payload = JSON.parse(rawBodyStr);
  } catch {
    throw new WebhookVerificationError("Malformed webhook payload");
  }

  const awb: string | number | undefined = payload?.awb;
  const currentStatus: string | undefined = payload?.current_status;
  const currentStatusId: number | undefined = payload?.current_status_id;
  const currentTimestamp: string | undefined = payload?.current_timestamp;
  const courierName: string | undefined = payload?.courier_name;

  // 3. Idempotency key.
  //
  // Shiprocket does not send an event id header. Same event redelivered by
  // Shiprocket carries identical awb + status_id + timestamp, so the tuple
  // is a stable dedup key. If any of those three is missing we cannot
  // dedupe safely - log and drop rather than double-process.
  if (
    awb === undefined ||
    currentStatusId === undefined ||
    !currentTimestamp
  ) {
    logger.warn(
      { awb, currentStatusId, currentTimestamp, currentStatus },
      "Shiprocket webhook missing dedup fields, cannot dedupe, ignoring"
    );
    return;
  }
  const eventId = `shiprocket:${awb}:${currentStatusId}:${currentTimestamp}`;
  const eventType = currentStatus ?? `status_${currentStatusId}`;

  // 4. Insert WebhookEvent - P2002 = duplicate = already processed.
  try {
    await prisma.webhookEvent.create({
      data: {
        source: "shiprocket",
        eventId,
        eventType,
        payloadJson: payload,
        orderId: null, // backfilled below once we resolve the order
      },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      logger.info(
        { eventId, eventType, awb },
        "Duplicate Shiprocket webhook, already processed, skipping"
      );
      return;
    }
    throw error;
  }

  // 5. Delegate to service for the actual state update.
  const result = await processShiprocketStatusUpdate(payload);

  // 6. Backfill orderId on the WebhookEvent row if we resolved one.
  if (result.orderId) {
    await prisma.webhookEvent
      .update({
        where: { eventId },
        data: { orderId: result.orderId },
      })
      .catch(() => {
        // Non-fatal - event row exists, just missing FK backfill.
      });
  }

  if (result.orderId) {
    await scrubIfOrderErased(eventId, payload, { id: result.orderId });
  }

  logger.info(
    {
      eventId,
      eventType,
      awb,
      courierName,
      orderId: result.orderId ?? null,
      statusFlipped: "statusFlipped" in result ? result.statusFlipped : false,
    },
    "Shiprocket webhook processed"
  );
}
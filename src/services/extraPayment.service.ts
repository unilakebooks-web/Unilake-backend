// Payments made on a Razorpay order that had been replaced (the customer changed the coupon after
// starting checkout, then paid in the old window). Such money is never part of the order's sale:
// it is sent back in full and the customer is told. It has its own table, so it never counts
// against what the order was paid or refunded.

import { Prisma } from "../generated/prisma/client.js";
import type {
  ExtraPaymentRefund,
  RefundStatus,
} from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import {
  createRazorpayRefund,
  listPaymentRefunds,
  type RazorpayRefund,
} from "../lib/razorpayRefunds.js";
import {
  REFUND_CHECK_AFTER_MS,
  REFUND_GIVE_UP_AFTER_MS,
  REFUND_RETRY_AFTER_MS,
  REFUND_SWEEP_BATCH,
  REFUND_SWEEP_BUDGET_MS,
} from "../config/refunds.js";
import { AppError } from "../utils/errors.js";
import {
  fromSmallestUnit,
  refundMove,
  refundStatusOf,
} from "./refund.service.js";
import {
  notifyExtraPaymentRefund,
  notifyTeamExtraPaymentStuck,
} from "./notification.service.js";

export type ReplacedPayment = {
  orderId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  /** The whole payment, in the currency's smallest unit. */
  amount: unknown;
  currency: unknown;
};

/**
 * Records a captured payment on a replaced Razorpay order and sends it back. Safe to run again and
 * from two places at once: only the call that records it sends it. Does nothing for a payment the order is using: the order is read again
 * here, and only a Razorpay order it has replaced, and a payment it does not hold, are accepted.
 * Throws only when the payment could not be recorded.
 */
export async function refundReplacedPayment(
  payment: ReplacedPayment
): Promise<void> {
  const { orderId, razorpayOrderId, razorpayPaymentId, currency } = payment;
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      razorpayOrderId: true,
      razorpayPaymentId: true,
      supersededRazorpayOrderIds: true,
    },
  });
  if (
    !order ||
    order.razorpayOrderId === razorpayOrderId ||
    order.razorpayPaymentId === razorpayPaymentId ||
    !order.supersededRazorpayOrderIds.includes(razorpayOrderId)
  ) {
    return;
  }
  const amount = Number(payment.amount);
  if (
    !Number.isInteger(amount) ||
    amount <= 0 ||
    typeof currency !== "string"
  ) {
    logger.error(
      { orderId, razorpayPaymentId, amount: payment.amount, currency },
      "A payment on a replaced Razorpay order has no readable amount, refund it in Razorpay"
    );
    return;
  }

  let row: ExtraPaymentRefund;
  try {
    row = await prisma.extraPaymentRefund.create({
      data: { orderId, razorpayOrderId, razorpayPaymentId, amount, currency },
    });
  } catch (error) {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== "P2002"
    ) {
      throw error;
    }
    // Already recorded: the caller that did is sending it, and the sweep finishes it otherwise.
    // Sending from here as well would only get "still processing" back and tell the customer wrongly.
    return;
  }
  logger.warn(
    { orderId, razorpayOrderId, razorpayPaymentId },
    "Payment on a replaced Razorpay order, refunding it in full"
  );
  // The row is stored: whatever fails from here on, the sweep finishes it.
  await sendExtraPaymentRefund(row).catch((err) => {
    logger.error(
      { err, orderId, razorpayPaymentId },
      "Sending the refund of a replaced payment failed"
    );
  });
}

/** Moves the row as Razorpay says (never backwards) and returns it as it is now. */
async function applyRazorpayRefund(
  row: ExtraPaymentRefund,
  refundId: string,
  status: RefundStatus
): Promise<ExtraPaymentRefund> {
  const data = refundMove(row, status, refundId);
  if (data) {
    await prisma.extraPaymentRefund.updateMany({
      where: { id: row.id, status: row.status },
      data: {
        status: data.status as RefundStatus | undefined,
        razorpayRefundId: refundId,
      },
    });
    // Accepted: what an earlier try recorded no longer applies. A closed one keeps its note.
    await prisma.extraPaymentRefund.updateMany({
      where: {
        id: row.id,
        closedById: null,
        status: { in: ["PENDING", "PROCESSED"] },
      },
      data: { failureReason: null },
    });
  }
  return prisma.extraPaymentRefund.findUniqueOrThrow({ where: { id: row.id } });
}

/**
 * Tells the customer once where the money stands: that it is on its way, or (also telling the team)
 * that it has not gone through yet.
 */
async function tellOnce(row: ExtraPaymentRefund): Promise<void> {
  const onItsWay = row.status === "PENDING" || row.status === "PROCESSED";
  const { count } = await prisma.extraPaymentRefund.updateMany({
    where: {
      id: row.id,
      ...(onItsWay ? { notifiedAt: null } : { delayedNotifiedAt: null }),
    },
    data: onItsWay
      ? { notifiedAt: new Date() }
      : { delayedNotifiedAt: new Date() },
  });
  if (count !== 1) return;
  const amount = `${row.currency} ${fromSmallestUnit(row.amount, row.currency).toFixed(2)}`;
  notifyExtraPaymentRefund(row.orderId, amount, onItsWay).catch((err) => {
    logger.error(
      { err, orderId: row.orderId },
      "notifyExtraPaymentRefund failed (swallowed)"
    );
  });
  if (!onItsWay) {
    notifyTeamExtraPaymentStuck(
      row.orderId,
      row.razorpayPaymentId,
      amount
    ).catch((err) => {
      logger.error(
        { err, orderId: row.orderId },
        "notifyTeamExtraPaymentStuck failed (swallowed)"
      );
    });
  }
}

/**
 * Keeps the request waiting with the last answer, for the sweep to try again. Given up after the
 * same time as an order's refund: it then counts as failed, and an admin can close it.
 */
async function keepWaiting(
  row: ExtraPaymentRefund,
  reason: string
): Promise<ExtraPaymentRefund> {
  logger.error(
    { orderId: row.orderId, razorpayPaymentId: row.razorpayPaymentId, reason },
    "The refund of a replaced payment has not gone through, it will be tried again"
  );
  const giveUp = Date.now() - row.createdAt.getTime() > REFUND_GIVE_UP_AFTER_MS;
  await prisma.extraPaymentRefund.updateMany({
    where: { id: row.id, status: "REQUESTED" },
    data: {
      failureReason: reason.slice(0, 500),
      ...(giveUp && { status: "FAILED" }),
    },
  });
  return prisma.extraPaymentRefund.findUniqueOrThrow({ where: { id: row.id } });
}

/**
 * What of the payment the counted refunds do not cover, and one of them: one still on its way when
 * there is one, so that it is the one watched. By default every refund that has not failed counts.
 */
function unrefunded(
  row: ExtraPaymentRefund,
  listed: RazorpayRefund[],
  counts: (refund: RazorpayRefund) => boolean = (r) => r.status !== "failed"
) {
  const counted = listed.filter(counts);
  const open = counted.find((r) => r.status !== "processed");
  return {
    left: row.amount - counted.reduce((sum, r) => sum + r.amount, 0),
    first: (open ?? counted[0])?.id,
    status: open ? ("PENDING" as const) : ("PROCESSED" as const),
  };
}

/** Sends the refund unless Razorpay already holds it, then tells the customer. */
async function sendExtraPaymentRefund(row: ExtraPaymentRefund): Promise<void> {
  if (row.status !== "REQUESTED") return tellOnce(row);

  let listed: RazorpayRefund[];
  try {
    listed = await listPaymentRefunds(row.razorpayPaymentId);
  } catch (err) {
    return tellOnce(
      await keepWaiting(row, err instanceof Error ? err.message : String(err))
    );
  }
  const own = listed.find((r) => r.receipt === row.id);
  if (own) {
    return tellOnce(
      await applyRazorpayRefund(row, own.id, refundStatusOf(own.status))
    );
  }
  // Part or all of it may have been refunded in the Razorpay dashboard: only the rest is sent.
  const { left, first, status } = unrefunded(row, listed);
  if (left <= 0) {
    return tellOnce(await applyRazorpayRefund(row, first!, status));
  }

  const result = await createRazorpayRefund(
    row.razorpayPaymentId,
    {
      amount: left,
      speed: "normal",
      receipt: row.id,
      notes: { orderId: row.orderId },
    },
    // Razorpay refuses a key seen before with another body, and the amount can change between
    // tries. The receipt stays the row id, so a second refund of it is still refused.
    `${row.id}-${left}`
  );
  if (result.kind === "accepted") {
    return tellOnce(
      await applyRazorpayRefund(
        row,
        result.refund.id,
        refundStatusOf(result.refund.status)
      )
    );
  }
  return tellOnce(await keepWaiting(row, result.reason));
}

/**
 * Razorpay's message about a refund of a replaced payment. False when the payment is not one of
 * ours, so the caller treats it as before.
 */
export async function recordExtraPaymentRefundEvent(
  paymentId: string,
  refund: RazorpayRefund,
  status: RefundStatus
): Promise<boolean> {
  const row = await prisma.extraPaymentRefund.findUnique({
    where: { razorpayPaymentId: paymentId },
  });
  if (!row) return false;
  // Another refund of the same payment (made in the dashboard) does not move our request.
  if (refund.receipt !== row.id && refund.id !== row.razorpayRefundId)
    return true;
  const updated = await applyRazorpayRefund(row, refund.id, status);
  if (updated.status === "FAILED") {
    logger.error(
      { orderId: row.orderId, razorpayPaymentId: paymentId },
      "The refund of a replaced payment failed at Razorpay, admin follow-up needed"
    );
  }
  await tellOnce(updated);
  return true;
}

/** The scheduled sweep: sends what got no clear answer, checks what is not paid out, and tells the untold. */
export async function sweepExtraPaymentRefunds(
  now: Date = new Date()
): Promise<number> {
  const rows = await prisma.extraPaymentRefund.findMany({
    where: {
      OR: [
        {
          status: "REQUESTED",
          updatedAt: { lt: new Date(now.getTime() - REFUND_RETRY_AFTER_MS) },
        },
        {
          status: "PENDING",
          updatedAt: { lt: new Date(now.getTime() - REFUND_CHECK_AFTER_MS) },
        },
        // A failed one stays on the attention list until the money is seen to be back, for
        // example refunded by hand in Razorpay.
        {
          status: "FAILED",
          closedById: null,
          updatedAt: { lt: new Date(now.getTime() - REFUND_CHECK_AFTER_MS) },
        },
        {
          status: "PROCESSED",
          notifiedAt: null,
          updatedAt: { lt: new Date(now.getTime() - REFUND_RETRY_AFTER_MS) },
        },
      ],
    },
    orderBy: { updatedAt: "asc" },
    take: REFUND_SWEEP_BATCH,
  });

  const startedAt = Date.now();
  let count = 0;
  let failed = 0;
  for (const row of rows) {
    if (Date.now() - startedAt >= REFUND_SWEEP_BUDGET_MS) break;
    try {
      if (row.status === "FAILED") {
        // Only money paid out clears a failure: a pending refund can still fail.
        const { left, first } = unrefunded(
          row,
          await listPaymentRefunds(row.razorpayPaymentId),
          (r) => r.status === "processed"
        );
        if (left <= 0) {
          await applyRazorpayRefund(row, first!, "PROCESSED");
          count += 1;
        } else {
          await tellOnce(row);
          // Moves updatedAt, so the next run takes others first.
          await prisma.extraPaymentRefund.updateMany({
            // Not over the note of an admin who closed it meanwhile.
            where: { id: row.id, status: "FAILED", closedById: null },
            // A reason already recorded says more, so it is kept.
            data: {
              failureReason:
                row.failureReason ?? "Razorpay reported that the refund failed",
            },
          });
        }
        continue;
      }
      if (row.status !== "PENDING") {
        await sendExtraPaymentRefund(row);
        count += 1;
        continue;
      }
      const found = (await listPaymentRefunds(row.razorpayPaymentId)).find(
        (r) => r.id === row.razorpayRefundId
      );
      if (found && refundStatusOf(found.status) !== "PENDING") {
        await tellOnce(
          await applyRazorpayRefund(row, found.id, refundStatusOf(found.status))
        );
        count += 1;
      } else {
        await tellOnce(row);
        // Moves updatedAt, so the next run takes others first.
        await prisma.extraPaymentRefund.updateMany({
          where: { id: row.id, status: "PENDING" },
          data: { failureReason: null },
        });
      }
    } catch (err) {
      failed += 1;
      logger.error(
        { err, orderId: row.orderId },
        "Sweep could not handle the refund of a replaced payment"
      );
    }
  }
  if (failed > 0)
    throw new AppError(
      `${failed} refunds of replaced payments could not be handled`,
      500,
      "REFUND_SWEEP_FAILED"
    );
  return count;
}

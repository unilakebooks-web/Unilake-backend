// The rules of who may be cancelled or refunded, with no database access.

import { Prisma } from "../generated/prisma/client.js";
import type { OrderRefund, OrderStatus } from "../generated/prisma/client.js";
import { courierOutcome, deliveredAfterFailure } from "./courierOutcome.js";
import { MIN_INR_REFUND } from "../config/refunds.js";

/** True once a cancellation has started: nothing may move this order on. */
export function isCancelLocked(
  order: { status?: string; cancelRequestedAt?: Date | null } | null | undefined
): boolean {
  return !!order && (order.status === "CANCELLED" || !!order.cancelRequestedAt);
}

export type RefundState = "NONE" | "PARTIAL" | "FULL";

// ⚠️ The frontend shows these as "Partly refunded" and "Refunded".
export function refundState(order: {
  amount: Prisma.Decimal;
  refundedAmount?: Prisma.Decimal | null;
}): RefundState {
  const refunded = order.refundedAmount;
  if (!refunded || refunded.lte(0)) return "NONE";
  return refunded.gte(order.amount) ? "FULL" : "PARTIAL";
}

/** What can still be refunded: every row that has not failed counts, including unconfirmed ones. */
export function unrefundedAmount(
  orderAmount: Prisma.Decimal,
  refunds: { amount: Prisma.Decimal; status: string }[]
): Prisma.Decimal {
  const taken = refunds
    .filter((r) => r.status !== "FAILED")
    .reduce((sum, r) => sum.plus(r.amount), new Prisma.Decimal(0));
  const left = orderAmount.minus(taken);
  return left.lt(0) ? new Prisma.Decimal(0) : left;
}

/** Too little for Razorpay to send back. */
export const belowMinimumRefund = (amount: Prisma.Decimal, currency: string) =>
  currency === "INR" && amount.lt(MIN_INR_REFUND);

/** A refund Razorpay has not finished with. Only one may exist per order. */
export const isOpenRefund = (refund: { status: string }) =>
  refund.status === "REQUESTED" || refund.status === "PENDING";

/** Where the money of a cancelled order stands, for the customer's screen. ⚠️ Shown by the frontend. */
export type CancellationRefund =
  /** All that can be sent back is on its way or paid. */
  | "sent"
  /** Recorded and being sent right now: the screen keeps looking. */
  | "sending"
  /** Tried without success, or waiting for the team. */
  | "delayed"
  /** A failed refund the team closed as settled another way. */
  | "settled";

export function cancellationRefund(order: {
  amount: Prisma.Decimal;
  refundedAmount: Prisma.Decimal;
  currency: string;
  refunds: {
    status: string;
    failureReason: string | null;
    closedAt: Date | null;
    closedById: string | null;
    source?: string;
  }[];
}): CancellationRefund {
  // "sent" tells the customer the money went back the way they paid, which a hand payment did not.
  const done = order.refunds.some((r) => r.source === "MANUAL") ? "settled" : "sent";
  if (order.refundedAmount.gte(order.amount)) return done;
  const waiting = order.refunds.filter((r) => r.status === "REQUESTED");
  // No answer of any kind is recorded yet, so nothing has gone wrong.
  if (waiting.some((r) => !r.failureReason)) return "sending";
  if (waiting.length || order.refunds.some((r) => r.status === "FAILED" && !r.closedAt))
    return "delayed";
  if (order.refunds.some((r) => r.closedById)) return "settled";
  return belowMinimumRefund(order.amount.minus(order.refundedAmount), order.currency)
    ? done
    : "delayed";
}

/** A refund row as the admin screens get it. */
export function refundView(row: OrderRefund) {
  return {
    id: row.id,
    amount: row.amount.toFixed(2),
    currency: row.currency,
    status: row.status,
    source: row.source,
    reason: row.reason,
    failureReason: row.failureReason,
    razorpayRefundId: row.razorpayRefundId,
    requestedById: row.requestedById,
    createdAt: row.createdAt,
    processedAt: row.processedAt,
    closedAt: row.closedAt,
  };
}

export type CancelPlan =
  | {
      action: "cancel";
      /** "api": we cancel the courier order. "panel": an admin must do it in the courier's panel. */
      courier: "none" | "api" | "panel";
      /** False when the courier already ended the shipment: the coupon use stays used. */
      releaseCoupon: boolean;
    }
  | { action: "refund"; reason: string }
  | { action: "none"; reason: string };

export function cancelPlan(order: {
  status: OrderStatus;
  trackingStatus?: string | null;
  awbNumber?: string | null;
  shiprocketOrderId?: string | null;
  shippedAt?: Date | null;
}): CancelPlan {
  const booked = (): CancelPlan => ({
    action: "cancel",
    courier: order.awbNumber
      ? "panel"
      : order.shiprocketOrderId
        ? "api"
        : "none",
    releaseCoupon: true,
  });
  const afterShipping: CancelPlan = {
    action: "refund",
    reason:
      "The parcel is with the courier or delivered, so the order cannot be cancelled. Use Refund instead.",
  };
  switch (order.status) {
    case "CREATED":
      return {
        action: "none",
        reason: "This order has not been paid, there is nothing to cancel.",
      };
    case "CANCELLED":
      return { action: "refund", reason: "This order is already cancelled." };
    case "PAID":
    case "GENERATED":
    case "CONFIRMED":
    case "READY_TO_SHIP":
      return booked();
    case "SHIPROCKET_FAILED": {
      const statusOfOrder = {
        status: order.status,
        trackingStatus: order.trackingStatus,
      };
      if (deliveredAfterFailure(statusOfOrder)) return afterShipping;
      const outcome = courierOutcome(order.trackingStatus);
      if (outcome) {
        // A booking cancelled before the courier took the parcel (usually by us, in the
        // courier's panel) gives the coupon back. A parcel returned or lost does not.
        const neverLeft = outcome === "CANCELLED" && !order.shippedAt;
        return { action: "cancel", courier: "none", releaseCoupon: neverLeft };
      }
      // An AWB with a scan we do not know: the courier has the parcel.
      return order.awbNumber ? afterShipping : booked();
    }
    case "SHIPPED":
    case "DELIVERED":
      return afterShipping;
  }
}

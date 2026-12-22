// The refund ledger: one order_refunds row per refund. Every write to it locks the order row
// first, so two requests, the sweep and a webhook can never count the same money twice, and
// orders.refundedAmount is always re-added from the rows.

import { Prisma } from "../generated/prisma/client.js";
import type { OrderRefund, RefundStatus } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { toSmallestUnit, currencyExponent } from "../lib/razorpay.js";
import {
  createRazorpayRefund,
  listPaymentRefunds,
  type RazorpayRefund,
} from "../lib/razorpayRefunds.js";
import {
  CANCEL_MAIL_RETRY_AFTER_MS,
  COUPON_LIMIT_CANCEL_REASON,
  MIN_INR_REFUND,
  OPEN_DISPUTE_STATUSES,
  REFUND_CHECK_AFTER_MS,
  REFUND_RETRY_AFTER_MS,
  REFUND_GIVE_UP_AFTER_MS,
  REFUND_SWEEP_BATCH,
  REFUND_SWEEP_BUDGET_MS,
  UNKNOWN_REFUND_REASON,
} from "../config/refunds.js";
import { PREVIEW_CREDIT_CANCEL_REASON } from "../config/paidPreview.js";
import {
  AppError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../utils/errors.js";
import {
  belowMinimumRefund,
  cancelPlan,
  isOpenRefund,
  refundView,
  unrefundedAmount,
} from "../utils/refundState.js";
import {
  notifyOrderCancelled,
  notifyRefundAccepted,
  type CancelledRefund,
} from "./notification.service.js";
import type { ManualRefundInput } from "../validators/order.schema.js";

type Tx = Prisma.TransactionClient;

/** Held until the transaction ends. Every ledger writer takes it first. */
export async function lockOrder(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`;
}

/** What Razorpay holds in its smallest unit, back in major units (the reverse of toSmallestUnit). */
export function fromSmallestUnit(
  amount: number,
  currency: string
): Prisma.Decimal {
  return new Prisma.Decimal(amount).div(10 ** currencyExponent(currency));
}

/**
 * A failed refund needs nothing more once money accepted after it covers its amount (each
 * accepted rupee covers only one failure, oldest first), or nothing is left to refund. A smaller
 * later refund leaves it open: the rest is still owed.
 */
async function closeSupersededFailures(tx: Tx, orderId: string): Promise<void> {
  const rows = await tx.orderRefund.findMany({ where: { orderId } });
  if (!rows.some((r) => r.status === "FAILED" && !r.closedAt)) return;
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });

  const sum = (of: { amount: Prisma.Decimal }[]) =>
    of.reduce((total, r) => total.plus(r.amount), new Prisma.Decimal(0));
  const accepted = rows.filter(
    (r) => r.status === "PENDING" || r.status === "PROCESSED"
  );
  const nothingLeft = sum(accepted).gte(order.amount);
  const failures = rows
    .filter((r) => r.status === "FAILED" && !r.closedById)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  // What each accepted refund has not yet been used for, oldest first.
  const unused = accepted
    .map((a) => ({ createdAt: a.createdAt, amount: a.amount }))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const ids: string[] = [];
  for (const failed of failures) {
    const later = unused.filter((a) => a.createdAt > failed.createdAt);
    const covered = sum(later).gte(failed.amount);
    if (covered) {
      // Drawn from the earliest first, which leaves the most for the failures that follow.
      let owed = failed.amount;
      for (const refund of later) {
        const take = Prisma.Decimal.min(refund.amount, owed);
        refund.amount = refund.amount.minus(take);
        owed = owed.minus(take);
      }
    }
    if ((covered || nothingLeft) && !failed.closedAt) ids.push(failed.id);
  }
  if (ids.length > 0) {
    await tx.orderRefund.updateMany({
      where: { id: { in: ids } },
      data: { closedAt: new Date() },
    });
  }
}

/**
 * Sets orders.refundedAmount from the rows: money Razorpay accepted or a lost dispute took.
 * A raw statement, so updatedAt (read as "last real change") does not move.
 */
export async function recomputeRefunded(
  tx: Tx,
  orderId: string
): Promise<void> {
  await tx.$executeRaw`
    UPDATE "orders" SET "refundedAmount" = LEAST("amount", COALESCE((
      SELECT SUM("amount") FROM "order_refunds"
      WHERE "orderId" = ${orderId} AND "status" IN ('PENDING', 'PROCESSED')
    ), 0))
    WHERE "id" = ${orderId}`;
  await closeSupersededFailures(tx, orderId);
}

/**
 * Brings the ledger up to date with the refunds Razorpay holds for the order's payment, for one
 * made in the Razorpay dashboard or whose message never arrived. Returns how many were new.
 * `sending` is the request about to be sent, which its caller handles itself.
 */
export async function recordRefundsFromRazorpay(
  order: { id: string; currency: string; paymentId: string },
  listed: RazorpayRefund[],
  sending?: string
): Promise<number> {
  const live = listed.filter((refund) => refund.status !== "failed");
  if (live.length === 0) return 0;
  return prisma.$transaction(async (tx) => {
    await lockOrder(tx, order.id);
    const rows = await tx.orderRefund.findMany({
      where: { orderId: order.id },
    });
    let added = 0;
    for (const refund of live) {
      if (rows.some((r) => r.razorpayRefundId === refund.id)) continue;
      // One of our own requests whose answer was lost.
      const own = rows.find(
        (r) => r.id === refund.receipt && !r.razorpayRefundId
      );
      if (own) {
        if (own.id === sending) continue;
        const data = refundMove(own, refundStatusOf(refund.status), refund.id);
        if (data) await tx.orderRefund.update({ where: { id: own.id }, data });
      } else {
        await tx.orderRefund.create({
          data: {
            orderId: order.id,
            razorpayPaymentId: order.paymentId,
            razorpayRefundId: refund.id,
            createdAt: new Date(),
            amount: fromSmallestUnit(refund.amount, order.currency),
            currency: order.currency,
            status: refundStatusOf(refund.status),
            source: "RAZORPAY",
          },
        });
        logger.error(
          { orderId: order.id, razorpayRefundId: refund.id },
          "[Refunds] Found a refund at Razorpay that was not recorded here"
        );
      }
      added += 1;
    }
    if (added > 0) await recomputeRefunded(tx, order.id);
    return added;
  });
}

/**
 * The same before an admin's action, so it starts from the true amounts. Returns how many were
 * new. When Razorpay cannot be asked, nothing is recorded; sending looks again and does not send
 * without that answer.
 */
export async function syncRefundsBeforeAction(
  order: {
    id: string;
    currency: string;
    razorpayPaymentId: string | null;
  },
  requireAnswer = false
): Promise<number> {
  const paymentId = order.razorpayPaymentId;
  if (!paymentId) return 0;
  let listed: RazorpayRefund[];
  try {
    listed = await listPaymentRefunds(paymentId);
  } catch (err) {
    logger.warn(
      { err, orderId: order.id },
      "[Refunds] Could not list the refunds at Razorpay"
    );
    if (requireAnswer) {
      throw new ConflictError(
        "Razorpay could not be reached to check its refunds. Try again in a few minutes."
      );
    }
    return 0;
  }
  return recordRefundsFromRazorpay({ ...order, paymentId }, listed);
}

export type RefundableOrder = {
  id: string;
  amount: Prisma.Decimal;
  currency: string;
  razorpayPaymentId: string | null;
  disputeStatus: string | null;
};

/**
 * Records a refund to be sent. Call with the order locked. Returns null when `amount` is
 * left out (refund everything) and nothing is left to give back, or, with `skipBelowMinimum`
 * (cancelling), when what is left is too little for Razorpay to refund.
 */
export async function openRefundInTx(
  tx: Tx,
  order: RefundableOrder,
  request: {
    amount?: Prisma.Decimal;
    reason: string;
    /** Left out for a refund the system opens by itself. */
    adminId?: string;
    skipBelowMinimum?: boolean;
  }
): Promise<OrderRefund | null> {
  const rows = await tx.orderRefund.findMany({
    where: { orderId: order.id },
    select: { amount: true, status: true, source: true },
  });
  // A refund made at Razorpay is already counted below, so it does not block the rest.
  if (rows.some((r) => isOpenRefund(r) && r.source !== "RAZORPAY")) {
    throw new ConflictError(
      "A refund of this order is still in progress. Wait for it to finish."
    );
  }
  const left = unrefundedAmount(order.amount, rows);
  if (!request.amount) {
    if (left.lte(0)) return null;
    if (request.skipBelowMinimum && belowMinimumRefund(left, order.currency)) {
      return null;
    }
  }
  if (
    order.disputeStatus &&
    OPEN_DISPUTE_STATUSES.includes(order.disputeStatus)
  ) {
    throw new ConflictError(
      "This payment is disputed at Razorpay, which does not allow a refund. Answer the dispute there."
    );
  }
  if (!order.razorpayPaymentId) {
    throw new ConflictError(
      "This order has no Razorpay payment recorded, check it in Razorpay."
    );
  }
  const amount = request.amount ?? left;
  // Only a typed amount: "everything" is what was paid, however the order's amount is written.
  if (request.amount && amount.decimalPlaces() > Math.min(2, currencyExponent(order.currency))) {
    throw new ValidationError(
      `The amount has too many decimal places for ${order.currency}`
    );
  }
  if (amount.lte(0) || amount.gt(left)) {
    throw new ValidationError(
      `The amount must be above zero and at most ${left.toFixed(2)} ${order.currency}`
    );
  }
  if (belowMinimumRefund(amount, order.currency)) {
    throw new ValidationError(
      `Razorpay refunds at least ${MIN_INR_REFUND}.00 INR`
    );
  }
  return tx.orderRefund.create({
    data: {
      orderId: order.id,
      razorpayPaymentId: order.razorpayPaymentId,
      createdAt: new Date(),
      amount,
      currency: order.currency,
      source: "ADMIN",
      reason: request.reason,
      requestedById: request.adminId,
    },
  });
}

/**
 * For a payment that must not be accepted: cancels the order just marked paid and records the
 * refund of all of it, in the payment's own transaction, so no book is ever made for it. The
 * caller holds the order's lock and sends the refund after the commit.
 */
export async function cancelAndOpenRefundInTx(
  tx: Tx,
  orderId: string,
  reason: string
): Promise<OrderRefund | null> {
  const cancelledAt = new Date();
  const order = await tx.order.update({
    where: { id: orderId },
    data: {
      status: "CANCELLED",
      cancelRequestedAt: cancelledAt,
      cancelledAt,
      cancelReason: reason,
    },
  });
  try {
    return await openRefundInTx(tx, order, { reason, skipBelowMinimum: true });
  } catch (err) {
    // A refund that may not be opened must not undo the record of the payment. The order stays
    // cancelled and unrefunded, which puts it on the attention list. Database errors still roll back.
    if (!(err instanceof AppError)) throw err;
    logger.error(
      { err, orderId },
      "[Refunds] No refund could be opened for this cancelled order, admin follow-up needed"
    );
    return null;
  }
}

/** The statuses a row may move to from each status: never backwards. */
const NEXT: Record<RefundStatus, RefundStatus[]> = {
  REQUESTED: ["PENDING", "PROCESSED", "FAILED"],
  PENDING: ["PROCESSED", "FAILED"],
  // Money that did move wins over an earlier "failed".
  FAILED: ["PROCESSED"],
  PROCESSED: [],
};

export function refundStatusOf(status: string | undefined): RefundStatus {
  if (status === "processed") return "PROCESSED";
  if (status === "failed") return "FAILED";
  return "PENDING";
}

/**
 * The data that moves a row to `status`, or null when it must not move. A row marked failed
 * without ever getting a Razorpay id was only our own reading, so any later word wins.
 */
export function refundMove(
  row: Pick<OrderRefund, "status" | "razorpayRefundId">,
  status: RefundStatus,
  razorpayRefundId: string
): Prisma.OrderRefundUpdateInput | null {
  const falseFailure =
    row.status === "FAILED" && !row.razorpayRefundId && status !== "FAILED";
  if (!NEXT[row.status].includes(status) && !falseFailure) {
    return row.razorpayRefundId ? null : { razorpayRefundId };
  }
  return {
    status,
    razorpayRefundId,
    // Money that appears after a failure is news: any request made meanwhile must not go out.
    ...(row.status === "FAILED" && { createdAt: new Date() }),
    failureReason:
      status === "FAILED" ? "Razorpay reported that the refund failed" : null,
    ...(status === "PROCESSED" && { processedAt: new Date() }),
  };
}

/** Records what Razorpay says about one of our rows, then tells the customer once. */
async function applyRefund(
  row: OrderRefund,
  refund: RazorpayRefund
): Promise<OrderRefund> {
  const updated = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, row.orderId);
    const current = await tx.orderRefund.findUniqueOrThrow({
      where: { id: row.id },
    });
    const data = refundMove(current, refundStatusOf(refund.status), refund.id);
    if (!data) return current;
    const next = await tx.orderRefund.update({ where: { id: row.id }, data });
    await recomputeRefunded(tx, row.orderId);
    return next;
  });
  if (updated.status === "FAILED") {
    logger.error(
      { orderId: row.orderId, refundId: row.id },
      "[Refunds] A refund failed at Razorpay, admin follow-up needed"
    );
  }
  await emailRefundOnce(updated);
  return updated;
}

/**
 * Tells the customer once that the order was cancelled, worded by where the refund stands.
 * Does nothing for an order that is not cancelled or was already told.
 */
export async function emailCancellationOnce(orderId: string): Promise<void> {
  const { count } = await prisma.order.updateMany({
    where: { id: orderId, status: "CANCELLED", cancelNotifiedAt: null },
    data: { cancelNotifiedAt: new Date() },
  });
  if (count !== 1) return;
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { refunds: { orderBy: { createdAt: "asc" } } },
  });
  const money = (amount: Prisma.Decimal) =>
    `${order.currency} ${amount.toFixed(2)}`;

  const accepted = order.refunds.find(
    (r) =>
      r.source === "ADMIN" &&
      !r.notifiedAt &&
      (r.status === "PENDING" || r.status === "PROCESSED")
  );
  let refund: CancelledRefund = { state: "none" };
  if (accepted) {
    // This mail carries the news, so the refund gets no mail of its own.
    await prisma.orderRefund.updateMany({
      where: { id: accepted.id, notifiedAt: null },
      data: { notifiedAt: new Date() },
    });
    refund = { state: "started", amount: money(accepted.amount) };
  } else if (
    order.refundedAmount.lt(order.amount) &&
    // A system cancellation always owes the money back, with or without a row for it yet.
    (order.refunds.length > 0 ||
      order.cancelReason === COUPON_LIMIT_CANCEL_REASON ||
      order.cancelReason === PREVIEW_CREDIT_CANCEL_REASON) &&
    // A rest too small to refund is not on its way, so none is announced.
    !belowMinimumRefund(
      order.amount.minus(order.refundedAmount),
      order.currency
    )
  ) {
    refund = { state: "waiting" };
  } else if (order.refundedAmount.gt(0)) {
    refund = { state: "refunded", amount: money(order.refundedAmount) };
  }
  if (order.cancelReason === COUPON_LIMIT_CANCEL_REASON) refund.couponLimit = true;
  if (order.cancelReason === PREVIEW_CREDIT_CANCEL_REASON) refund.previewCreditGone = true;
  if (order.refunds.some((r) => r.source === "MANUAL")) refund.paidOutside = true;
  notifyOrderCancelled(orderId, refund).catch((err) => {
    logger.error(
      { err, orderId },
      "[Refunds] notifyOrderCancelled failed (swallowed)"
    );
  });
}

/** The customer is told once, when Razorpay has accepted a refund we asked for. */
export async function emailRefundOnce(row: OrderRefund): Promise<void> {
  // A cancellation not yet announced is announced instead, with this refund in it.
  await emailCancellationOnce(row.orderId);
  if (row.source !== "ADMIN" || row.notifiedAt) return;
  if (row.status !== "PENDING" && row.status !== "PROCESSED") return;
  const { count } = await prisma.orderRefund.updateMany({
    where: { id: row.id, notifiedAt: null },
    data: { notifiedAt: new Date() },
  });
  if (count !== 1) return;
  notifyRefundAccepted(row.orderId, row.amount.toFixed(2), row.currency).catch(
    (err) => {
      logger.error(
        { err, orderId: row.orderId },
        "[Refunds] notifyRefundAccepted failed (swallowed)"
      );
    }
  );
}

/** Keeps the request waiting, with the last answer for the admin. The sweep tries again. */
async function keepRequested(
  row: OrderRefund,
  reason: string
): Promise<OrderRefund> {
  logger.error(
    { orderId: row.orderId, refundId: row.id, reason },
    "[Refunds] No clear answer from Razorpay, the refund stays requested"
  );
  const giveUp = Date.now() - row.createdAt.getTime() > REFUND_GIVE_UP_AFTER_MS;
  await prisma.orderRefund.updateMany({
    where: { id: row.id, status: "REQUESTED" },
    data: {
      failureReason: reason.slice(0, 500),
      ...(giveUp && { status: "FAILED" }),
    },
  });
  return prisma.orderRefund.findUniqueOrThrow({ where: { id: row.id } });
}

/** A cancelled order is owed everything left, so a new request replaces one made on old amounts. */
async function refundRestOfCancelled(
  row: OrderRefund
): Promise<OrderRefund | null> {
  return prisma.$transaction(async (tx) => {
    await lockOrder(tx, row.orderId);
    const order = await tx.order.findUnique({ where: { id: row.orderId } });
    if (order?.status !== "CANCELLED") return null;
    return openRefundInTx(tx, order, {
      reason: row.reason ?? "Order cancelled",
      adminId: row.requestedById ?? "",
    });
  });
}

/**
 * Fails a request that was never sent. A cancelled order gets a new one for what is left; the
 * old row is put away only then, or when other refunds cover it.
 */
async function dropOutdatedRequest(row: OrderRefund): Promise<OrderRefund> {
  await prisma.orderRefund.updateMany({
    where: { id: row.id, status: "REQUESTED", razorpayRefundId: null },
    data: { status: "FAILED", failureReason: UNKNOWN_REFUND_REASON },
  });
  const replacement = await refundRestOfCancelled(row).catch((err) => {
    logger.error(
      { err, orderId: row.orderId },
      "[Refunds] Could not refund what is left"
    );
    return null;
  });
  if (replacement) {
    await prisma.orderRefund.updateMany({
      where: { id: row.id, status: "FAILED" },
      data: { closedAt: new Date() },
    });
    return sendRefund(replacement.id);
  }
  await prisma.$transaction(async (tx) => {
    await lockOrder(tx, row.orderId);
    await recomputeRefunded(tx, row.orderId);
  });
  return prisma.orderRefund.findUniqueOrThrow({ where: { id: row.id } });
}

/**
 * Sends a requested refund to Razorpay. Safe to run again and from two places at once: it
 * first looks for the refund at Razorpay by its receipt, and the call itself carries the row
 * id as idempotency key with a body built only from the row.
 */
export async function sendRefund(refundId: string): Promise<OrderRefund> {
  const row = await prisma.orderRefund.findUniqueOrThrow({
    where: { id: refundId },
  });
  if (row.status !== "REQUESTED" || row.source !== "ADMIN") return row;

  const existing = async () =>
    (await listPaymentRefunds(row.razorpayPaymentId)).find(
      (r) => r.receipt === row.id
    );

  let listed: RazorpayRefund[];
  try {
    listed = await listPaymentRefunds(row.razorpayPaymentId);
  } catch (err) {
    return keepRequested(row, err instanceof Error ? err.message : String(err));
  }
  let found = listed.find((r) => r.receipt === row.id);
  if (found) return applyRefund(row, found);

  // A refund that appeared after this request was made, found just now or already recorded from
  // Razorpay's message, means it was made on amounts that were wrong: it is not sent. It never
  // reached Razorpay, so failing it is certain.
  await recordRefundsFromRazorpay(
    {
      id: row.orderId,
      currency: row.currency,
      paymentId: row.razorpayPaymentId,
    },
    listed,
    row.id
  );
  const others = await prisma.orderRefund.findMany({
    where: { orderId: row.orderId, status: { not: "FAILED" } },
  });
  if (
    others.some(
      (other) => other.id !== row.id && other.createdAt > row.createdAt
    )
  ) {
    return dropOutdatedRequest(row);
  }

  const result = await createRazorpayRefund(
    row.razorpayPaymentId,
    {
      amount: toSmallestUnit(row.amount.toNumber(), row.currency),
      speed: "normal",
      receipt: row.id,
      notes: { orderId: row.orderId },
    },
    row.id
  );
  if (result.kind === "accepted") return applyRefund(row, result.refund);
  if (result.kind === "unknown") return keepRequested(row, result.reason);

  // Refused. A repeat of a refund that did go through can be refused too, so look once more.
  try {
    found = await existing();
  } catch (err) {
    return keepRequested(row, err instanceof Error ? err.message : String(err));
  }
  if (found) return applyRefund(row, found);

  logger.error(
    { orderId: row.orderId, refundId: row.id, reason: result.reason },
    "[Refunds] Razorpay refused the refund, admin follow-up needed"
  );
  // Guarded: a webhook may have settled the row meanwhile.
  await prisma.orderRefund.updateMany({
    where: { id: row.id, status: "REQUESTED", razorpayRefundId: null },
    data: { status: "FAILED", failureReason: result.reason.slice(0, 500) },
  });
  return prisma.orderRefund.findUniqueOrThrow({ where: { id: row.id } });
}

/**
 * The admin's refund of an order that can no longer be cancelled (shipped or delivered), or of
 * what is left on a cancelled one. `alreadyRefunded` is the total the admin's screen showed: a
 * stale screen or a second click after the first refund went through is refused.
 */
export async function refundOrder(
  orderId: string,
  input: { amount?: string; alreadyRefunded: string; reason: string },
  adminId: string
) {
  const known = await prisma.order.findUnique({ where: { id: orderId } });
  if (!known) throw new NotFoundError("Order not found");
  if (
    cancelPlan(known).action === "refund" &&
    (await syncRefundsBeforeAction(known)) > 0
  ) {
    throw new ConflictError(
      "A refund made at Razorpay was found and recorded. Reload the page and check what is left."
    );
  }

  const row = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundError("Order not found");
    const plan = cancelPlan(order);
    if (plan.action === "cancel") {
      throw new ConflictError(
        "This order can still be cancelled. Use Cancel, which refunds it in full."
      );
    }
    if (plan.action === "none") throw new ConflictError(plan.reason);
    if (!order.refundedAmount.eq(input.alreadyRefunded)) {
      throw new ConflictError(
        "The refunds of this order changed, reload the page."
      );
    }
    const created = await openRefundInTx(tx, order, {
      amount:
        input.amount === undefined
          ? undefined
          : new Prisma.Decimal(input.amount),
      reason: input.reason,
      adminId,
    });
    if (!created)
      throw new ConflictError("This order is already refunded in full.");
    return created;
  });

  logger.info(
    {
      orderId,
      refundId: row.id,
      amount: row.amount.toFixed(2),
      currency: row.currency,
      adminId,
    },
    "[Refunds] Refund requested"
  );
  const sent = await sendRefund(row.id).catch((err) => {
    // The request is stored; the sweep sends it.
    logger.error(
      { err, orderId, refundId: row.id },
      "[Refunds] Sending the refund failed"
    );
    return row;
  });
  if (sent.failureReason === UNKNOWN_REFUND_REASON) {
    throw new ConflictError(
      "A refund made at Razorpay was found and recorded, so nothing was sent. Reload the page."
    );
  }
  return { orderId, refund: refundView(sent) };
}

const MANUAL_METHOD_LABEL = {
  BANK_TRANSFER: "Bank transfer",
  UPI: "UPI",
  CASH: "Cash",
};

/**
 * Notes money the admin already paid back outside Razorpay. Nothing is sent: the row is final at
 * once. It does not cancel the order. `alreadyRefunded` refuses a stale screen or a second click,
 * as in refundOrder.
 */
export async function recordManualRefund(
  orderId: string,
  input: ManualRefundInput,
  adminId: string
) {
  // A refund made in the Razorpay dashboard may not be known here yet, and recording it
  // again by hand would count the same money twice.
  const known = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, currency: true, razorpayPaymentId: true },
  });
  if (known && (await syncRefundsBeforeAction(known, true)) > 0) {
    throw new ConflictError(
      "A refund made at Razorpay was found and recorded. Reload the page and check what is left."
    );
  }

  const row = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundError("Order not found");
    if (order.status === "CREATED") {
      throw new ConflictError(
        "This order has not been paid, there is nothing to refund."
      );
    }
    if (!order.refundedAmount.eq(input.alreadyRefunded)) {
      throw new ConflictError(
        "The refunds of this order changed, reload the page."
      );
    }
    const rows = await tx.orderRefund.findMany({
      where: { orderId },
      select: { amount: true, status: true, source: true },
    });
    // A request still waiting would be paid on top of this one.
    if (rows.some((r) => isOpenRefund(r) && r.source !== "RAZORPAY")) {
      throw new ConflictError(
        "A refund of this order is still in progress. Wait for it to finish."
      );
    }
    // A lost dispute takes the money back too, so it must not also be paid by hand.
    if (
      order.disputeStatus &&
      OPEN_DISPUTE_STATUSES.includes(order.disputeStatus)
    ) {
      throw new ConflictError(
        "This payment is disputed at Razorpay. Answer the dispute there before paying anything back."
      );
    }
    const amount = new Prisma.Decimal(input.amount);
    if (amount.decimalPlaces() > currencyExponent(order.currency)) {
      throw new ValidationError(
        `The amount has too many decimal places for ${order.currency}`
      );
    }
    const left = unrefundedAmount(order.amount, rows);
    if (amount.lte(0) || amount.gt(left)) {
      throw new ValidationError(
        `The amount must be above zero and at most ${left.toFixed(2)} ${order.currency}`
      );
    }
    const paidBy = MANUAL_METHOD_LABEL[input.method];
    const reference = input.reference ? `, reference ${input.reference}` : "";
    const created = await tx.orderRefund.create({
      data: {
        orderId,
        razorpayPaymentId: order.razorpayPaymentId ?? "",
        createdAt: new Date(),
        amount,
        currency: order.currency,
        status: "PROCESSED",
        source: "MANUAL",
        reason: `${paidBy}${reference}: ${input.reason}`,
        requestedById: adminId,
        processedAt: new Date(),
      },
    });
    await recomputeRefunded(tx, orderId);
    return created;
  });

  logger.info(
    {
      orderId,
      refundId: row.id,
      amount: row.amount.toFixed(2),
      currency: row.currency,
      adminId,
    },
    "[Refunds] Refund paid outside Razorpay recorded"
  );
  return { orderId, refund: refundView(row) };
}

/**
 * An admin's note that a failed refund needs nothing more, for example because it was settled
 * another way. It then leaves the attention list and no longer holds up a data erasure.
 */
export async function closeFailedRefund(
  orderId: string,
  refundId: string,
  reason: string,
  adminId: string
) {
  const row = await prisma.orderRefund.findFirst({
    where: { id: refundId, orderId },
  });
  if (!row) return closeFailedReplacedRefund(orderId, refundId, reason, adminId);
  const { count } = await prisma.orderRefund.updateMany({
    where: { id: refundId, status: "FAILED", closedById: null },
    data: {
      closedAt: new Date(),
      closedById: adminId,
      failureReason: `${row.failureReason ?? "Failed"} | Closed: ${reason}`,
    },
  });
  if (count !== 1) {
    throw new ConflictError(
      "Only a failed refund that is still open can be closed."
    );
  }
  logger.info(
    { orderId, refundId, adminId },
    "[Refunds] Failed refund closed by an admin"
  );
  const closed = await prisma.orderRefund.findUniqueOrThrow({
    where: { id: refundId },
  });
  return { orderId, refund: refundView(closed) };
}

/** The same for the refund of a payment made in a replaced payment window (its own table). */
async function closeFailedReplacedRefund(
  orderId: string,
  refundId: string,
  reason: string,
  adminId: string
) {
  const row = await prisma.extraPaymentRefund.findFirst({
    where: { id: refundId, orderId },
  });
  if (!row) throw new NotFoundError("Refund not found");
  const { count } = await prisma.extraPaymentRefund.updateMany({
    where: { id: refundId, status: "FAILED", closedById: null },
    data: {
      closedAt: new Date(),
      closedById: adminId,
      failureReason: `${row.failureReason ?? "Failed"} | Closed: ${reason}`,
    },
  });
  if (count !== 1) {
    throw new ConflictError(
      "Only a failed refund that is still open can be closed."
    );
  }
  logger.info(
    { orderId, refundId, adminId },
    "[Refunds] Failed refund of a replaced payment closed by an admin"
  );
  const closed = await prisma.extraPaymentRefund.findUniqueOrThrow({
    where: { id: refundId },
  });
  return {
    orderId,
    refund: { id: closed.id, status: closed.status, closedAt: closed.closedAt },
  };
}

/**
 * The scheduled sweep: sends requests that got no clear answer, and asks about accepted
 * refunds that are not yet paid out, for a missed webhook.
 */
export async function sweepRefunds(now: Date = new Date()): Promise<number> {
  const requested = await prisma.orderRefund.findMany({
    where: {
      status: "REQUESTED",
      source: "ADMIN",
      updatedAt: { lt: new Date(now.getTime() - REFUND_RETRY_AFTER_MS) },
    },
    orderBy: { updatedAt: "asc" },
    take: REFUND_SWEEP_BATCH,
    select: { id: true },
  });
  const pending = await prisma.orderRefund.findMany({
    where: {
      status: "PENDING",
      updatedAt: { lt: new Date(now.getTime() - REFUND_CHECK_AFTER_MS) },
    },
    orderBy: { updatedAt: "asc" },
    take: REFUND_SWEEP_BATCH,
  });

  // Cancellations whose customer was never told, for example after a restart.
  const untold = await prisma.order.findMany({
    where: {
      status: "CANCELLED",
      cancelNotifiedAt: null,
      cancelledAt: { lt: new Date(now.getTime() - CANCEL_MAIL_RETRY_AFTER_MS) },
    },
    take: REFUND_SWEEP_BATCH,
    select: { id: true },
  });

  const startedAt = Date.now();
  const inBudget = () => Date.now() - startedAt < REFUND_SWEEP_BUDGET_MS;
  let count = 0;
  let failed = 0;
  for (const { id } of requested) {
    if (!inBudget()) break;
    try {
      if ((await sendRefund(id)).status !== "REQUESTED") count += 1;
    } catch (err) {
      failed += 1;
      logger.error(
        { err, refundId: id },
        "[Refunds] Sweep could not send a refund"
      );
    }
  }
  for (const row of pending) {
    if (!inBudget()) break;
    try {
      const found = (await listPaymentRefunds(row.razorpayPaymentId)).find(
        (r) => r.id === row.razorpayRefundId
      );
      if (found && refundStatusOf(found.status) !== "PENDING") {
        await applyRefund(row, found);
        count += 1;
      } else {
        // Moves updatedAt, so the next run takes others first.
        await prisma.orderRefund.updateMany({
          where: { id: row.id, status: "PENDING" },
          data: { failureReason: null },
        });
      }
    } catch (err) {
      failed += 1;
      logger.error(
        { err, refundId: row.id },
        "[Refunds] Sweep could not check a refund"
      );
    }
  }
  // After the refunds, so the mail says where the money stands now.
  for (const { id } of untold) {
    try {
      await emailCancellationOnce(id);
    } catch (err) {
      failed += 1;
      logger.error(
        { err, orderId: id },
        "[Refunds] Sweep could not announce a cancellation"
      );
    }
  }
  if (failed > 0)
    throw new AppError(
      `${failed} refunds could not be handled`,
      500,
      "REFUND_SWEEP_FAILED"
    );
  return count;
}

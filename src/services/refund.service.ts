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
  MIN_INR_REFUND,
  OPEN_DISPUTE_STATUSES,
  REFUND_CHECK_AFTER_MS,
  REFUND_RETRY_AFTER_MS,
  REFUND_SWEEP_BATCH,
} from "../config/refunds.js";
import {
  AppError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../utils/errors.js";
import {
  cancelPlan,
  isOpenRefund,
  refundView,
  unrefundedAmount,
} from "../utils/refundState.js";
import { notifyRefundAccepted } from "./notification.service.js";

type Tx = Prisma.TransactionClient;

/** Held until the transaction ends. Every ledger writer takes it first. */
export async function lockOrder(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`;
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
 * left out (refund everything) and nothing is left to give back.
 */
export async function openRefundInTx(
  tx: Tx,
  order: RefundableOrder,
  request: { amount?: Prisma.Decimal; reason: string; adminId: string }
): Promise<OrderRefund | null> {
  const rows = await tx.orderRefund.findMany({
    where: { orderId: order.id },
    select: { amount: true, status: true },
  });
  if (rows.some(isOpenRefund)) {
    throw new ConflictError(
      "A refund of this order is still in progress. Wait for it to finish."
    );
  }
  const left = unrefundedAmount(order.amount, rows);
  if (!request.amount && left.lte(0)) return null;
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
  if (amount.decimalPlaces() > Math.min(2, currencyExponent(order.currency))) {
    throw new ValidationError(
      `The amount has too many decimal places for ${order.currency}`
    );
  }
  if (amount.lte(0) || amount.gt(left)) {
    throw new ValidationError(
      `The amount must be above zero and at most ${left.toFixed(2)} ${order.currency}`
    );
  }
  if (order.currency === "INR" && amount.lt(MIN_INR_REFUND)) {
    throw new ValidationError(
      `Razorpay refunds at least ${MIN_INR_REFUND}.00 INR`
    );
  }
  return tx.orderRefund.create({
    data: {
      orderId: order.id,
      razorpayPaymentId: order.razorpayPaymentId,
      amount,
      currency: order.currency,
      source: "ADMIN",
      reason: request.reason,
      requestedById: request.adminId,
    },
  });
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

/** The customer is told once, when Razorpay has accepted a refund we asked for. */
export async function emailRefundOnce(row: OrderRefund): Promise<void> {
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
  await prisma.orderRefund.updateMany({
    where: { id: row.id, status: "REQUESTED" },
    data: { failureReason: reason.slice(0, 500) },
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

  let found: RazorpayRefund | undefined;
  try {
    found = await existing();
  } catch (err) {
    return keepRequested(row, err instanceof Error ? err.message : String(err));
  }
  if (found) return applyRefund(row, found);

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
  return { orderId, refund: refundView(sent) };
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

  let count = 0;
  let failed = 0;
  for (const { id } of requested) {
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
  if (failed > 0)
    throw new AppError(
      `${failed} refunds could not be handled`,
      500,
      "REFUND_SWEEP_FAILED"
    );
  return count;
}

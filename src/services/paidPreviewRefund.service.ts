// Money of the preview flow that goes back: the fee itself (the credit is then gone), or an extra,
// late or wrong payment on one of its Razorpay orders. One row per payment, so a payment is never
// refunded twice. Sending follows extraPayment.service.ts.

import { Prisma } from "../generated/prisma/client.js";
import type {
  PaidPreviewRefund,
  RefundStatus,
} from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { ConflictError, NotFoundError } from "../utils/errors.js";
import {
  isRetryNote,
  isRetryRow,
  refundStartedAt,
  retryNote,
  retryNoteOf,
} from "../utils/paidPreview.js";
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
} from "../config/refunds.js";
import { toSmallestUnit } from "../lib/razorpay.js";
import { notDisputed } from "./paidPreviewCredit.service.js";
import {
  fromSmallestUnit,
  refundMove,
  refundStatusOf,
} from "./refund.service.js";
import {
  notifyPreviewRefund,
  notifyTeamPreviewRefundStuck,
} from "./notification.service.js";

type Db = Prisma.TransactionClient;

/**
 * Takes the credit away and records the refund of the fee, in the caller's transaction. Null when
 * the purchase is not in one of the `from` states. Send it after the commit.
 */
export async function openFeeRefundInTx(
  tx: Db,
  paidPreviewId: string,
  from: ("PAID" | "APPLIED")[],
  guard?: Prisma.PaidPreviewWhereInput
): Promise<PaidPreviewRefund | null> {
  const { count } = await tx.paidPreview.updateMany({
    where: {
      id: paidPreviewId,
      status: { in: from },
      AND: [notDisputed, ...(guard ? [guard] : [])],
    },
    data: {
      status: "REFUNDED",
      refundedAt: new Date(),
      heldOrderId: null,
      heldAt: null,
    },
  });
  if (count !== 1) return null;
  const preview = await tx.paidPreview.findUniqueOrThrow({
    where: { id: paidPreviewId },
  });
  return tx.paidPreviewRefund.create({
    data: {
      paidPreviewId,
      razorpayPaymentId: preview.razorpayPaymentId!,
      razorpayOrderId: preview.razorpayOrderId,
      amount: toSmallestUnit(preview.fee.toNumber(), "INR"),
      currency: "INR",
    },
  });
}

/** openFeeRefundInTx in its own transaction, then sent. False when there was nothing to refund. */
export async function refundPreviewFee(
  paidPreviewId: string,
  from: ("PAID" | "APPLIED")[] = ["PAID"],
  guard?: Prisma.PaidPreviewWhereInput
): Promise<boolean> {
  const row = await prisma.$transaction((tx) =>
    openFeeRefundInTx(tx, paidPreviewId, from, guard)
  );
  if (!row) return false;
  await sendPreviewRefundSafely(row);
  return true;
}

/** Records a captured payment that pays for nothing and sends it back. Safe to run again. */
export async function refundExtraPreviewPayment(payment: {
  paidPreviewId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  amount: unknown;
  currency: unknown;
}): Promise<void> {
  const amount = Number(payment.amount);
  if (
    !Number.isInteger(amount) ||
    amount <= 0 ||
    typeof payment.currency !== "string"
  ) {
    logger.error(
      { razorpayPaymentId: payment.razorpayPaymentId },
      "An extra preview payment has no readable amount, refund it in Razorpay"
    );
    return;
  }
  let row: PaidPreviewRefund;
  try {
    row = await prisma.paidPreviewRefund.create({
      data: {
        paidPreviewId: payment.paidPreviewId,
        razorpayOrderId: payment.razorpayOrderId,
        razorpayPaymentId: payment.razorpayPaymentId,
        amount,
        currency: payment.currency,
      },
    });
  } catch (error) {
    // Already recorded: the caller that did is sending it, and the sweep finishes it otherwise.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
      return;
    throw error;
  }
  logger.warn(
    {
      paidPreviewId: payment.paidPreviewId,
      razorpayPaymentId: payment.razorpayPaymentId,
    },
    "Preview payment that buys nothing, refunding it in full"
  );
  await sendPreviewRefundSafely(row);
}

/**
 * Staff start the refund of a fee again after Razorpay gave up on it. Only a failed refund of the
 * fee payment of a refunded purchase; the claim is one guarded write, so a second click or a
 * second admin changes nothing, and a refund that is pending or paid out is never sent again.
 */
export async function retryFailedFeeRefund(paidPreviewId: string) {
  const preview = await prisma.paidPreview.findUnique({
    where: { id: paidPreviewId },
    select: { status: true, razorpayPaymentId: true },
  });
  if (!preview) throw new NotFoundError("Paid preview not found");
  const row = preview.razorpayPaymentId
    ? await prisma.paidPreviewRefund.findUnique({
        where: { razorpayPaymentId: preview.razorpayPaymentId },
      })
    : null;
  if (preview.status !== "REFUNDED" || !row || row.paidPreviewId !== paidPreviewId) {
    throw new ConflictError("There is no refund of this fee to retry.");
  }
  if (row.status !== "FAILED") {
    throw new ConflictError(
      row.status === "PENDING" || row.status === "PROCESSED"
        ? "This refund is already on its way or paid out."
        : "Only a failed refund can be retried."
    );
  }
  // The retry is written on the row, so a later look (the sweep) knows it must send again with
  // retry rules, and staff can see which refund it replaces.
  const note = retryNote(new Date(), row.razorpayRefundId);
  const { count } = await prisma.paidPreviewRefund.updateMany({
    where: { id: row.id, status: "FAILED" },
    data: { status: "REQUESTED", failureReason: note },
  });
  if (count !== 1) {
    throw new ConflictError("This refund changed. Reload the page.");
  }
  logger.warn(
    { paidPreviewId, razorpayPaymentId: row.razorpayPaymentId, previousRefundId: row.razorpayRefundId },
    "Staff retried the refund of a preview fee"
  );
  await sendPreviewRefund({ ...row, status: "REQUESTED", failureReason: note }, true).catch(
    (err) => {
      logger.error(
        { err, paidPreviewId },
        "Retrying a preview refund failed, the sweep sends it again"
      );
    }
  );
  return { id: paidPreviewId };
}

/** The row is stored: whatever fails here, the sweep finishes it. */
export async function sendPreviewRefundSafely(
  row: PaidPreviewRefund
): Promise<void> {
  await sendPreviewRefund(row).catch((err) => {
    logger.error(
      {
        err,
        paidPreviewId: row.paidPreviewId,
        razorpayPaymentId: row.razorpayPaymentId,
      },
      "Sending a preview refund failed"
    );
  });
}

async function applyRazorpayRefund(
  row: PaidPreviewRefund,
  refundId: string,
  status: RefundStatus
): Promise<void> {
  const data = refundMove(row, status, refundId);
  if (!data) return;
  const { count: moved } = await prisma.paidPreviewRefund.updateMany({
    where: { id: row.id, status: row.status },
    data: {
      status: data.status as RefundStatus | undefined,
      razorpayRefundId: refundId,
      // A retry note stays, so the real start of the refund is still known.
      ...(status !== "FAILED" && {
        failureReason: isRetryNote(row.failureReason) ? row.failureReason : null,
      }),
    },
  });
  if (status === "FAILED") {
    logger.error(
      {
        paidPreviewId: row.paidPreviewId,
        razorpayPaymentId: row.razorpayPaymentId,
      },
      "A preview refund failed at Razorpay, admin follow-up needed"
    );
    // Once per failure: the call that moved the row to FAILED tells the team, a repeat does not.
    if (moved === 1) await tellTeam(row);
    return;
  }
  const { count } = await prisma.paidPreviewRefund.updateMany({
    where: { id: row.id, notifiedAt: null },
    data: { notifiedAt: new Date() },
  });
  if (count !== 1) return;
  const amount = `₹${fromSmallestUnit(row.amount, row.currency).toFixed(2)}`;
  notifyPreviewRefund(row.paidPreviewId, amount).catch((err) => {
    logger.error(
      { err, paidPreviewId: row.paidPreviewId },
      "notifyPreviewRefund failed (swallowed)"
    );
  });
}

async function tellTeam(row: PaidPreviewRefund): Promise<void> {
  await notifyTeamPreviewRefundStuck(
    row.paidPreviewId,
    row.razorpayPaymentId
  ).catch((err) => {
    logger.error(
      { err, paidPreviewId: row.paidPreviewId },
      "Could not alert the team (swallowed)"
    );
  });
}

async function keepWaiting(
  row: PaidPreviewRefund,
  reason: string,
  retry = false
): Promise<void> {
  logger.error(
    { razorpayPaymentId: row.razorpayPaymentId, reason },
    "A preview refund has not gone through, the sweep sends it again"
  );
  // A retry is given up three days after it was asked for, not after the first request.
  const since = retry ? refundStartedAt(row) : row.createdAt;
  const giveUp = Date.now() - since.getTime() > REFUND_GIVE_UP_AFTER_MS;
  const header = retry ? retryNoteOf(row.failureReason) : null;
  const { count } = await prisma.paidPreviewRefund.updateMany({
    where: { id: row.id, status: "REQUESTED" },
    data: {
      failureReason: (header ? `${header} Last answer: ${reason}` : reason).slice(0, 500),
      ...(giveUp && { status: "FAILED" }),
    },
  });
  if (giveUp && count === 1) await tellTeam(row);
}

/** Razorpay refused a retry: it ends as failed at once, with the reason kept for staff. */
async function failRetry(row: PaidPreviewRefund, reason: string): Promise<void> {
  const header = retryNoteOf(row.failureReason) ?? retryNote(row.updatedAt, row.razorpayRefundId);
  logger.error(
    { paidPreviewId: row.paidPreviewId, razorpayPaymentId: row.razorpayPaymentId, reason },
    "Razorpay refused the retry of a preview refund"
  );
  const { count } = await prisma.paidPreviewRefund.updateMany({
    where: { id: row.id, status: "REQUESTED" },
    data: { status: "FAILED", failureReason: `${header} Razorpay refused it: ${reason}`.slice(0, 500) },
  });
  if (count === 1) await tellTeam(row);
}

/** Our refunds of this row at Razorpay: the first has the row id as receipt, a retry has a suffix. */
const isOwnReceipt = (receipt: string | null | undefined, rowId: string) =>
  receipt === rowId || !!receipt?.startsWith(`${rowId}-`);

/**
 * Sends the refund unless Razorpay already holds it; only the unrefunded rest is sent. After a
 * retry was asked for, an earlier failed refund of this row is not taken as the answer: a new one
 * is sent with its own receipt, which is the same for every caller in the same state.
 */
async function sendPreviewRefund(
  row: PaidPreviewRefund,
  retry = false
): Promise<void> {
  let listed: RazorpayRefund[];
  try {
    listed = await listPaymentRefunds(row.razorpayPaymentId);
  } catch (err) {
    return keepWaiting(row, err instanceof Error ? err.message : String(err), retry);
  }
  const mine = listed.filter((r) => isOwnReceipt(r.receipt, row.id));
  const own = mine.find((r) => r.status !== "failed") ?? (retry ? undefined : mine[0]);
  if (own) return applyRazorpayRefund(row, own.id, refundStatusOf(own.status));

  const counted = listed.filter((r) => r.status !== "failed");
  const left = row.amount - counted.reduce((sum, r) => sum + r.amount, 0);
  if (left <= 0) {
    const open = counted.find((r) => r.status !== "processed");
    return applyRazorpayRefund(
      row,
      (open ?? counted[0])!.id,
      open ? "PENDING" : "PROCESSED"
    );
  }
  const result = await createRazorpayRefund(
    row.razorpayPaymentId,
    {
      amount: left,
      speed: "normal",
      receipt: mine.length === 0 ? row.id : `${row.id}-${mine.length + 1}`,
      notes: { paidPreviewId: row.paidPreviewId },
    },
    mine.length === 0 ? `${row.id}-${left}` : `${row.id}-${left}-${mine.length}`
  );
  if (result.kind === "accepted") {
    return applyRazorpayRefund(
      row,
      result.refund.id,
      refundStatusOf(result.refund.status)
    );
  }
  if (result.kind === "rejected" && retry) return failRetry(row, result.reason);
  return keepWaiting(row, result.reason, retry);
}

/**
 * Razorpay's message about a refund of a preview payment. False when the payment is not one of
 * ours. A refund made in the Razorpay dashboard of an unused fee takes the credit away.
 */
export async function recordPreviewRefundEvent(
  paymentId: string,
  refund: RazorpayRefund,
  status: RefundStatus
): Promise<boolean> {
  const row = await prisma.paidPreviewRefund.findUnique({
    where: { razorpayPaymentId: paymentId },
  });
  if (row) {
    if (isOwnReceipt(refund.receipt, row.id) || refund.id === row.razorpayRefundId) {
      // A late word that the first refund failed must not undo a retry that is on its way.
      if (
        status === "FAILED" &&
        row.status !== "FAILED" &&
        row.razorpayRefundId &&
        (refund.id !== row.razorpayRefundId || row.status === "REQUESTED")
      ) {
        logger.warn(
          { paidPreviewId: row.paidPreviewId, refundId: refund.id, currentRefundId: row.razorpayRefundId },
          "Ignored a failed message about an earlier preview refund, a retry is under way"
        );
        return true;
      }
      await applyRazorpayRefund(row, refund.id, status);
    }
    return true;
  }
  const preview = await prisma.paidPreview.findUnique({
    where: { razorpayPaymentId: paymentId },
  });
  if (!preview) return false;
  if (
    status === "FAILED" ||
    refund.amount < toSmallestUnit(preview.fee.toNumber(), "INR")
  ) {
    logger.error(
      { paidPreviewId: preview.id, refundId: refund.id },
      "Part refund or failed refund of a preview fee made outside the admin panel, not recorded"
    );
    return true;
  }
  await prisma.$transaction(async (tx) => {
    const opened = await openFeeRefundInTx(tx, preview.id, ["PAID", "APPLIED"]);
    if (!opened) return;
    await tx.paidPreviewRefund.update({
      where: { id: opened.id },
      data: { razorpayRefundId: refund.id, status, notifiedAt: new Date() },
    });
  });
  return true;
}

const DISPUTE_FINISHED = ["won", "lost", "closed"];

/**
 * Razorpay's message about a dispute of a preview fee payment. False when the payment is not one
 * of ours. While the dispute is open the credit is held; a lost one voids it and takes the fee out
 * of the revenue, with nothing to send back.
 */
export async function recordPreviewDispute(
  paymentId: string,
  razorpayOrderId: string | undefined,
  disputeId: string,
  status: string
): Promise<boolean> {
  // A dispute of a payment that was refunded and bought again must not touch the reopened
  // purchase, whose own payment is another one. Staff are told; Razorpay needs no retry.
  const refunded = await prisma.paidPreviewRefund.findUnique({
    where: { razorpayPaymentId: paymentId },
    select: {
      paidPreview: { select: { id: true, status: true, razorpayPaymentId: true } },
    },
  });
  if (
    refunded &&
    (refunded.paidPreview.status === "PENDING" ||
      refunded.paidPreview.razorpayPaymentId !== paymentId)
  ) {
    logger.error(
      { paidPreviewId: refunded.paidPreview.id, paymentId, disputeId, status },
      "Dispute on an earlier, refunded payment of a preview bought again, not recorded: check it in Razorpay"
    );
    return true;
  }
  const preview = await prisma.paidPreview.findFirst({
    where: {
      OR: [
        { razorpayPaymentId: paymentId },
        // Disputed before the payment was recorded here.
        ...(razorpayOrderId
          ? [{ razorpayOrderId, razorpayPaymentId: null }]
          : []),
      ],
    },
    select: { id: true, disputeId: true, disputeStatus: true },
  });
  if (!preview) return false;
  logger.error(
    { paidPreviewId: preview.id, disputeId, status },
    "Dispute of a preview fee reported by Razorpay, answer it in the Razorpay dashboard"
  );
  // An older message of the same dispute arriving late must not reopen it.
  if (
    preview.disputeId === disputeId &&
    DISPUTE_FINISHED.includes(preview.disputeStatus ?? "") &&
    !DISPUTE_FINISHED.includes(status)
  ) {
    return true;
  }
  // Guarded again in the write: the message that finishes the dispute may be handled at this moment.
  await prisma.paidPreview.updateMany({
    where: {
      id: preview.id,
      ...(!DISPUTE_FINISHED.includes(status) && {
        OR: [
          { disputeId: null },
          { disputeId: { not: disputeId } },
          { disputeStatus: null },
          { disputeStatus: { notIn: [...DISPUTE_FINISHED] } },
        ],
      }),
    },
    data: { disputeId, disputeStatus: status },
  });
  if (status === "lost") {
    await prisma.paidPreview.updateMany({
      where: { id: preview.id, status: { not: "REFUNDED" } },
      data: {
        status: "REFUNDED",
        razorpayPaymentId: paymentId,
        refundedAt: new Date(),
        heldOrderId: null,
        heldAt: null,
      },
    });
  }
  return true;
}

/** The scheduled sweep: sends what got no clear answer and checks what is not paid out. */
export async function sweepPreviewRefunds(now = new Date()): Promise<number> {
  const rows = await prisma.paidPreviewRefund.findMany({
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
      ],
    },
    orderBy: { updatedAt: "asc" },
    take: REFUND_SWEEP_BATCH,
  });
  let count = 0;
  for (const row of rows) {
    try {
      if (row.status === "REQUESTED") {
        // A refund staff sent again is sent with retry rules, not taken for the failed first one.
        await sendPreviewRefund(row, isRetryRow(row));
      } else {
        const found = (await listPaymentRefunds(row.razorpayPaymentId)).find(
          (r) => r.id === row.razorpayRefundId
        );
        if (found)
          await applyRazorpayRefund(
            row,
            found.id,
            refundStatusOf(found.status)
          );
        // Moves updatedAt, so the next run takes others first.
        await prisma.paidPreviewRefund.updateMany({
          where: { id: row.id, status: "PENDING" },
          data: { updatedAt: new Date() },
        });
      }
      count += 1;
    } catch (err) {
      logger.error(
        { err, paidPreviewId: row.paidPreviewId },
        "Sweep could not handle a preview refund"
      );
    }
  }
  return count;
}

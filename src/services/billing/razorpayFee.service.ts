// Razorpay's fee on a payment, and the GST on that fee, saved on the billing document the payment made (the
// Receipt Voucher of a paid preview fee, the Bill of Supply of a book) so the month's report can show them.
//
// Both figures are columns the table's guard lets be written after the document is issued. Razorpay may not have
// them yet when the payment is captured: the document then keeps null and the sweep tries again, for documents
// of the last 30 days, a few at a time. Nothing here ever throws or touches the payment.
//
// Razorpay's `fee` includes the GST on it and `tax` is that GST, both in paise. The report shows the two side by
// side, so the fee saved is `fee - tax` and the GST is `tax`.

import { prisma } from "../../lib/prisma.js";
import { razorpay } from "../../lib/razorpay.js";
import { logger } from "../../lib/logger.js";
import {
  BILLING_FEE_BACKFILL_BUDGET_MS,
  BILLING_FEE_BACKFILL_DAYS,
  BILLING_SWEEP_BATCH,
} from "../../config/billing.js";
import { DAY_MS } from "../../config/reminders.js";
import { paiseToMoney } from "./taxMath.js";

const RAZORPAY_FEE_TIMEOUT_MS = 8_000;
/** A document that had no fee at Razorpay yet is not asked again by this process for this long. */
const FEE_RETRY_AFTER_MS = 3 * 60 * 60 * 1000;
const lastAsked = new Map<string, number>();
/** Documents whose payment was refunded or failed and still has no fee: Razorpay will not give one, so no more asking. */
const givenUp = new Set<string>();
/** A fee of nothing is believed only once the payment is this old: a fee that is still being worked out reads 0 too. */
const ZERO_FEE_MIN_AGE_MS = 60 * 60 * 1000;

/** The fee and its GST of a payment as money, or null when Razorpay has not given a fee for it. */
export function feeFromPayment(
  payment: {
    fee?: unknown;
    tax?: unknown;
    status?: unknown;
    created_at?: unknown;
  },
  now = Date.now()
): { fee: string; feeGst: string } | null {
  const fee = payment.fee;
  const tax = payment.tax ?? 0;
  // A captured payment that cost nothing (a waived fee) is a real answer: 0.00 is saved and it is not asked again.
  // Only when the payment is more than an hour old: Razorpay may show 0 for a moment while it works the fee out,
  // and what is saved is never changed.
  if (
    fee === 0 &&
    tax === 0 &&
    payment.status === "captured" &&
    typeof payment.created_at === "number" &&
    now - payment.created_at * 1000 > ZERO_FEE_MIN_AGE_MS
  ) {
    return { fee: "0.00", feeGst: "0.00" };
  }
  if (
    typeof fee !== "number" ||
    typeof tax !== "number" ||
    !Number.isInteger(fee) ||
    !Number.isInteger(tax) ||
    fee <= 0 ||
    tax < 0 ||
    tax > fee
  ) {
    return null;
  }
  return { fee: paiseToMoney(fee - tax), feeGst: paiseToMoney(tax) };
}

/**
 * Fetches the payment and saves its fee on the document. "saved" when a fee was saved now, "later" when Razorpay
 * has none yet, "never" when the payment was refunded or failed and has none, so it is not worth asking again.
 * Never throws.
 */
async function lookUpRazorpayFee(
  documentId: string
): Promise<"saved" | "later" | "never"> {
  try {
    const doc = await prisma.billingDocument.findUnique({
      where: { id: documentId },
      select: { docType: true, razorpayPaymentId: true, razorpayFee: true },
    });
    if (
      !doc?.razorpayPaymentId ||
      doc.razorpayFee !== null ||
      (doc.docType !== "RV" && doc.docType !== "BOS")
    ) {
      return "later";
    }
    let timer: NodeJS.Timeout | undefined;
    const payment = await Promise.race([
      razorpay.payments.fetch(doc.razorpayPaymentId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Razorpay did not answer in time")),
          RAZORPAY_FEE_TIMEOUT_MS
        );
      }),
    ]).finally(() => clearTimeout(timer));
    const seen = payment as {
      fee?: unknown;
      tax?: unknown;
      status?: unknown;
      created_at?: unknown;
    };
    const figures = feeFromPayment(seen);
    if (!figures) {
      return seen.status === "refunded" || seen.status === "failed"
        ? "never"
        : "later";
    }
    const saved = await prisma.billingDocument.updateMany({
      where: { id: documentId, razorpayFee: null },
      data: { razorpayFee: figures.fee, razorpayFeeGst: figures.feeGst },
    });
    return saved.count === 1 ? "saved" : "later";
  } catch (err) {
    logger.warn(
      { err, documentId },
      "Could not save Razorpay's fee on a billing document, the sweep will try again"
    );
    return "later";
  }
}

/** Fetches the payment and saves its fee on the document. True when a fee was saved now. Never throws. */
export async function recordRazorpayFee(documentId: string): Promise<boolean> {
  return (await lookUpRazorpayFee(documentId)) === "saved";
}

/**
 * The sweep: documents of the last 30 days that still have no fee, a few at a time, newest first. Returns how
 * many got one. A document Razorpay gave no fee for is left alone for a few hours before it is asked again, so
 * the same few do not use every run. The whole run stops asking once its time is up (the cap is 20 documents and
 * the time 30 seconds), so a slow Razorpay never holds up the rest of the sweep.
 */
export async function backfillRazorpayFees(
  now = new Date(),
  limit = BILLING_SWEEP_BATCH,
  budgetMs = BILLING_FEE_BACKFILL_BUDGET_MS
): Promise<number> {
  const started = Date.now();
  try {
    const candidates = await prisma.billingDocument.findMany({
      where: {
        docType: { in: ["RV", "BOS"] },
        razorpayFee: null,
        razorpayPaymentId: { not: null },
        createdAt: {
          gt: new Date(now.getTime() - BILLING_FEE_BACKFILL_DAYS * DAY_MS),
        },
      },
      select: { id: true },
      orderBy: { createdAt: "desc" },
      take: limit * 5,
    });
    let saved = 0;
    let asked = 0;
    for (const { id } of candidates) {
      if (asked >= limit || Date.now() - started >= budgetMs) break;
      if (givenUp.has(id)) continue;
      const before = lastAsked.get(id);
      if (before !== undefined && now.getTime() - before < FEE_RETRY_AFTER_MS) {
        continue;
      }
      asked += 1;
      lastAsked.set(id, now.getTime());
      const outcome = await lookUpRazorpayFee(id);
      if (outcome === "saved") {
        saved += 1;
        lastAsked.delete(id);
      } else if (outcome === "never") {
        givenUp.add(id);
        lastAsked.delete(id);
      }
    }
    // Keeps the memory of asked documents small.
    if (lastAsked.size > 5000) lastAsked.clear();
    if (givenUp.size > 5000) givenUp.clear();
    return saved;
  } catch (err) {
    logger.error({ err }, "Could not backfill Razorpay fees");
    return 0;
  }
}

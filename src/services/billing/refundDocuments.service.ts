// The two documents of a refund, issued by the team by hand: nothing here refunds money or runs by itself.
//
//   Refund Voucher (RFV)  against a Receipt Voucher: the advance of a paid preview given back before any book.
//   Credit Note (CN)      against a Bill of Supply: a book refunded or returned after it was billed.
//
// The money is moved separately, at Razorpay or by bank, and the team types its reference here if it wants it
// printed. The amount is the whole original by default, or less. There is one document of each kind for an
// original (the table allows no second), so a partial refund is also the last. The original document is never
// changed: a refund is a new document linked to it, with its own serial, drawn, stored and emailed like the rest.
//
// A Refund Voucher on an advance that is still unused (the paid preview is PAID) refunds the whole advance and ends
// the purchase as a refunded one in the same transaction. That is paper only: no money is sent. The purchase gets
// one refund row that is already paid out and says so in its note, so the customer is told the fee is refunded, can
// buy the preview again, the money screens count it as refunded, and the refund sweep has nothing to send (a
// row left to be requested would be sent to Razorpay by itself and refund the fee twice). The team returns the
// money by hand, so such a Refund Voucher cannot be cancelled: the purchase would stay refunded.

import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { logger } from "../../lib/logger.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../utils/errors.js";
import { BOOK_HSN_CODE } from "../../config/billing.js";
import { RESERVATION_WINDOW_MINUTES } from "../../config/coupon.js";
import { PAID_PREVIEW_CURRENCY } from "../../config/paidPreview.js";
import type { BillingDocType, BillingPdfInput } from "./billingTypes.js";
import {
  finishBillingDocument,
  issueDocumentInTx,
  sessionStringOf,
  thawInput,
} from "./billingDocument.service.js";
import { adminDocumentOut } from "./billingDocumentRead.service.js";
import { notDisputed, notHeld } from "../paidPreviewCredit.service.js";
import { voucherRefundNote } from "../../utils/paidPreview.js";
import { buildCreditNoteFilename } from "./filenames.js";
import { moneyToPaise, paiseToMoney } from "./taxMath.js";

export type RefundDocumentInput = {
  /** The Bill of Supply (for a Credit Note) or the Receipt Voucher (for a Refund Voucher) refunded. */
  originalId: string;
  /** Text such as "49" or "49.50". Left out means the whole original. */
  amount?: string;
  reason: string;
  /** Razorpay's refund id or a bank reference, printed as "Refund Ref". */
  refundRef?: string;
  adminUserId: string;
  /** The moment of issue. Now, unless a test needs a date of its own. */
  issuedAt?: Date;
};

const KIND = {
  CN: { original: "BOS", name: "Credit Note", originalName: "Bill of Supply" },
  RFV: {
    original: "RV",
    name: "Refund Voucher",
    originalName: "Receipt Voucher",
  },
} as const;

/**
 * A paid preview voucher whose advance a book or an invoice already used cannot be refunded as an advance. Found
 * through the link to this very voucher: a purchase bought again after a refund has a second voucher, and the
 * book or invoice of that second payment says nothing about the first.
 */
async function usedAdvanceDocument(
  tx: Prisma.TransactionClient,
  receipt: { id: string }
) {
  return tx.billingDocument.findFirst({
    where: {
      docType: { in: ["BOS", "INV"] },
      status: "ISSUED",
      linkedDocumentId: receipt.id,
    },
    select: { docType: true, serial: true },
  });
}

async function issueRefundDocument(
  kind: "CN" | "RFV",
  input: RefundDocumentInput
) {
  const names = KIND[kind];
  const made = await prisma.$transaction(async (tx) => {
    // No check of the switch: the original document proves the purchase belongs to the new billing, so a refund
    // of it stays possible after the switch is turned off.
    // The purchase of a Receipt Voucher is locked before the voucher, the order a lapse takes them in, so a
    // Refund Voucher and a lapse wait for each other and never deadlock.
    const [purchase] =
      kind === "RFV"
        ? await tx.$queryRaw<
            {
              id: string;
              status: string;
              razorpayPaymentId: string | null;
              razorpayOrderId: string;
            }[]
          >`SELECT "id", "status"::text AS "status", "razorpayPaymentId", "razorpayOrderId" FROM "paid_previews" WHERE "receiptDocumentId" = ${input.originalId} FOR UPDATE`
        : [];
    // Two admins pressing the button at once: the second waits here, then finds the first one's document.
    await tx.$queryRaw`SELECT "id" FROM "billing_documents" WHERE "id" = ${input.originalId} FOR UPDATE`;
    const original = await tx.billingDocument.findUnique({
      where: { id: input.originalId },
    });
    if (!original) throw new NotFoundError("Document not found");
    if (original.docType !== names.original) {
      throw new ConflictError(
        `A ${names.name} is issued against a ${names.originalName}`
      );
    }
    if (original.status !== "ISSUED") {
      throw new ConflictError("This document is cancelled");
    }
    const existing = await tx.billingDocument.findFirst({
      where: { docType: kind, linkedDocumentId: original.id },
      select: { serial: true },
    });
    if (existing) {
      throw new ConflictError(
        `A ${names.name} already exists for this document (${existing.serial})`
      );
    }
    if (kind === "RFV") {
      const used = await usedAdvanceDocument(tx, original);
      if (used) {
        throw new ConflictError(
          used.docType === "BOS"
            ? `This advance was used for Bill of Supply ${used.serial}. Issue a Credit Note against that bill instead`
            : `This advance was invoiced as Tax Invoice ${used.serial} and cannot be refunded as an advance`
        );
      }
    }
    if (purchase && (purchase.status === "APPLIED" || purchase.status === "LAPSED")) {
      throw new ConflictError(
        "This advance was used or invoiced and cannot be refunded as an advance"
      );
    }
    if (!original.pdfInput || !original.orderSessionId) {
      throw new ConflictError("This document cannot be refunded here");
    }

    const originalPaise = moneyToPaise(original.grandTotal.toFixed(2));
    const refundPaise =
      input.amount === undefined ? originalPaise : moneyToPaise(input.amount);
    if (refundPaise <= 0) {
      throw new ValidationError("The refund must be more than zero");
    }
    if (refundPaise > originalPaise) {
      throw new ValidationError(
        `The refund cannot be more than the document (${paiseToMoney(originalPaise)})`
      );
    }
    const refund = paiseToMoney(refundPaise);
    const originalTotal = paiseToMoney(originalPaise);

    // An advance that is still unused ends here: it is refunded whole and the purchase ends as a refunded one, so
    // the credit and the book can no longer use it and the lapse no longer invoices it. A purchase that already
    // ended another way (refunded at Razorpay, bought again) only gets the document.
    let endedPurchase: { id: string; razorpayPaymentId: string; razorpayOrderId: string } | null = null;
    // The refund id the team typed is the row's own only if no other row holds it (the column is unique).
    let endedRefundId: string | null = null;
    if (purchase?.status === "PAID") {
      if (refundPaise !== originalPaise) {
        throw new ValidationError(
          "A Refund Voucher for an advance covers the whole advance"
        );
      }
      if (!purchase.razorpayPaymentId) {
        throw new ConflictError(
          "The payment of this advance is not recorded, so it cannot be refunded here"
        );
      }
      if (
        await tx.paidPreviewRefund.findUnique({
          where: { razorpayPaymentId: purchase.razorpayPaymentId },
          select: { id: true },
        })
      ) {
        throw new ConflictError(
          "A refund of this fee payment is already recorded"
        );
      }
      if (
        input.refundRef &&
        !(await tx.paidPreviewRefund.findUnique({
          where: { razorpayRefundId: input.refundRef },
          select: { id: true },
        }))
      ) {
        endedRefundId = input.refundRef;
      }
      const { count } = await tx.paidPreview.updateMany({
        where: {
          id: purchase.id,
          status: "PAID",
          AND: [notDisputed, notHeld(new Date())],
        },
        data: {
          status: "REFUNDED",
          refundedAt: new Date(),
          heldOrderId: null,
          heldAt: null,
        },
      });
      if (count !== 1) {
        // Told apart, so the team is not sent to wait for a book payment when the fee payment is in a dispute.
        const inDispute =
          (await tx.paidPreview.count({
            where: { id: purchase.id, NOT: notDisputed },
          })) === 1;
        throw new ConflictError(
          inDispute
            ? "This fee payment is in a dispute and cannot be refunded yet"
            : `A book payment using this credit may be in progress. Try again in ${RESERVATION_WINDOW_MINUTES} minutes.`
        );
      }
      endedPurchase = {
        id: purchase.id,
        razorpayPaymentId: purchase.razorpayPaymentId,
        razorpayOrderId: purchase.razorpayOrderId,
      };
    }

    const before = thawInput(original.pdfInput);
    const session = await tx.orderSession.findUniqueOrThrow({
      where: { id: original.orderSessionId },
      select: { childName: true, comic: { select: { title: true } } },
    });
    const order =
      kind === "CN" && original.orderId
        ? await tx.order.findUniqueOrThrow({
            where: { id: original.orderId },
            select: { coverType: true },
          })
        : null;
    if (kind === "CN" && !order) {
      throw new ConflictError("This document cannot be refunded here");
    }

    const pdf: Omit<BillingPdfInput, "docType" | "serial" | "issueDate"> = {
      customer: before.customer,
      placeOfSupply: before.placeOfSupply,
      description: before.description,
      hsnOrSac: BOOK_HSN_CODE,
      quantity: 1,
      // A Credit Note prints the whole bill it refers to, and the refund under it.
      ...(kind === "CN" && { rate: originalTotal }),
      amount: kind === "CN" ? originalTotal : refund,
      grandTotal: refund,
      refundAmount: refund,
      originalSerial: original.serial,
      originalDate: original.issueDate,
      ...(input.refundRef && { paymentRef: input.refundRef }),
      reason: input.reason,
    };

    const { document } = await issueDocumentInTx(tx, {
      docType: kind as BillingDocType,
      issueDate: input.issuedAt ?? new Date(),
      links: {
        ...(kind === "CN"
          ? { orderId: original.orderId ?? undefined }
          : { paidPreviewId: original.paidPreviewId ?? undefined }),
        orderSessionId: original.orderSessionId,
        linkedDocumentId: original.id,
        razorpayRefundId: input.refundRef,
      },
      amounts: { basePrice: refund, grandTotal: refund },
      pdf,
      file: {
        childName: session.childName,
        coverType: order?.coverType,
        bookTitles: [session.comic.title],
        sessionString: sessionStringOf(original.orderSessionId),
      },
    });

    // The refund row of the purchase this voucher ended, already paid out and already told: the money is returned by
    // hand, and nothing here sends it or mails the customer about it.
    if (endedPurchase) {
      await tx.paidPreviewRefund.create({
        data: {
          paidPreviewId: endedPurchase.id,
          razorpayPaymentId: endedPurchase.razorpayPaymentId,
          razorpayOrderId: endedPurchase.razorpayOrderId,
          razorpayRefundId: endedRefundId,
          amount: refundPaise,
          currency: PAID_PREVIEW_CURRENCY,
          status: "PROCESSED",
          failureReason: voucherRefundNote(document.serial),
          notifiedAt: new Date(),
        },
      });
    }

    // A Credit Note pairs one to one with its bill: the bill's file name with the new serial in its place.
    if (kind === "CN" && original.pdfFilename) {
      await tx.billingDocument.update({
        where: { id: document.id },
        data: {
          pdfFilename: buildCreditNoteFilename(
            document.serial,
            original.pdfFilename
          ),
        },
      });
    }
    return document.id;
  });

  logger.info(
    {
      event: "billing_refund_document_issued",
      docType: kind,
      documentId: made,
      originalId: input.originalId,
      adminUserId: input.adminUserId,
    },
    `${names.name} issued`
  );
  // The document is safe in the database. Draw, store and email it now; the sweep repeats it if that fails.
  await finishBillingDocument(made);
  const fresh = await prisma.billingDocument.findUniqueOrThrow({
    where: { id: made },
    include: { linkedDocument: { select: { serial: true } } },
  });
  return adminDocumentOut(fresh, null);
}

/** Issues a Credit Note against a Bill of Supply. */
export const issueCreditNote = (input: RefundDocumentInput) =>
  issueRefundDocument("CN", input);

/** Issues a Refund Voucher against a Receipt Voucher. */
export const issueRefundVoucher = (input: RefundDocumentInput) =>
  issueRefundDocument("RFV", input);

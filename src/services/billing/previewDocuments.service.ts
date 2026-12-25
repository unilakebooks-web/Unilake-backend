// The two billing documents of a paid preview.
//
//   Receipt Voucher (RV)  when the fee is captured: the fee is an advance on the book. Exempt, HSN of books.
//   Tax Invoice (INV)     when the offer ends with the book not bought: the fee is then a taxable supply
//                         (designer charges), 18% GST included, dated on the day the offer ended.
//
// Both run inside the transaction of the event that causes them (fee capture, lapse) and call the database
// only. They return the document, so the caller can draw, store and email one made now after the commit with
// finishBillingDocument. They return null when the step does not apply: the switch is off (for the voucher; a
// purchase that has a voucher keeps the new documents when the switch is turned off later), or the purchase
// belongs to the time before the new documents and keeps the old behaviour.

import type { Prisma } from "../../generated/prisma/client.js";
import { logger } from "../../lib/logger.js";
import {
  BOOK_HSN_CODE,
  LAPSED_FEE_GST_RATE_BPS,
  LAPSED_FEE_SAC_CODE,
} from "../../config/billing.js";
import { isGstBillingEnabled } from "./billingFlag.js";
import {
  issueDocumentInTx,
  sessionStringOf,
} from "./billingDocument.service.js";
import { splitInclusiveTax, taxFieldsForPdf } from "./taxMath.js";

/** A document the step made (created: true) or found made already (created: false). */
export type MadeDocument = { id: string; created: boolean };

/** The Tax Invoice step chose to make none: the advance was already refunded by a Refund Voucher. */
export type SkippedInvoice = {
  skipped: "refund_voucher";
  refundSerial: string;
};

const childOf = (childName: string | null | undefined) =>
  childName?.trim() || "Your Child";

/**
 * The Receipt Voucher of a captured fee. Call it right after the guarded flip to PAID, in the same transaction,
 * so a duplicate message (which does not flip) makes nothing. Also saves the voucher's id on the purchase.
 *
 * A purchase that has no place of supply was started before the state was asked (the switch was off at
 * checkout): it keeps the old behaviour and gets no voucher.
 */
export async function issueReceiptVoucherInTx(
  tx: Prisma.TransactionClient,
  args: {
    paidPreviewId: string;
    razorpayPaymentId: string;
    paidAt: Date;
    expiresAt: Date;
  }
): Promise<MadeDocument | null> {
  if (!(await isGstBillingEnabled(tx))) return null;
  const preview = await tx.paidPreview.findUniqueOrThrow({
    where: { id: args.paidPreviewId },
    select: {
      fee: true,
      userId: true,
      orderSessionId: true,
      placeOfSupplyState: true,
      placeOfSupplyStateCode: true,
      orderSession: {
        select: {
          childName: true,
          shippingName: true,
          shippingPhone: true,
          comic: { select: { title: true } },
        },
      },
    },
  });
  if (!preview.placeOfSupplyState || !preview.placeOfSupplyStateCode) {
    logger.warn(
      { paidPreviewId: args.paidPreviewId },
      "Paid preview has no place of supply, no receipt voucher is issued"
    );
    return null;
  }
  const session = preview.orderSession;
  // A buyer who gave no delivery details is billed under the name of the account.
  const customerName =
    session.shippingName?.trim() ||
    (
      await tx.user.findUnique({
        where: { id: preview.userId },
        select: { name: true },
      })
    )?.name?.trim() ||
    "Customer";
  const fee = preview.fee.toFixed(2);

  // One voucher for each payment. A fee that was refunded and bought again on the same purchase gets a second
  // voucher for the second payment: the table allows one voucher for a purchase id, so the later one carries no
  // purchase id and is found through receiptDocumentId and its own payment id.
  const earlier = await tx.billingDocument.findFirst({
    where: { docType: "RV", paidPreviewId: args.paidPreviewId },
    select: { razorpayPaymentId: true },
  });
  const firstVoucher =
    !earlier || earlier.razorpayPaymentId === args.razorpayPaymentId;

  const { document, created } = await issueDocumentInTx(tx, {
    docType: "RV",
    issueDate: args.paidAt,
    links: {
      ...(firstVoucher && { paidPreviewId: args.paidPreviewId }),
      orderSessionId: preview.orderSessionId,
      razorpayPaymentId: args.razorpayPaymentId,
    },
    amounts: { basePrice: fee, grandTotal: fee },
    pdf: {
      customer: {
        name: customerName,
        addressLines: [],
        stateName: preview.placeOfSupplyState,
        stateCode: preview.placeOfSupplyStateCode,
        contact: session.shippingPhone?.trim() ?? "",
      },
      placeOfSupply: {
        stateName: preview.placeOfSupplyState,
        stateCode: preview.placeOfSupplyStateCode,
      },
      description: childOf(session.childName),
      hsnOrSac: BOOK_HSN_CODE,
      quantity: 1,
      amount: fee,
      grandTotal: fee,
      offerValidTill: args.expiresAt,
      paymentRef: args.razorpayPaymentId,
    },
    file: {
      childName: session.childName,
      bookTitles: [session.comic.title],
      sessionString: sessionStringOf(preview.orderSessionId),
    },
  });
  await tx.paidPreview.update({
    where: { id: args.paidPreviewId },
    data: { receiptDocumentId: document.id },
  });
  return { id: document.id, created };
}

/**
 * The Tax Invoice of a lapsed fee. Call it right after the guarded flip to LAPSED, in the same transaction.
 * It is dated on the day the offer ended (India time), even when the sweep runs later. The tax is worked out from
 * the place of supply saved on the Receipt Voucher: CGST and SGST in Uttar Pradesh, IGST anywhere else.
 *
 * A purchase without a Receipt Voucher (made before the new documents) returns null, and the caller falls back
 * to the old invoice for it. A purchase whose Receipt Voucher the team already refunded with a Refund Voucher
 * returns a skip: the fee was given back, so it is not invoiced, neither in the new numbering nor the old.
 */
export async function issueTaxInvoiceInTx(
  tx: Prisma.TransactionClient,
  args: { paidPreviewId: string }
): Promise<MadeDocument | SkippedInvoice | null> {
  // No look at the switch: a purchase that has a Receipt Voucher keeps the new documents for its whole life, also
  // when the switch is turned off later. One without a voucher returns null just below.
  const preview = await tx.paidPreview.findUniqueOrThrow({
    where: { id: args.paidPreviewId },
    select: {
      fee: true,
      expiresAt: true,
      orderSessionId: true,
      snapSacCode: true,
      snapGstRateBps: true,
      receiptDocumentId: true,
      orderSession: {
        select: { childName: true, comic: { select: { title: true } } },
      },
    },
  });
  if (!preview.receiptDocumentId || !preview.expiresAt) return null;
  // The same row lock a Refund Voucher takes (after the purchase row, which the caller has just written), so a
  // Refund Voucher and a lapse wait for each other and only one of the two documents is made.
  await tx.$queryRaw`SELECT "id" FROM "billing_documents" WHERE "id" = ${preview.receiptDocumentId} FOR UPDATE`;
  const receipt = await tx.billingDocument.findUnique({
    where: { id: preview.receiptDocumentId },
  });
  if (!receipt) return null;
  const refundVoucher = await tx.billingDocument.findFirst({
    where: { docType: "RFV", linkedDocumentId: receipt.id, status: "ISSUED" },
    select: { serial: true },
  });
  if (refundVoucher) {
    return { skipped: "refund_voucher", refundSerial: refundVoucher.serial };
  }

  const split = splitInclusiveTax(
    preview.fee.toFixed(2),
    receipt.stateCode,
    preview.snapGstRateBps ?? LAPSED_FEE_GST_RATE_BPS
  );
  const bookName = preview.orderSession.comic.title;
  const sac = preview.snapSacCode ?? LAPSED_FEE_SAC_CODE;

  const { document, created } = await issueDocumentInTx(tx, {
    docType: "INV",
    // The day the offer ended, not the day the sweep happened to run.
    issueDate: preview.expiresAt,
    links: {
      paidPreviewId: args.paidPreviewId,
      orderSessionId: preview.orderSessionId,
      razorpayPaymentId: receipt.razorpayPaymentId ?? undefined,
      linkedDocumentId: receipt.id,
    },
    amounts: {
      basePrice: split.taxable,
      taxableValue: split.taxable,
      cgst: split.cgst,
      sgst: split.sgst,
      igst: split.igst,
      roundOff: split.roundOff,
      grandTotal: split.grandTotal,
    },
    pdf: {
      customer: {
        name: receipt.customerName,
        addressLines: [],
        stateName: receipt.stateName,
        stateCode: receipt.stateCode,
        contact: receipt.contact,
      },
      placeOfSupply: {
        stateName: receipt.stateName,
        stateCode: receipt.stateCode,
      },
      description: bookName,
      hsnOrSac: sac,
      quantity: 1,
      amount: split.taxable,
      grandTotal: split.grandTotal,
      advanceRefSerial: receipt.serial,
      advanceDate: receipt.issueDate,
      ...taxFieldsForPdf(split),
    },
    file: {
      childName: preview.orderSession.childName,
      bookTitles: [bookName],
      sessionString: sessionStringOf(preview.orderSessionId),
    },
  });
  return { id: document.id, created };
}

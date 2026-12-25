// The Bill of Supply of a paid book, in the new numbering (BOS-26-27-00001).
//
// It runs inside the payment-captured transaction, only for the call that flipped the order to PAID, and calls
// the database only. It returns the document, so the caller can draw, store and email it with
// finishBillingDocument once the transaction has committed. It returns null when the new documents do not apply
// (the switch is off and the book was not bought with the advance of a Receipt Voucher, or the book was bought
// with a paid preview that has no Receipt Voucher because it was paid before the switch), and the caller then takes the old bill number as before.
//
// What an issued Bill of Supply does and does not do when the order is cancelled later: nothing deletes it and
// nothing edits it. A cancelled order with a refund keeps its Bill of Supply as issued; the books are put right
// by a Credit Note that the team issues by hand (refundDocuments.service.ts). The order page shows when a
// cancelled order still has a Bill of Supply without a Credit Note, so it is never left unmatched unseen.
//
// The same holds for a wrong place of supply: the state is read from the order's address when the bill is issued
// and an address edit afterwards does not touch the bill. A bill issued with the wrong state is put right by a
// Credit Note and a new bill, by hand.

import type { Prisma } from "../../generated/prisma/client.js";
import { logger } from "../../lib/logger.js";
import { BOOK_HSN_CODE } from "../../config/billing.js";
import { gstStateByName } from "../../config/gstStates.js";
import type { BillingPlace } from "./billingTypes.js";
import { isGstBillingEnabled } from "./billingFlag.js";
import {
  issueDocumentInTx,
  sessionStringOf,
  type IssueDocumentParams,
} from "./billingDocument.service.js";
import {
  loadBillingPdf,
  type BillingPdfFile,
} from "./billingDocumentFile.service.js";
import { moneyToPaise, paiseToMoney } from "./taxMath.js";
import { prisma } from "../../lib/prisma.js";
import type { MadeDocument } from "./previewDocuments.service.js";

/** The name printed when the order has no child name, as on the paid preview documents. */
const childOf = (childName: string | null | undefined) =>
  childName?.trim() || "Your Child";

/**
 * The place of supply of a book: the delivery state typed or picked on the order, matched to its two digit GST
 * code. A text that is not a state we know is kept as written with no code, never turned into another state and
 * never read as Uttar Pradesh. With no text at all the buyer's own state from the Receipt Voucher is used when
 * there is one, otherwise the document says "Not provided".
 */
export function placeOfSupplyOf(
  shippingState: string | null | undefined,
  buyerPlace?: BillingPlace
): BillingPlace {
  const state = gstStateByName(shippingState);
  if (state) return { stateName: state.name, stateCode: state.code };
  const typed = shippingState?.trim();
  if (typed) return { stateName: typed, stateCode: "" };
  return buyerPlace ?? { stateName: "Not provided", stateCode: "" };
}

/**
 * The money of a Bill of Supply, from what the order stored. The customer paid `amount` now plus the advance
 * already paid, so the grand total is their sum; the discount is whatever lies between the book's price and the
 * grand total (a coupon, and the offer above the advance). Whole paise, never floats.
 *
 *   price 1200.00, offer 200, advance 49, paid now 1000  ->  discount 151.00, grand total 1049.00,
 *                                                            less advance 49.00, balance 1000.00
 */
export function billOfSupplyAmounts(args: {
  amount: string;
  listAmount: string | null;
  advance: string;
}) {
  const paid = moneyToPaise(args.amount);
  const advance = moneyToPaise(args.advance);
  const grand = paid + advance;
  // An order made before prices were saved has no list price: the bill then shows what was paid, no discount.
  const list =
    args.listAmount === null
      ? grand
      : Math.max(moneyToPaise(args.listAmount), grand);
  return {
    basePrice: paiseToMoney(list),
    discount: paiseToMoney(list - grand),
    advanceAdjusted: paiseToMoney(advance),
    balancePaid: paiseToMoney(paid),
    grandTotal: paiseToMoney(grand),
  };
}

/** Whether the order was priced with the advance of a paid preview that has a Receipt Voucher. */
async function hasAdvanceVoucher(
  tx: Prisma.TransactionClient,
  orderId: string
): Promise<boolean> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { paidPreviewId: true, previewAdvance: true },
  });
  if (!order?.paidPreviewId || !order.previewAdvance.gt(0)) return false;
  const purchase = await tx.paidPreview.findUnique({
    where: { id: order.paidPreviewId },
    select: { receiptDocumentId: true },
  });
  return !!purchase?.receiptDocumentId;
}

/**
 * Issues the Bill of Supply of an order that has just been flipped to PAID, in the same transaction.
 * Also copies the number, date and book title onto the order, where the rest of the system looks for "this
 * order has a bill".
 */
export async function issueBillOfSupplyInTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  issuedAt: Date,
  /** What the caller already knows of the order's paid preview: null means it has none, so nothing is read for it. */
  paidPreviewId?: string | null
): Promise<MadeDocument | null> {
  // With the switch off only a book bought with the advance of a Receipt Voucher goes on in the new numbering:
  // that voucher is settled by this bill and by nothing else. Any other order takes the old bill.
  if (
    !(await isGstBillingEnabled(tx)) &&
    (paidPreviewId === null || !(await hasAdvanceVoucher(tx, orderId)))
  ) {
    return null;
  }

  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      id: true,
      amount: true,
      listAmount: true,
      previewAdvance: true,
      paidPreviewId: true,
      coverType: true,
      orderSessionId: true,
      razorpayPaymentId: true,
      shippingName: true,
      shippingLine1: true,
      shippingLine2: true,
      shippingCity: true,
      shippingState: true,
      shippingZip: true,
      shippingPhone: true,
      orderSession: {
        select: {
          childName: true,
          userId: true,
          comic: { select: { title: true } },
        },
      },
    },
  });

  // The advance a paid preview already took, and the Receipt Voucher that recorded it.
  const withAdvance = !!order.paidPreviewId && order.previewAdvance.gt(0);
  // Found through the purchase's own voucher id: a fee bought again after a refund has a second voucher.
  const purchase = withAdvance
    ? await tx.paidPreview.findUnique({
        where: { id: order.paidPreviewId! },
        select: { receiptDocumentId: true },
      })
    : null;
  const receipt = purchase?.receiptDocumentId
    ? await tx.billingDocument.findFirst({
        where: { docType: "RV", id: purchase.receiptDocumentId },
      })
    : null;
  // A Refund Voucher means the advance was given back: the credit is gone, as when it is used up. The payment
  // check refuses such a credit before it gets here; this keeps a book from citing an advance that was refunded.
  const refundVoucher = receipt
    ? await tx.billingDocument.findFirst({
        where: { docType: "RFV", linkedDocumentId: receipt.id, status: "ISSUED" },
        select: { serial: true },
      })
    : null;
  if (refundVoucher) {
    logger.error(
      { orderId, receiptDocumentId: receipt?.id, refundSerial: refundVoucher.serial },
      "The advance of this book was refunded by a Refund Voucher, the order keeps the old bill number"
    );
    return null;
  }
  if (withAdvance && !receipt) {
    // The preview was paid before the new documents started: it has no voucher to refer to, so this book keeps
    // the old bill, as the lapsed fee of such a preview keeps its old invoice.
    logger.info(
      { orderId, paidPreviewId: order.paidPreviewId },
      "Paid preview has no receipt voucher, the order keeps the old bill number"
    );
    return null;
  }

  const money = billOfSupplyAmounts({
    amount: order.amount.toFixed(2),
    listAmount: order.listAmount?.toFixed(2) ?? null,
    advance: order.previewAdvance.toFixed(2),
  });
  if (
    order.listAmount &&
    moneyToPaise(order.listAmount.toFixed(2)) < moneyToPaise(money.grandTotal)
  ) {
    logger.warn(
      { orderId },
      "Order list price is below what was paid, the bill shows no discount"
    );
  }

  // A buyer who gave no delivery name is billed under the name of the account.
  const deliveryName = order.shippingName?.trim();
  const accountName =
    !deliveryName && order.orderSession.userId
      ? (
          await tx.user.findUnique({
            where: { id: order.orderSession.userId },
            select: { name: true },
          })
        )?.name
      : null;
  const customerName = deliveryName || accountName?.trim() || "Customer";
  const place = placeOfSupplyOf(
    order.shippingState,
    receipt
      ? { stateName: receipt.stateName, stateCode: receipt.stateCode }
      : undefined
  );
  const kid = childOf(order.orderSession.childName);

  // One Bill of Supply for each use of the advance. A cancelled order can give the credit back for another book,
  // and that second bill then cites the same voucher: it carries no link of its own, because the voucher is
  // already settled by the first, and a second link would be refused by the unique keys of the table.
  const alreadySettled = receipt
    ? await tx.billingDocument.findFirst({
        where: {
          docType: "BOS",
          OR: [
            { linkedDocumentId: receipt.id },
            ...(receipt.paidPreviewId
              ? [{ paidPreviewId: receipt.paidPreviewId }]
              : []),
          ],
        },
        select: { id: true },
      })
    : null;
  if (alreadySettled) {
    logger.warn(
      { orderId, receiptDocumentId: receipt?.id },
      "A returned paid preview credit was used again, the new Bill of Supply cites the same voucher without a link"
    );
  }

  const params: IssueDocumentParams = {
    docType: "BOS",
    issueDate: issuedAt,
    links: {
      orderId,
      orderSessionId: order.orderSessionId,
      razorpayPaymentId: order.razorpayPaymentId ?? undefined,
      ...(receipt &&
        !alreadySettled && {
          paidPreviewId: receipt.paidPreviewId ?? undefined,
          linkedDocumentId: receipt.id,
        }),
    },
    amounts: {
      basePrice: money.basePrice,
      discount: money.discount,
      advanceAdjusted: money.advanceAdjusted,
      balancePaid: money.balancePaid,
      grandTotal: money.grandTotal,
    },
    pdf: {
      customer: {
        name: customerName,
        addressLines: [
          order.shippingLine1,
          order.shippingLine2,
          [order.shippingCity, order.shippingZip].filter(Boolean).join(" - "),
        ].filter((line): line is string => Boolean(line && line.trim())),
        stateName: place.stateName,
        stateCode: place.stateCode,
        contact: order.shippingPhone?.trim() ?? "",
      },
      placeOfSupply: place,
      description: kid,
      hsnOrSac: BOOK_HSN_CODE,
      quantity: 1,
      amount: money.basePrice,
      discount: money.discount,
      grandTotal: money.grandTotal,
      ...(receipt && {
        advanceRefSerial: receipt.serial,
        lessAdvance: money.advanceAdjusted,
        balancePayable: money.balancePaid,
      }),
    },
    file: {
      childName: order.orderSession.childName,
      coverType: order.coverType,
      bookTitles: [order.orderSession.comic.title],
      sessionString: sessionStringOf(order.orderSessionId),
    },
  };

  const { document, created } = await issueDocumentInTx(tx, params);
  if (created) {
    await tx.order.update({
      where: { id: orderId },
      data: {
        billNumber: document.serial,
        billIssuedAt: issuedAt,
        billBookTitle: order.orderSession.comic.title,
      },
    });
  }
  return { id: document.id, created };
}

/**
 * The stored Bill of Supply of an order in the new numbering, ready to send, or null when the order has none
 * (it was paid before the switch and keeps the old bill, which the caller draws as before).
 */
export async function loadStoredBillOfSupply(
  orderId: string
): Promise<BillingPdfFile | null> {
  const doc = await prisma.billingDocument.findFirst({
    where: { docType: "BOS", orderId },
    include: { linkedDocument: true },
  });
  return doc ? loadBillingPdf(doc) : null;
}

/** Whether the order's bill is in the new numbering (it has a Bill of Supply document). */
export async function orderHasBillingBill(orderId: string): Promise<boolean> {
  const doc = await prisma.billingDocument.findFirst({
    where: { docType: "BOS", orderId },
    select: { id: true },
  });
  return !!doc;
}

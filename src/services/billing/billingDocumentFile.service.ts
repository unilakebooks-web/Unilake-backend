// The PDF of a stored billing document, for the customer and admin downloads.
//
// A PDF is drawn once and frozen in the private bucket (pdfKey), so a download only reads it back. A file counts as
// stored only when its checksum is on the row: the key is written first, as a claim, while the file is still
// being drawn. Only when a document has no stored file yet (it is being drawn, or its drawing failed and the next
// sweep has not retried it) is the PDF drawn here, from the content frozen on the row when it was issued and never
// from the live order, for this download only: nothing is stored and the row is not touched, so the draw that
// stores the real file is not disturbed. That on-demand copy is logged each time it is used.

import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { logger } from "../../lib/logger.js";
import { downloadFileToBuffer } from "../../lib/r2.js";
import { ConflictError } from "../../utils/errors.js";
import { SELLER_STATE_CODE } from "../../config/billing.js";
import { thawInput } from "./billingDocument.service.js";
import type { BillingPdfInput } from "./billingTypes.js";

type Db = Prisma.TransactionClient | typeof prisma;

type DocumentRow = Prisma.BillingDocumentGetPayload<{
  include: { linkedDocument: true };
}>;

export type BillingPdfFile = {
  bytes: Uint8Array;
  fileName: string;
  /** "stored" is the frozen file; "rendered" is the on-demand copy of a document with no stored file. */
  source: "stored" | "rendered";
};

const two = (value: Prisma.Decimal) => value.toFixed(2);

/** The download name: the stored name, or the serial alone when none was saved. */
export function billingDownloadName(doc: {
  serial: string;
  pdfFilename: string | null;
}): string {
  return doc.pdfFilename ?? `${doc.serial}.pdf`;
}

async function sessionContext(doc: DocumentRow, db: Db) {
  if (doc.orderId) {
    const order = await db.order.findUnique({
      where: { id: doc.orderId },
      select: {
        shippingLine1: true,
        shippingLine2: true,
        shippingCity: true,
        shippingZip: true,
        orderSession: {
          select: { childName: true, comic: { select: { title: true } } },
        },
      },
    });
    if (order) {
      return {
        childName: order.orderSession.childName ?? doc.customerName,
        bookTitle: order.orderSession.comic.title,
        addressLines: [
          order.shippingLine1,
          order.shippingLine2,
          [order.shippingCity, order.shippingZip].filter(Boolean).join(" - "),
        ].filter((line): line is string => Boolean(line && line.trim())),
      };
    }
  }
  if (doc.paidPreviewId) {
    const preview = await db.paidPreview.findUnique({
      where: { id: doc.paidPreviewId },
      select: {
        expiresAt: true,
        orderSession: {
          select: { childName: true, comic: { select: { title: true } } },
        },
      },
    });
    if (preview) {
      return {
        childName: preview.orderSession.childName ?? doc.customerName,
        bookTitle: preview.orderSession.comic.title,
        addressLines: [] as string[],
        expiresAt: preview.expiresAt,
      };
    }
  }
  return null;
}

/**
 * The renderer's input for a stored row, for the on-demand copy. Throws a ConflictError ("not ready") when the
 * row alone cannot say what to print (a Tax Invoice or voucher whose Receipt Voucher is not linked, or a
 * session that no longer exists): a wrong document is worse than a short wait.
 */
export async function buildPdfInputFromRow(
  doc: DocumentRow,
  db: Db = prisma
): Promise<BillingPdfInput> {
  const context = await sessionContext(doc, db);
  if (!context)
    throw new ConflictError("This document is not ready to download yet");

  // The voucher of the purchase as it stands now (a purchase bought again has a second one), then the first.
  const purchase =
    !doc.linkedDocument && doc.paidPreviewId && doc.docType !== "RV"
      ? await db.paidPreview.findUnique({
          where: { id: doc.paidPreviewId },
          select: { receiptDocumentId: true },
        })
      : null;
  const linked =
    doc.linkedDocument ??
    (purchase?.receiptDocumentId
      ? await db.billingDocument.findFirst({
          where: { docType: "RV", id: purchase.receiptDocumentId },
        })
      : null) ??
    (doc.paidPreviewId && doc.docType !== "RV"
      ? await db.billingDocument.findFirst({
          where: { docType: "RV", paidPreviewId: doc.paidPreviewId },
        })
      : null);

  const base = {
    docType: doc.docType,
    serial: doc.serial,
    issueDate: doc.issueDate,
    customer: {
      name: doc.customerName,
      addressLines: context.addressLines,
      stateName: doc.stateName,
      stateCode: doc.stateCode,
      contact: doc.contact,
    },
    placeOfSupply: { stateName: doc.stateName, stateCode: doc.stateCode },
    hsnOrSac: doc.hsnSac,
    quantity: 1,
    grandTotal: two(doc.grandTotal),
  };

  switch (doc.docType) {
    case "BOS": {
      const input: BillingPdfInput = {
        ...base,
        description: context.childName,
        rate: two(doc.basePrice),
        amount: two(doc.basePrice),
        discount: two(doc.discount),
      };
      if (doc.advanceAdjusted.gt(0)) {
        if (!linked)
          throw new ConflictError("This document is not ready to download yet");
        input.advanceRefSerial = linked.serial;
        input.lessAdvance = two(doc.advanceAdjusted);
        input.balancePayable = two(doc.balancePaid);
      }
      return input;
    }
    case "RV": {
      const offerValidTill = "expiresAt" in context ? context.expiresAt : null;
      if (!offerValidTill)
        throw new ConflictError("This document is not ready to download yet");
      return {
        ...base,
        description: context.childName,
        amount: two(doc.grandTotal),
        offerValidTill,
        ...(doc.razorpayPaymentId && { paymentRef: doc.razorpayPaymentId }),
      };
    }
    case "INV": {
      if (!linked)
        throw new ConflictError("This document is not ready to download yet");
      const intra = doc.stateCode === SELLER_STATE_CODE;
      return {
        ...base,
        description: context.bookTitle,
        amount: two(doc.taxableValue),
        advanceRefSerial: linked.serial,
        advanceDate: linked.issueDate,
        taxableValue: two(doc.taxableValue),
        ...(intra
          ? { cgst: two(doc.cgst), sgst: two(doc.sgst) }
          : { igst: two(doc.igst) }),
        roundOff: two(doc.roundOff),
      };
    }
    case "RFV":
    case "CN": {
      if (!linked)
        throw new ConflictError("This document is not ready to download yet");
      return {
        ...base,
        description: context.childName,
        // A Credit Note prints the whole bill it refers to, and the refund below it (which may be less).
        ...(doc.docType === "CN" && { rate: two(linked.grandTotal) }),
        amount: two(
          doc.docType === "CN" ? linked.grandTotal : doc.grandTotal
        ),
        originalSerial: linked.serial,
        originalDate: linked.issueDate,
        refundAmount: two(doc.grandTotal),
        ...(doc.razorpayRefundId && { paymentRef: doc.razorpayRefundId }),
      };
    }
  }
}

/** The bytes to send for a document the caller may already see. */
export async function loadBillingPdf(
  doc: DocumentRow,
  db: Db = prisma
): Promise<BillingPdfFile> {
  const fileName = billingDownloadName(doc);
  if (doc.pdfKey && doc.pdfSha256) {
    let bytes: Buffer;
    try {
      bytes = await downloadFileToBuffer("private", doc.pdfKey);
    } catch (error) {
      // The row says a file exists. It is never redrawn in its place: a frozen document must stay as issued.
      logger.error(
        {
          event: "billing_pdf_unreadable",
          documentId: doc.id,
          serial: doc.serial,
          err: error,
        },
        "Stored billing PDF could not be read"
      );
      throw new ConflictError(
        "This document cannot be downloaded right now. Please try again shortly."
      );
    }
    return { bytes, fileName, source: "stored" };
  }

  logger.warn(
    {
      event: "billing_pdf_rendered_on_demand",
      documentId: doc.id,
      serial: doc.serial,
    },
    "Billing document has no stored PDF yet; drew it for this download only"
  );
  const input = doc.pdfInput
    ? thawInput(doc.pdfInput)
    : await buildPdfInputFromRow(doc, db);
  // Loaded here, not when the server starts: the PDF code and its font libraries take long to load.
  const { renderBillingPdf } = await import("./pdf/renderBillingPdf.js");
  const bytes = await renderBillingPdf(input);
  return { bytes, fileName, source: "rendered" };
}

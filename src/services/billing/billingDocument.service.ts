// Issues, draws, stores and emails the GST billing documents (Bill of Supply, Receipt Voucher, Tax Invoice,
// Refund Voucher, Credit Note).
//
//   1. issueDocumentInTx   inside the caller's transaction: takes the serial and inserts the row, with
//                          everything the PDF prints frozen on it. Calls the database only (no Redis, no R2).
//   2. renderAndStoreDocument  after the commit: draws the PDF from the frozen row and uploads it ONCE to the
//                          private bucket. A stored file is never drawn or uploaded again.
//   3. emailDocument       after the file is stored: claims the send, attaches the stored file.
//
// A failure after the commit never loses the row. finishBillingDocument runs 2 and 3 and never throws, and the
// scheduled sweep (settleBillingDocuments) picks up whatever a failure left behind.

import { createHash } from "node:crypto";
import type { BillingDocument, Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { logger } from "../../lib/logger.js";
import { downloadFileToBuffer, uploadFile } from "../../lib/r2.js";
import {
  BILLING_EMAIL_RETRY_DAYS,
  BILLING_PDF_PREFIX,
  BILLING_RENDER_GRACE_MS,
  BILLING_STALE_CLAIM_MS,
  BILLING_SWEEP_BATCH,
} from "../../config/billing.js";
import { DAY_MS } from "../../config/reminders.js";
import { notifyBillingDocument } from "../notification.service.js";
import type { BillingDocType, BillingPdfInput } from "./billingTypes.js";
import { buildBillingFilename, type BillingCoverType } from "./filenames.js";
import { fyLabel } from "./fyLabel.js";
import { issueSerial } from "./issueSerial.js";
import { recordRazorpayFee } from "./razorpayFee.service.js";

/** What the caller gives for a new document. The serial, the issue date and the type are added here. */
export type IssueDocumentParams = {
  docType: BillingDocType;
  /** The instant of issue. The serial's financial year and the India date are taken from it. */
  issueDate: Date;
  /** Ties the document to what it is for. At least one of these is needed for the document to be idempotent. */
  links: {
    orderId?: string;
    paidPreviewId?: string;
    orderSessionId?: string;
    razorpayPaymentId?: string;
    razorpayRefundId?: string;
    linkedDocumentId?: string;
  };
  buyerGstin?: string;
  /** Money as decimal strings with two decimals. Left out means 0.00. */
  amounts: {
    basePrice: string;
    discount?: string;
    advanceAdjusted?: string;
    balancePaid?: string;
    taxableValue?: string;
    cgst?: string;
    sgst?: string;
    igst?: string;
    roundOff?: string;
    grandTotal: string;
  };
  /** Everything the PDF prints except the three fields set here. Frozen on the row. */
  pdf: Omit<BillingPdfInput, "docType" | "serial" | "issueDate">;
  /** The parts of the file name that are not on the row. */
  file: {
    childName: string | null | undefined;
    coverType?: BillingCoverType;
    bookTitles: readonly string[];
    sessionString: string | null | undefined;
  };
};

export type IssuedDocument = { document: BillingDocument; created: boolean };

/** The "session string" of a file name: the first eight characters of the book's session id. */
export const sessionStringOf = (sessionId: string): string =>
  sessionId.slice(0, 8);

const DATE_FIELDS = [
  "issueDate",
  "offerValidTill",
  "advanceDate",
  "originalDate",
] as const;

/** The input as stored on the row: dates become text. */
function freezeInput(input: BillingPdfInput): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue;
}

/** The input read back from the row: the dates are dates again. */
export function thawInput(stored: unknown): BillingPdfInput {
  const input = { ...(stored as Record<string, unknown>) };
  for (const field of DATE_FIELDS) {
    if (typeof input[field] === "string") {
      input[field] = new Date(input[field] as string);
    }
  }
  return input as unknown as BillingPdfInput;
}

/** The key of a document's file in the private bucket. Holds no name of a person. */
export function pdfKeyOf(
  doc: Pick<BillingDocument, "docType" | "financialYear" | "serial">
): string {
  return `${BILLING_PDF_PREFIX}/${fyLabel(doc.financialYear)}/${doc.docType}/${doc.serial}.pdf`;
}

/**
 * Takes the next serial and inserts the document. Call it ONLY inside the transaction of the event that causes
 * the document, so a rolled back event leaves no document and takes no number.
 *
 * Safe to ask twice: when the document for this purchase, order, payment or original already exists, that
 * document is returned (created: false) and no serial is taken. Two calls racing at the same instant are
 * stopped by the unique keys of the table: the second insert fails and its transaction rolls back whole, so no
 * number is burnt either. Callers hold the status guard of their own event for that case.
 */
export async function issueDocumentInTx(
  tx: Prisma.TransactionClient,
  params: IssueDocumentParams
): Promise<IssuedDocument> {
  const { links } = params;
  const keys: Prisma.BillingDocumentWhereInput[] = [];
  if (links.paidPreviewId) keys.push({ paidPreviewId: links.paidPreviewId });
  if (links.orderId) keys.push({ orderId: links.orderId });
  if (links.razorpayPaymentId) {
    keys.push({ razorpayPaymentId: links.razorpayPaymentId });
  }
  if (links.linkedDocumentId) {
    keys.push({ linkedDocumentId: links.linkedDocumentId });
  }
  if (keys.length === 0) {
    throw new RangeError("A billing document needs something to be tied to");
  }

  const existing = await tx.billingDocument.findFirst({
    where: { docType: params.docType, OR: keys },
  });
  if (existing) return { document: existing, created: false };

  const issued = await issueSerial(tx, params.docType, params.issueDate);
  const input: BillingPdfInput = {
    ...params.pdf,
    docType: params.docType,
    serial: issued.serial,
    issueDate: params.issueDate,
  };
  const filename = buildBillingFilename({
    docType: params.docType,
    serial: issued.serial,
    childName: params.file.childName,
    coverType: params.file.coverType ?? "SOFTCOVER",
    bookTitles: params.file.bookTitles,
    sessionString: params.file.sessionString,
  });
  const { amounts } = params;

  const document = await tx.billingDocument.create({
    data: {
      docType: params.docType,
      serial: issued.serial,
      financialYear: issued.financialYear,
      seq: issued.seq,
      issueDate: params.issueDate,
      issueDateIst: issued.issueDateIst,
      linkedDocumentId: links.linkedDocumentId,
      orderId: links.orderId,
      paidPreviewId: links.paidPreviewId,
      orderSessionId: links.orderSessionId,
      razorpayPaymentId: links.razorpayPaymentId,
      razorpayRefundId: links.razorpayRefundId,
      customerName: input.customer.name,
      contact: input.customer.contact,
      stateName: input.placeOfSupply.stateName,
      stateCode: input.placeOfSupply.stateCode,
      buyerGstin: params.buyerGstin,
      hsnSac: input.hsnOrSac,
      basePrice: amounts.basePrice,
      discount: amounts.discount ?? "0.00",
      advanceAdjusted: amounts.advanceAdjusted ?? "0.00",
      balancePaid: amounts.balancePaid ?? "0.00",
      taxableValue: amounts.taxableValue ?? "0.00",
      cgst: amounts.cgst ?? "0.00",
      sgst: amounts.sgst ?? "0.00",
      igst: amounts.igst ?? "0.00",
      roundOff: amounts.roundOff ?? "0.00",
      grandTotal: amounts.grandTotal,
      pdfFilename: filename,
      pdfInput: freezeInput(input),
    },
  });
  return { document, created: true };
}

export type StoreResult = "stored" | "already_stored" | "busy" | "failed";

// The table has no column for the time a draw was claimed and its guard locks any new one, so the claim carries
// its own time: while a document is being drawn its pdfKey reads "<key>#claimed:<epoch ms>", and the finished
// row holds the plain key. The stale test below measures from that time, not from when the row was made.
const CLAIM_MARK = "#claimed:";

const claimValue = (key: string, now: Date) =>
  `${key}${CLAIM_MARK}${now.getTime()}`;

/** When the draw of a claimed row began: the time in the claim, or for an older plain claim the row's age. */
export function claimedAtOf(doc: Pick<BillingDocument, "pdfKey" | "createdAt">) {
  const at = Number(doc.pdfKey?.split(CLAIM_MARK)[1]);
  return Number.isFinite(at) && at > 0 ? new Date(at) : doc.createdAt;
}

/**
 * Draws the document from its frozen row and uploads it once. The first caller claims the row by writing the
 * key; a second caller finds it claimed and leaves. The checksum is written last, and a row with a checksum is
 * never drawn again. A failure gives the claim back so the next sweep tick tries again.
 */
export async function renderAndStoreDocument(
  documentId: string
): Promise<StoreResult> {
  const doc = await prisma.billingDocument.findUnique({
    where: { id: documentId },
  });
  if (!doc) return "failed";
  if (doc.pdfSha256) return "already_stored";
  if (!doc.pdfInput) {
    logger.error(
      { documentId, serial: doc.serial },
      "Billing document has no frozen content to draw"
    );
    return "failed";
  }
  const key = pdfKeyOf(doc);
  const claimedAt = new Date();
  const claimed = claimValue(key, claimedAt);
  const claim = await prisma.billingDocument.updateMany({
    where: { id: documentId, pdfKey: null, pdfSha256: null },
    data: { pdfKey: claimed },
  });
  if (claim.count !== 1) return "busy";

  try {
    // The PDF code and its font libraries take long to load, so they are loaded at the first document, not when the
    // server starts. Inside the try, so a failed load gives the claim back like a failed draw.
    const { renderBillingPdf } = await import("./pdf/renderBillingPdf.js");
    const bytes = Buffer.from(await renderBillingPdf(thawInput(doc.pdfInput)));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    // A draw that took so long that the sweep may already have given its claim back must not put its bytes in the
    // place of the next holder's: the file is uploaded only while the claim is still this call's own and young
    // enough that the sweep cannot take it before the upload is done. A holder that lost the claim leaves.
    const holder = await prisma.billingDocument.findUnique({
      where: { id: documentId },
      select: { pdfKey: true, pdfSha256: true },
    });
    if (
      holder?.pdfKey !== claimed ||
      holder.pdfSha256 !== null ||
      Date.now() - claimedAt.getTime() > BILLING_STALE_CLAIM_MS / 2
    ) {
      logger.warn(
        { documentId, serial: doc.serial },
        "Billing document claim was lost while it was drawn, its file is not uploaded"
      );
      return "busy";
    }
    await uploadFile("private", key, bytes, "application/pdf");
    const done = await prisma.billingDocument.updateMany({
      where: { id: documentId, pdfKey: claimed, pdfSha256: null },
      data: { pdfKey: key, pdfSha256: sha256 },
    });
    if (done.count !== 1) {
      logger.error(
        { documentId, serial: doc.serial },
        "Billing document file was uploaded but the row changed meanwhile"
      );
      return "failed";
    }
    return "stored";
  } catch (err) {
    logger.error(
      { err, documentId, serial: doc.serial },
      "Could not draw or store a billing document, the sweep will try again"
    );
    // Only this call's own claim is given back: a claim another sweep took after this one went stale stays.
    await prisma.billingDocument
      .updateMany({
        where: { id: documentId, pdfKey: claimed, pdfSha256: null },
        data: { pdfKey: null },
      })
      .catch(() => undefined);
    return "failed";
  }
}

/**
 * Emails the stored file once. The send is claimed first, so two callers send one mail; a failed send gives the
 * claim back. False when nothing was sent now.
 */
export async function emailDocument(documentId: string): Promise<boolean> {
  const doc = await prisma.billingDocument.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      serial: true,
      pdfKey: true,
      pdfSha256: true,
      emailedAt: true,
    },
  });
  if (!doc?.pdfKey || !doc.pdfSha256 || doc.emailedAt) return false;
  const claim = await prisma.billingDocument.updateMany({
    where: { id: documentId, emailedAt: null },
    data: { emailedAt: new Date() },
  });
  if (claim.count !== 1) return false;
  try {
    const bytes = await downloadFileToBuffer("private", doc.pdfKey);
    if (createHash("sha256").update(bytes).digest("hex") !== doc.pdfSha256) {
      throw new Error("Stored file does not match its checksum");
    }
    const result = await notifyBillingDocument(documentId, bytes);
    if (!result.sent && result.reason === "no_recipient_email") {
      // Nobody to send to: the claim stays, so this is said once and not tried again every tick for a week.
      logger.warn(
        { event: "billing_email_skipped_no_recipient", documentId, serial: doc.serial },
        "Billing document has no email address, it is not emailed"
      );
      return false;
    }
    if (!result.sent) throw new Error(result.reason ?? "not sent");
    return true;
  } catch (err) {
    logger.warn(
      { err, documentId, serial: doc.serial },
      "Billing document email not sent, will retry"
    );
    await prisma.billingDocument
      .updateMany({ where: { id: documentId }, data: { emailedAt: null } })
      .catch(() => undefined);
    return false;
  }
}

/** Draws, stores and emails one new document. Never throws: the payment that caused it is already safe. */
export async function finishBillingDocument(documentId: string): Promise<void> {
  try {
    const stored = await renderAndStoreDocument(documentId);
    if (stored === "stored" || stored === "already_stored") {
      await emailDocument(documentId);
    }
    // Razorpay's fee on the payment, for the month's report. Last, so it can never hold up the file or the mail.
    await recordRazorpayFee(documentId);
  } catch (err) {
    logger.error({ err, documentId }, "Finishing a billing document failed");
  }
}

/**
 * The scheduled tick: gives a lost claim back, draws documents that were never stored and emails stored ones
 * that were never sent. Returns how many documents it finished.
 */
export async function settleBillingDocuments(
  now = new Date(),
  /** Only for tests that run with a made up clock: the documents to look at, every other row is left alone. */
  onlyDocumentIds?: string[]
): Promise<number> {
  const only = onlyDocumentIds ? { id: { in: onlyDocumentIds } } : {};
  // A claim older than the limit, counted from when it was made, is taken as lost. Each is given back only while
  // it still reads as it was seen, so a draw that finished or was claimed again meanwhile is not disturbed.
  const claims = await prisma.billingDocument.findMany({
    where: { pdfSha256: null, pdfKey: { not: null }, ...only },
    select: { id: true, pdfKey: true, createdAt: true },
    orderBy: { createdAt: "asc" },
    take: BILLING_SWEEP_BATCH,
  });
  for (const claim of claims) {
    if (now.getTime() - claimedAtOf(claim).getTime() > BILLING_STALE_CLAIM_MS) {
      await prisma.billingDocument.updateMany({
        where: { id: claim.id, pdfKey: claim.pdfKey, pdfSha256: null },
        data: { pdfKey: null },
      });
    }
  }
  let finished = 0;

  const unstored = await prisma.billingDocument.findMany({
    where: {
      pdfSha256: null,
      pdfKey: null,
      createdAt: { lt: new Date(now.getTime() - BILLING_RENDER_GRACE_MS) },
      ...only,
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: BILLING_SWEEP_BATCH,
  });
  for (const { id } of unstored) {
    if ((await renderAndStoreDocument(id)) === "stored") finished += 1;
  }

  const unsent = await prisma.billingDocument.findMany({
    where: {
      pdfSha256: { not: null },
      emailedAt: null,
      status: "ISSUED",
      createdAt: {
        gt: new Date(now.getTime() - BILLING_EMAIL_RETRY_DAYS * DAY_MS),
      },
      ...only,
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: BILLING_SWEEP_BATCH,
  });
  for (const { id } of unsent) {
    if (await emailDocument(id)) finished += 1;
  }
  return finished;
}

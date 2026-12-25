// Reading billing documents (Bills of Supply, Receipt Vouchers, Tax Invoices, Refund Vouchers, Credit Notes) for
// the customer's own list, the admin's search and list, and the one write an admin has: marking a document
// cancelled. Documents are issued by the payment flows; nothing here creates one, changes an amount or deletes
// a row. A cancelled document keeps its serial and its row for good.
//
// The customer sees only issued documents of their own orders and paid previews. Whether a document is theirs
// is decided from the order's session or the paid preview, because the document row itself carries no user.

import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { logger } from "../../lib/logger.js";
import { ConflictError, NotFoundError } from "../../utils/errors.js";
import { voucherRefundNote } from "../../utils/paidPreview.js";
import { billingDownloadName } from "./billingDocumentFile.service.js";

// Every function takes the database client last, so a test can run one inside a transaction it rolls back
// (billing_documents rows can never be deleted).
type Db = Prisma.TransactionClient | typeof prisma;

const ISSUED = "ISSUED" as const;

/** A transaction on a real client, or the transaction the caller is already in. */
function inTransaction<T>(
  db: Db,
  work: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  return "$transaction" in db ? db.$transaction(work) : work(db);
}

const two = (value: Prisma.Decimal) => value.toFixed(2);
const dayText = (date: Date) => date.toISOString().slice(0, 10);

type DocWithLink = Prisma.BillingDocumentGetPayload<{
  include: { linkedDocument: { select: { serial: true } } };
}>;

// -- Customer ----------------------------------------------------------------------------------------------------

/** What a customer is shown of a document: no payment ids, no fees, no storage key. */
export function customerDocumentOut(doc: DocWithLink) {
  return {
    id: doc.id,
    docType: doc.docType,
    serial: doc.serial,
    issuedAt: doc.issueDate,
    issueDateIst: dayText(doc.issueDateIst),
    grandTotal: two(doc.grandTotal),
    linkedSerial: doc.linkedDocument?.serial ?? null,
    fileName: billingDownloadName(doc),
  };
}

/**
 * The signed-in customer's documents, grouped: one group for each paid preview (its Receipt Voucher, Tax
 * Invoice, Refund Voucher) and one for each order (its Bill of Supply, Credit Note, Refund Voucher). A document
 * that carries an order id belongs to the order group.
 */
export async function listCustomerBillingDocuments(
  userId: string,
  db: Db = prisma
) {
  const [previews, orders] = await Promise.all([
    db.paidPreview.findMany({
      where: { userId },
      select: {
        id: true,
        orderSessionId: true,
        receiptDocumentId: true,
        orderSession: {
          select: { childName: true, comic: { select: { title: true } } },
        },
      },
    }),
    db.order.findMany({
      where: { orderSession: { userId } },
      select: {
        id: true,
        orderSession: {
          select: { childName: true, comic: { select: { title: true } } },
        },
      },
    }),
  ]);
  if (previews.length === 0 && orders.length === 0) {
    return { paidPreviews: [], orders: [] };
  }

  const docs = await db.billingDocument.findMany({
    where: {
      status: ISSUED,
      OR: [
        { orderId: { in: orders.map((o) => o.id) } },
        { paidPreviewId: { in: previews.map((p) => p.id) } },
        // The voucher of a fee bought again after a refund carries no purchase id.
        { id: { in: previews.flatMap((p) => p.receiptDocumentId ?? []) } },
        // Every voucher of a purchase bought again more than once, and the Refund Vouchers against them, through
        // the book they were made for.
        {
          docType: { in: ["RV", "RFV"] },
          paidPreviewId: null,
          orderSessionId: { in: previews.map((p) => p.orderSessionId) },
        },
      ],
    },
    orderBy: [{ issueDate: "asc" }, { seq: "asc" }],
    include: { linkedDocument: { select: { serial: true } } },
  });

  const orderIds = new Set(orders.map((o) => o.id));
  const previewOfReceipt = new Map(
    previews.flatMap((p) =>
      p.receiptDocumentId ? [[p.receiptDocumentId, p.id] as const] : []
    )
  );
  const previewOfSession = new Map(
    previews.map((p) => [p.orderSessionId, p.id] as const)
  );
  const group = (
    rows: { id: string; orderSession: (typeof previews)[number]["orderSession"] }[],
    belongs: (doc: DocWithLink, id: string) => boolean
  ) =>
    rows
      .map((row) => ({
        id: row.id,
        childName: row.orderSession.childName,
        bookTitle: row.orderSession.comic.title,
        documents: docs
          .filter((d) => belongs(d, row.id))
          .map(customerDocumentOut),
      }))
      .filter((g) => g.documents.length > 0);

  return {
    paidPreviews: group(
      previews,
      (doc, id) =>
        !(doc.orderId && orderIds.has(doc.orderId)) &&
        (doc.paidPreviewId ??
          previewOfReceipt.get(doc.id) ??
          ((doc.docType === "RV" || doc.docType === "RFV") && doc.orderSessionId
            ? previewOfSession.get(doc.orderSessionId)
            : undefined)) === id
    ).map(({ id, ...rest }) => ({ paidPreviewId: id, ...rest })),
    orders: group(orders, (doc, id) => doc.orderId === id).map(
      ({ id, ...rest }) => ({ orderId: id, ...rest })
    ),
  };
}

/**
 * One issued document of the customer, for the download. A document that does not exist, is cancelled or
 * belongs to someone else all answer the same "not found", so a serial cannot be probed.
 */
export async function getCustomerBillingDocument(
  id: string,
  userId: string,
  db: Db = prisma
) {
  const doc = await db.billingDocument.findUnique({
    where: { id },
    include: { linkedDocument: true },
  });
  if (!doc || doc.status !== ISSUED)
    throw new NotFoundError("Document not found");

  let owned = false;
  if (doc.orderId) {
    const order = await db.order.findUnique({
      where: { id: doc.orderId },
      select: { orderSession: { select: { userId: true } } },
    });
    owned = order?.orderSession.userId === userId;
  }
  if (!owned && doc.paidPreviewId) {
    const preview = await db.paidPreview.findUnique({
      where: { id: doc.paidPreviewId },
      select: { userId: true },
    });
    owned = preview?.userId === userId;
  }
  if (!owned && doc.docType === "RV") {
    const preview = await db.paidPreview.findFirst({
      where: { receiptDocumentId: doc.id },
      select: { userId: true },
    });
    owned = preview?.userId === userId;
  }
  // An earlier voucher of a purchase bought again, and a Refund Voucher against such a voucher, carry no purchase
  // id: they belong to whoever owns the purchase of the book they were made for.
  if (
    !owned &&
    !doc.paidPreviewId &&
    (doc.docType === "RV" || doc.docType === "RFV") &&
    doc.orderSessionId
  ) {
    const preview = await db.paidPreview.findUnique({
      where: { orderSessionId: doc.orderSessionId },
      select: { userId: true },
    });
    owned = preview?.userId === userId;
  }
  if (!owned) throw new NotFoundError("Document not found");
  return doc;
}

// -- Admin -----------------------------------------------------------------------------------------------------------

type DocForAdmin = Prisma.BillingDocumentGetPayload<{
  include: { linkedDocument: { select: { serial: true } } };
}>;

type Cancellation = {
  reason: string;
  cancelledAt: Date;
  cancelledById: string | null;
};

export function adminDocumentOut(
  doc: DocForAdmin,
  cancellation: Cancellation | null
) {
  return {
    id: doc.id,
    docType: doc.docType,
    serial: doc.serial,
    financialYear: doc.financialYear,
    status: doc.status,
    issuedAt: doc.issueDate,
    issueDateIst: dayText(doc.issueDateIst),
    linkedDocumentId: doc.linkedDocumentId,
    linkedSerial: doc.linkedDocument?.serial ?? null,
    orderId: doc.orderId,
    paidPreviewId: doc.paidPreviewId,
    razorpayPaymentId: doc.razorpayPaymentId,
    razorpayRefundId: doc.razorpayRefundId,
    customerName: doc.customerName,
    contact: doc.contact,
    stateName: doc.stateName,
    stateCode: doc.stateCode,
    buyerGstin: doc.buyerGstin,
    hsnSac: doc.hsnSac,
    basePrice: two(doc.basePrice),
    discount: two(doc.discount),
    advanceAdjusted: two(doc.advanceAdjusted),
    balancePaid: two(doc.balancePaid),
    taxableValue: two(doc.taxableValue),
    cgst: two(doc.cgst),
    sgst: two(doc.sgst),
    igst: two(doc.igst),
    roundOff: two(doc.roundOff),
    grandTotal: two(doc.grandTotal),
    razorpayFee: doc.razorpayFee ? two(doc.razorpayFee) : null,
    razorpayFeeGst: doc.razorpayFeeGst ? two(doc.razorpayFeeGst) : null,
    fileName: billingDownloadName(doc),
    hasStoredPdf: doc.pdfSha256 !== null,
    emailedAt: doc.emailedAt,
    cancellation: cancellation
      ? {
          reason: cancellation.reason,
          cancelledAt: cancellation.cancelledAt,
          cancelledById: cancellation.cancelledById,
        }
      : null,
  };
}

async function withCancellations(docs: DocForAdmin[], db: Db) {
  const cancelledIds = docs
    .filter((d) => d.status === "CANCELLED")
    .map((d) => d.id);
  const rows = cancelledIds.length
    ? await db.billingDocumentCancellation.findMany({
        where: { documentId: { in: cancelledIds } },
      })
    : [];
  const byId = new Map(rows.map((r) => [r.documentId, r]));
  return docs.map((doc) => adminDocumentOut(doc, byId.get(doc.id) ?? null));
}

export type AdminDocumentFilter = {
  docType?: "BOS" | "RV" | "INV" | "RFV" | "CN";
  financialYear?: number;
  status?: "ISSUED" | "CANCELLED";
  q?: string;
  orderId?: string;
  paidPreviewId?: string;
  /** India calendar days, both included. */
  from?: string;
  to?: string;
};

export function adminDocumentWhere(
  filter: AdminDocumentFilter
): Prisma.BillingDocumentWhereInput {
  const and: Prisma.BillingDocumentWhereInput[] = [];
  if (filter.docType) and.push({ docType: filter.docType });
  if (filter.financialYear !== undefined)
    and.push({ financialYear: filter.financialYear });
  if (filter.status) and.push({ status: filter.status });
  if (filter.orderId) and.push({ orderId: filter.orderId });
  if (filter.paidPreviewId) and.push({ paidPreviewId: filter.paidPreviewId });
  if (filter.from)
    and.push({
      issueDateIst: { gte: new Date(`${filter.from}T00:00:00.000Z`) },
    });
  if (filter.to)
    and.push({ issueDateIst: { lte: new Date(`${filter.to}T00:00:00.000Z`) } });
  if (filter.q) {
    // One box for the serial, the customer, the phone or email, a Razorpay id, or the start of an order id.
    and.push({
      OR: [
        { serial: { contains: filter.q, mode: "insensitive" } },
        { customerName: { contains: filter.q, mode: "insensitive" } },
        { contact: { contains: filter.q, mode: "insensitive" } },
        { razorpayPaymentId: { contains: filter.q } },
        { razorpayRefundId: { contains: filter.q } },
        { orderId: { startsWith: filter.q.toLowerCase() } },
        { paidPreviewId: { startsWith: filter.q.toLowerCase() } },
      ],
    });
  }
  return and.length ? { AND: and } : {};
}

export async function listAdminBillingDocuments(
  filter: AdminDocumentFilter,
  paging: { page: number; pageSize: number },
  db: Db = prisma
) {
  const where = adminDocumentWhere(filter);
  const [total, docs] = await Promise.all([
    db.billingDocument.count({ where }),
    db.billingDocument.findMany({
      where,
      orderBy: [{ issueDate: "desc" }, { id: "desc" }],
      skip: (paging.page - 1) * paging.pageSize,
      take: paging.pageSize,
      include: { linkedDocument: { select: { serial: true } } },
    }),
  ]);
  return {
    rows: await withCancellations(docs, db),
    pagination: {
      page: paging.page,
      pageSize: paging.pageSize,
      total,
      totalPages: Math.ceil(total / paging.pageSize),
    },
  };
}

/** Every document of one order: its own, and the Receipt Voucher and Tax Invoice of the paid preview it used. */
export async function listOrderBillingDocuments(
  orderId: string,
  db: Db = prisma
) {
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { id: true, paidPreviewId: true },
  });
  if (!order) throw new NotFoundError("Order not found");
  const purchase = order.paidPreviewId
    ? await db.paidPreview.findUnique({
        where: { id: order.paidPreviewId },
        select: { receiptDocumentId: true, orderSessionId: true },
      })
    : null;
  const docs = await db.billingDocument.findMany({
    where: {
      OR: [
        { orderId },
        ...(order.paidPreviewId
          ? [{ paidPreviewId: order.paidPreviewId }]
          : []),
        // The voucher of a fee bought again after a refund carries no purchase id.
        ...(purchase?.receiptDocumentId
          ? [{ id: purchase.receiptDocumentId }]
          : []),
        // Every voucher of the purchase and the Refund Vouchers against them, through the book they were made for.
        ...(purchase
          ? [
              {
                docType: { in: ["RV", "RFV"] as ("RV" | "RFV")[] },
                paidPreviewId: null,
                orderSessionId: purchase.orderSessionId,
              },
            ]
          : []),
      ],
    },
    orderBy: [{ issueDate: "asc" }, { seq: "asc" }],
    include: { linkedDocument: { select: { serial: true } } },
  });
  return { orderId, documents: await withCancellations(docs, db) };
}

export async function getAdminBillingDocument(id: string, db: Db = prisma) {
  const doc = await db.billingDocument.findUnique({
    where: { id },
    include: { linkedDocument: true },
  });
  if (!doc) throw new NotFoundError("Document not found");
  return doc;
}

/**
 * Marks one document cancelled and records why. The status moves ISSUED to CANCELLED once, guarded by the
 * expected status (two admins pressing the button cancel it once); the reason is saved in the same
 * transaction. The serial stays taken and the row stays: a cancelled document is never deleted or reissued.
 */
export async function cancelBillingDocument(
  id: string,
  reason: string,
  adminUserId: string,
  db: Db = prisma
) {
  const doc = await db.billingDocument.findUnique({
    where: { id },
    select: { id: true, serial: true, docType: true },
  });
  if (!doc) throw new NotFoundError("Document not found");
  // A Refund Voucher that ended an unused paid preview cannot be undone: the purchase would stay refunded.
  if (
    doc.docType === "RFV" &&
    (await db.paidPreviewRefund.findFirst({
      where: { failureReason: voucherRefundNote(doc.serial) },
      select: { id: true },
    }))
  ) {
    throw new ConflictError(
      "This Refund Voucher ended the paid preview and cannot be cancelled"
    );
  }

  const cancellation = await inTransaction(db, async (tx) => {
    const { count } = await tx.billingDocument.updateMany({
      where: { id, status: ISSUED },
      data: { status: "CANCELLED" },
    });
    if (count === 0)
      throw new ConflictError("This document is already cancelled");
    return tx.billingDocumentCancellation.create({
      data: { documentId: id, reason, cancelledById: adminUserId },
    });
  });

  logger.warn(
    {
      event: "billing_document_cancelled",
      documentId: id,
      serial: doc.serial,
      docType: doc.docType,
      adminUserId,
    },
    "Billing document cancelled"
  );
  const fresh = await db.billingDocument.findUniqueOrThrow({
    where: { id },
    include: { linkedDocument: { select: { serial: true } } },
  });
  return adminDocumentOut(fresh, cancellation);
}

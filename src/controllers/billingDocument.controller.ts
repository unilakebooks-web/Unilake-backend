import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { buildAttachmentContentDisposition } from "../utils/pdfFilename.js";
import {
  adminBillingDocumentsQuerySchema,
  billingDocumentParamsSchema,
  orderBillingDocumentsParamsSchema,
  type RefundDocumentBody,
} from "../validators/billingDocument.schema.js";
import {
  cancelBillingDocument,
  getAdminBillingDocument,
  getCustomerBillingDocument,
  listAdminBillingDocuments,
  listCustomerBillingDocuments,
  listOrderBillingDocuments,
} from "../services/billing/billingDocumentRead.service.js";
import { loadBillingPdf } from "../services/billing/billingDocumentFile.service.js";
import {
  issueCreditNote,
  issueRefundVoucher,
} from "../services/billing/refundDocuments.service.js";

// Billing documents: the customer's own list and download, and the admin's list, search, download, cancel and the
// Refund Voucher and Credit Note issued by hand.
// The customer routes are under /api/user (requireLoggedIn). The admin routes are under /api/admin, which
// requireStaff closes to a sub-admin unless a route is listed in config/subAdminRoutes.ts, and none of these
// is: Master only.

function idOf(req: Request): string {
  const parsed = billingDocumentParamsSchema.safeParse(req.params);
  if (!parsed.success) {
    throw new ValidationError(
      parsed.error.issues[0]?.message ?? "Invalid document ID"
    );
  }
  return parsed.data.id;
}

// The PDF of one document. It carries a name, an address and a phone number, so no cache may keep a copy.
async function sendDocumentPdf(
  res: Response,
  doc: Parameters<typeof loadBillingPdf>[0]
) {
  const file = await loadBillingPdf(doc);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    buildAttachmentContentDisposition(file.fileName)
  );
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.status(200).send(Buffer.from(file.bytes));
}

// GET /api/user/billing-documents
export const listMyBillingDocumentsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await listCustomerBillingDocuments(req.user!.id));
  }
);

// GET /api/user/billing-documents/:id/download
export const downloadMyBillingDocumentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await sendDocumentPdf(
      res,
      await getCustomerBillingDocument(idOf(req), req.user!.id)
    );
  }
);

// GET /api/admin/billing-documents?docType&financialYear&status&q&orderId&paidPreviewId&from&to&page&pageSize
export const listAdminBillingDocumentsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parsed = adminBillingDocumentsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new ValidationError(
        parsed.error.issues[0]?.message ?? "Invalid query parameters"
      );
    }
    const { page, pageSize, ...filter } = parsed.data;
    sendSuccess(
      res,
      200,
      await listAdminBillingDocuments(filter, { page, pageSize })
    );
  }
);

// GET /api/admin/orders/:orderId/billing-documents
export const listOrderBillingDocumentsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parsed = orderBillingDocumentsParamsSchema.safeParse(req.params);
    if (!parsed.success) {
      throw new ValidationError(
        parsed.error.issues[0]?.message ?? "Invalid order ID"
      );
    }
    sendSuccess(res, 200, await listOrderBillingDocuments(parsed.data.orderId));
  }
);

// GET /api/admin/billing-documents/:id/download
export const downloadAdminBillingDocumentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await sendDocumentPdf(res, await getAdminBillingDocument(idOf(req)));
  }
);

// POST /api/admin/billing-documents/:id/cancel   body { reason }
export const cancelBillingDocumentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    // The body is checked by validateBody(cancelBillingDocumentSchema) on the route.
    sendSuccess(
      res,
      200,
      await cancelBillingDocument(idOf(req), req.body.reason, req.user!.id),
      "Document cancelled"
    );
  }
);

// POST /api/admin/billing-documents/:id/credit-note   body { amount?, reason, refundRef? }   (:id is a Bill of Supply)
export const issueCreditNoteHandler = asyncHandler(
  async (req: Request, res: Response) => {
    // The body is checked by validateBody(refundDocumentSchema) on the route.
    const { amount, reason, refundRef } = req.body as RefundDocumentBody;
    sendSuccess(
      res,
      201,
      await issueCreditNote({
        originalId: idOf(req),
        amount,
        reason,
        refundRef,
        adminUserId: req.user!.id,
      }),
      "Credit Note issued"
    );
  }
);

// POST /api/admin/billing-documents/:id/refund-voucher   body { amount?, reason, refundRef? }   (:id is a Receipt Voucher)
export const issueRefundVoucherHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const { amount, reason, refundRef } = req.body as RefundDocumentBody;
    sendSuccess(
      res,
      201,
      await issueRefundVoucher({
        originalId: idOf(req),
        amount,
        reason,
        refundRef,
        adminUserId: req.user!.id,
      }),
      "Refund Voucher issued"
    );
  }
);

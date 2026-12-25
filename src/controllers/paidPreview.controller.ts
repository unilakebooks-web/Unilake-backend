import type { Request, Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ForbiddenError, ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { PUBLIC_CACHE_NO_STALE_MS } from "../config/publicCache.js";
import { publicCache } from "../utils/publicCache.js";
import { retryFailedFeeRefund } from "../services/paidPreviewRefund.service.js";
import {
  paidPreviewCheckoutBodySchema,
  taxReportQuerySchema,
} from "../validators/paidPreview.schema.js";
import { checkoutParamsSchema } from "../validators/checkout.schema.js";
import {
  checkoutPaidPreview,
  confirmPaidPreview,
  getAdminPaidPreviewSettings,
  getPublicPaidPreviewSettings,
  listPaidPreviews,
  listUserPaidPreviews,
  movePaidPreview,
  refundUnusedPreview,
  updatePaidPreviewSettings,
} from "../services/paidPreview.service.js";
import { exportPreviewTaxReportCsv } from "../services/paidPreviewFinance.service.js";
import {
  loadPreviewInvoice,
  renderPreviewInvoicePdf,
} from "../services/billOfSupply.service.js";

function sessionIdOf(req: Request): string {
  const parsed = checkoutParamsSchema.safeParse(req.params);
  if (!parsed.success) {
    throw new ValidationError(
      parsed.error.issues[0]?.message ?? "Invalid session id"
    );
  }
  return parsed.data.sessionId;
}

const idParamsSchema = z.object({
  paidPreviewId: z.string().uuid("Invalid paid preview id"),
});

function paidPreviewIdOf(req: Request): string {
  const parsed = idParamsSchema.safeParse(req.params);
  if (!parsed.success) {
    throw new ValidationError(
      parsed.error.issues[0]?.message ?? "Invalid paid preview id"
    );
  }
  return parsed.data.paidPreviewId;
}

export const getPublicPaidPreviewSettingsHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    // Only the offer shown to visitors is kept. Checkout reads the settings from the database itself, so a
    // switched-off offer is refused at once whatever this holds.
    sendSuccess(
      res,
      200,
      await publicCache.get(
        "paid-preview-settings",
        getPublicPaidPreviewSettings,
        PUBLIC_CACHE_NO_STALE_MS
      )
    );
  }
);

export const checkoutPaidPreviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const body = paidPreviewCheckoutBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      throw new ValidationError("Choose your state to continue.");
    }
    const result = await checkoutPaidPreview(
      sessionIdOf(req),
      req.user!.id,
      body.data.stateCode
    );
    res.setHeader("Cache-Control", "no-store");
    sendSuccess(res, 200, result, "Checkout initiated");
  }
);

export const confirmPaidPreviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const result = await confirmPaidPreview(sessionIdOf(req), req.user!.id);
    sendSuccess(res, 200, result, "Payment status");
  }
);

export const movePaidPreviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const result = await movePaidPreview(sessionIdOf(req), req.user!.id);
    sendSuccess(res, 200, result, "The extra pages are on this book now");
  }
);

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(["PAID", "APPLIED", "LAPSED", "REFUNDED"]).optional(),
  search: z.string().trim().max(100).optional(),
});

export const listPaidPreviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new ValidationError(
        parsed.error.issues[0]?.message ?? "Invalid page"
      );
    }
    res.setHeader("Cache-Control", "no-store");
    sendSuccess(res, 200, await listPaidPreviews(parsed.data));
  }
);

// GET /api/admin/paid-preview/tax-report?from=&to=
// The invoices of lapsed fees issued in the range, as CSV for the accountant. A raw file response.
export const exportPreviewTaxReportHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parsed = taxReportQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new ValidationError(
        parsed.error.issues[0]?.message ?? "Invalid dates"
      );
    }
    const { from, to } = parsed.data;
    const csv = await exportPreviewTaxReportCsv(from, to);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="unilake-preview-tax-report-${from}-to-${to}.csv"`
    );
    res.setHeader("Cache-Control", "no-store");
    res.status(200).send(csv);
  }
);

export const getAdminPaidPreviewSettingsHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    sendSuccess(res, 200, await getAdminPaidPreviewSettings());
  }
);

export const updatePaidPreviewSettingsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await updatePaidPreviewSettings(req.body));
  }
);

export const refundPaidPreviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const result = await refundUnusedPreview(paidPreviewIdOf(req));
    sendSuccess(res, 200, result, "The preview fee is being refunded");
  }
);

export const listUserPaidPreviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    sendSuccess(res, 200, await listUserPaidPreviews(req.user!.id));
  }
);

export const getPaidPreviewInvoiceHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await loadPreviewInvoice(paidPreviewIdOf(req));
    if (
      data.userId !== req.user!.id &&
      (req.user as { role?: string }).role !== "ADMIN"
    ) {
      throw new ForbiddenError(
        "You do not have permission to download this invoice"
      );
    }
    const bytes = await renderPreviewInvoicePdf(data);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${data.invoiceNumber}.pdf"`
    );
    res.setHeader("Cache-Control", "no-store");
    res.send(Buffer.from(bytes));
  }
);

export const retryPreviewFeeRefundHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const result = await retryFailedFeeRefund(paidPreviewIdOf(req));
    sendSuccess(res, 200, result, "The refund of the preview fee is being sent again");
  }
);

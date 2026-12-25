import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { logger } from "../lib/logger.js";
import { prisma } from "../lib/prisma.js";
import { gstMonthQuerySchema } from "../validators/billingDocument.schema.js";
import { parseReportMonth } from "../services/billing/reportMonth.js";
import { getGstSummary } from "../services/billing/gstSummary.service.js";
import {
  gstPackFileName,
  writeGstPack,
} from "../services/billing/gstPack.service.js";
import { buildAttachmentContentDisposition } from "../utils/pdfFilename.js";

// The monthly GST figures and the pack for the accountant. Both live under /api/admin, which requireStaff
// closes to a sub-admin: Master only.

function monthOf(req: Request) {
  const parsed = gstMonthQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw new ValidationError(
      parsed.error.issues[0]?.message ?? "Invalid month"
    );
  }
  return parseReportMonth(parsed.data.month)!;
}

// GET /api/admin/stats/gst-summary?month=YYYY-MM
export const getGstSummaryHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await getGstSummary(prisma, monthOf(req)));
  }
);

// GET /api/admin/gst-pack?month=YYYY-MM   (an .xlsx file, streamed)
export const downloadGstPackHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const month = monthOf(req);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      buildAttachmentContentDisposition(gstPackFileName(month))
    );
    // Customer names and phone numbers are in the ledger: never let a shared cache keep a copy.
    res.setHeader("Cache-Control", "no-store");
    try {
      await writeGstPack(prisma, month, res);
    } catch (error) {
      // Once the first bytes are out the status cannot change; end the connection so the file is not taken
      // for a complete workbook.
      if (res.headersSent) {
        logger.error(
          { event: "gst_pack_failed", month: month.label, err: error },
          "GST pack failed part way"
        );
        res.destroy();
        return;
      }
      // Nothing was sent yet: answer with the usual error, not under the file's headers.
      res.removeHeader("Content-Type");
      res.removeHeader("Content-Disposition");
      throw error;
    }
  }
);

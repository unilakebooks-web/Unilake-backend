import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import {
  PREVIEW_REFUND_BUCKETS,
  PREVIEW_REVENUE_BUCKETS,
} from "../config/revenueRecords.js";
import {
  listBookRefunds,
  listBookRevenue,
  listPaidPreviewRecords,
} from "../services/revenueRecords.service.js";
import { statsRangeQuerySchema } from "../validators/stats.schema.js";
import { revenueRecordsQuerySchema } from "../validators/revenueRecords.schema.js";

// GET /api/admin/stats/records?kind=book-revenue|book-refunds|preview-revenue|preview-refunds
//   &range=7d|30d|all (or from=YYYY-MM-DD&to=YYYY-MM-DD)&page=1&pageSize=20[&bucket=...]
//
// The records behind the overview's book and paid preview money, for the same dates, with totals
// that equal the overview's figures. Master only: requireStaff at the mount point in app.ts closes
// it to a sub-admin.
export const listRevenueRecordsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const window = statsRangeQuerySchema.safeParse(req.query);
    if (!window.success) {
      throw new ValidationError(
        window.error.issues[0]?.message ?? "Invalid query parameters"
      );
    }
    const query = revenueRecordsQuerySchema.safeParse(req.query);
    if (!query.success) {
      throw new ValidationError(
        query.error.issues[0]?.message ?? "Invalid query parameters"
      );
    }

    const { range, from, to } = window.data;
    const custom = from && to ? { from, to } : undefined;
    const { kind, bucket, page, pageSize } = query.data;
    const paging = { page, pageSize };

    if (kind === "book-revenue" || kind === "book-refunds") {
      if (bucket)
        throw new ValidationError("Books have no figure to narrow by");
      const list = kind === "book-revenue" ? listBookRevenue : listBookRefunds;
      sendSuccess(res, 200, await list(range, custom, paging));
      return;
    }

    const allowed: readonly string[] =
      kind === "preview-revenue"
        ? PREVIEW_REVENUE_BUCKETS
        : PREVIEW_REFUND_BUCKETS;
    if (bucket && !allowed.includes(bucket)) {
      throw new ValidationError("Choose one of the figures of this list");
    }
    const records = await listPaidPreviewRecords(
      kind,
      range,
      custom,
      bucket as
        | (typeof PREVIEW_REVENUE_BUCKETS)[number]
        | (typeof PREVIEW_REFUND_BUCKETS)[number]
        | undefined,
      paging
    );
    sendSuccess(res, 200, records);
  }
);

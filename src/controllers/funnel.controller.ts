import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { getFunnelStats } from "../services/funnel.service.js";
import { statsRangeQuerySchema } from "../validators/stats.schema.js";

// GET /api/admin/stats/funnel?range=7d|30d|all
// GET /api/admin/stats/funnel?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// Books started per comic and how far they got. Master only: requireStaff at the
// mount point in app.ts closes it to a sub-admin.
export const getFunnelStatsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = statsRangeQuerySchema.safeParse(req.query);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid query parameters"
      );
    }

    const { range, from, to } = parseResult.data;
    const funnel = await getFunnelStats(range, from && to ? { from, to } : undefined);

    sendSuccess(res, 200, funnel);
  }
);

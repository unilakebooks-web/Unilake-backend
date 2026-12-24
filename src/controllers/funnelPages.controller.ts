import type { Request, Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler.js";
import { NotFoundError, ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { getComicPageFunnel } from "../services/funnelPages.service.js";
import { statsRangeQuerySchema } from "../validators/stats.schema.js";

// GET /api/admin/stats/funnel/pages?comicId=<id>&range=7d|30d|all
// GET /api/admin/stats/funnel/pages?comicId=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD
//
// One comic, page by page: in how many of the books started in the window each page was asked for
// and made. Master only: requireStaff at the mount point in app.ts closes it to a sub-admin.
const comicIdSchema = z.string().uuid("Choose a comic");

export const getFunnelPagesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = statsRangeQuerySchema.safeParse(req.query);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid query parameters"
      );
    }
    const comicId = comicIdSchema.safeParse(req.query.comicId);
    if (!comicId.success) {
      throw new ValidationError(
        comicId.error.issues[0]?.message ?? "Choose a comic"
      );
    }

    const { range, from, to } = parseResult.data;
    const result = await getComicPageFunnel(
      comicId.data,
      range,
      from && to ? { from, to } : undefined
    );
    if (!result) throw new NotFoundError("Comic not found");

    sendSuccess(res, 200, result);
  }
);

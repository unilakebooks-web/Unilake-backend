import type { Request, Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler.js";
import { NotFoundError, ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import {
  getComicReaderStops,
  recordPageView,
} from "../services/readerStats.service.js";
import { statsRangeQuerySchema } from "../validators/stats.schema.js";

// POST /api/public/reader-stats/page-view
// Answers 204 with no body: the page does not wait for it and learns nothing from it.
export const reportPageViewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await recordPageView(req.body.comicId, req.body.pageNumber);
    res.status(204).end();
  }
);

// GET /api/admin/stats/funnel/readers?comicId=<id>&range=7d|30d|all
// GET /api/admin/stats/funnel/readers?comicId=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD
//
// One comic, page by page: how many times each page was looked at, and as a share of page 1.
// Master only, like the rest of the funnel: it is not on the sub-admin allowlist.
const comicIdSchema = z.string().uuid("Choose a comic");

export const getReaderStopsHandler = asyncHandler(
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
    const result = await getComicReaderStops(
      comicId.data,
      range,
      from && to ? { from, to } : undefined
    );
    if (!result) throw new NotFoundError("Comic not found");

    sendSuccess(res, 200, result);
  }
);

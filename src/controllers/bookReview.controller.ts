import type { Request, Response } from "express";
import { ZodError } from "zod";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";
import { ValidationError } from "../utils/errors.js";
import {
  deleteBookReview,
  getPublishedBookReviews,
  getReviewLinkInfo,
  listBookReviews,
  setBookReviewStatus,
  submitBookReview,
} from "../services/bookReview.service.js";
import { adminBookReviewQuerySchema } from "../validators/bookReview.schema.js";
import { allowShortBrowserCache, publicCache } from "../utils/publicCache.js";

/** The token is the only credential in these URLs; keep it out of caches and out of Referer headers. */
function noTrace(res: Response) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

export const getReviewLinkHandler = asyncHandler(
  async (req: Request, res: Response) => {
    noTrace(res);
    sendSuccess(res, 200, await getReviewLinkInfo(req.params.token as string));
  }
);

export const submitBookReviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    noTrace(res);
    sendSuccess(
      res,
      201,
      await submitBookReview(req.params.token as string, req.body)
    );
  }
);

// The cache key comes from the visitor, so anything that is not a book id is answered without keeping an entry.
const COMIC_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const getComicBookReviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const comicId = String(req.params.comicId ?? "").toLowerCase();
    const reviews = COMIC_ID.test(comicId)
      ? await publicCache.get(`book-reviews:${comicId}`, () =>
          getPublishedBookReviews(comicId)
        )
      : { reviews: [], count: 0, average: null };
    allowShortBrowserCache(res);
    sendSuccess(res, 200, reviews);
  }
);

export const listBookReviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    try {
      const query = adminBookReviewQuerySchema.parse(req.query);
      sendSuccess(res, 200, await listBookReviews(query));
    } catch (error) {
      if (error instanceof ZodError) {
        throw new ValidationError(
          `Query error: ${error.issues.map((issue) => issue.message).join(", ")}`
        );
      }
      throw error;
    }
  }
);

export const setBookReviewStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    sendSuccess(
      res,
      200,
      await setBookReviewStatus(id as string, req.body.status)
    );
  }
);

export const deleteBookReviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    await deleteBookReview(id as string);
    res.status(204).send();
  }
);

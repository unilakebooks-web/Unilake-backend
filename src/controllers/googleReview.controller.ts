import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";
import {
  createGoogleReview,
  deleteGoogleReview,
  getActiveGoogleReviews,
  getActiveGoogleReviewsForComic,
  getAllGoogleReviews,
  getGoogleReviewUploadUrl,
  reorderGoogleReviews,
  setGoogleReviewWaitScreen,
  toggleGoogleReviewStatus,
  updateGoogleReview,
} from "../services/googleReview.service.js";
import { allowShortBrowserCache, publicCache } from "../utils/publicCache.js";

export const getGoogleReviewUploadUrlHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const result = await getGoogleReviewUploadUrl(req.body);
    sendSuccess(res, 200, result);
  }
);

export const createGoogleReviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const review = await createGoogleReview(req.body);
    sendSuccess(res, 201, review);
  }
);

export const updateGoogleReviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const review = await updateGoogleReview(id as string, req.body);
    sendSuccess(res, 200, review);
  }
);

export const reorderGoogleReviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const reviews = await reorderGoogleReviews(req.body.orderedIds);
    sendSuccess(res, 200, reviews);
  }
);

export const toggleGoogleReviewStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const review = await toggleGoogleReviewStatus(id as string);
    sendSuccess(res, 200, review);
  }
);

export const setGoogleReviewWaitScreenHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const review = await setGoogleReviewWaitScreen(id as string, req.body.showOnWaitScreen);
    sendSuccess(res, 200, review);
  }
);

export const deleteGoogleReviewHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    await deleteGoogleReview(id as string);
    res.status(204).send();
  }
);

export const getAllGoogleReviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const reviews = await getAllGoogleReviews();
    sendSuccess(res, 200, reviews);
  }
);

export const getActiveGoogleReviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const reviews = await publicCache.get("google-reviews", getActiveGoogleReviews);
    allowShortBrowserCache(res);
    sendSuccess(res, 200, reviews);
  }
);

// The cache key comes from the visitor, so anything that is not a book id is answered without keeping an entry.
const COMIC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const getComicGoogleReviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const comicId = String(req.params.comicId ?? "").toLowerCase();
    const reviews = COMIC_ID.test(comicId)
      ? await publicCache.get(`comic-reviews:${comicId}`, () =>
          getActiveGoogleReviewsForComic(comicId)
        )
      : [];
    allowShortBrowserCache(res);
    sendSuccess(res, 200, reviews);
  }
);

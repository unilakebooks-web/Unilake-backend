import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";
import {
  getBuyOptionCards,
  getBuyOptionUploadUrl,
  updateBuyOptionCard,
} from "../services/buyOption.service.js";
import { allowShortBrowserCache, publicCache } from "../utils/publicCache.js";
import { ValidationError } from "../utils/errors.js";
import { buyOptionKeyParamSchema } from "../validators/buyOption.schema.js";

/** No validateParams middleware exists: an unknown card name fails with a 400, as on the site pages. */
function parseKeyOrThrow(key: unknown) {
  const parsed = buyOptionKeyParamSchema.safeParse(key);
  if (!parsed.success) {
    throw new ValidationError("Unknown buy option. Use PAID_PREVIEW, SOFTCOVER or HARDCOVER");
  }
  return parsed.data;
}

export const getPublicBuyOptionsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const cards = await publicCache.get("buy-options", getBuyOptionCards);
    allowShortBrowserCache(res);
    sendSuccess(res, 200, cards);
  }
);

export const getAdminBuyOptionsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await getBuyOptionCards());
  }
);

export const getBuyOptionUploadUrlHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await getBuyOptionUploadUrl(req.body));
  }
);

export const updateBuyOptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const card = await updateBuyOptionCard(parseKeyOrThrow(req.params.key), req.body);
    sendSuccess(res, 200, card);
  }
);

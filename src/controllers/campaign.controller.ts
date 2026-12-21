import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";
import { ValidationError } from "../utils/errors.js";
import {
  createBroadcast,
  updateBroadcast,
} from "../services/broadcast.service.js";
import {
  createCampaign,
  duplicateBroadcast,
  getBroadcastAudience,
  getBroadcastStats,
  getSegmentCounts,
  scheduleBroadcast,
  updateCampaign,
} from "../services/campaign.service.js";
import {
  getSenderSettings,
  updateSenderSettings,
} from "../services/senderSetting.service.js";

// A body with `blocks` is a campaign; without, the old heading, message and button, handled exactly as before.
// validateCreateBroadcast and validateUpdateBroadcast (validators/campaign.schema.ts) made the same choice.

export const createBroadcastOrCampaignHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const admin = { id: req.user!.id, email: req.user!.email };
    const created =
      "blocks" in req.body
        ? await createCampaign(req.body, admin)
        : await createBroadcast(req.body, admin);
    sendSuccess(res, 201, created);
  }
);

const CAMPAIGN_KEYS = [
  "blocks",
  "headerImageUrl",
  "preheader",
  "segment",
  "segmentComicId",
];

export const updateBroadcastOrCampaignHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const isCampaign = CAMPAIGN_KEYS.some((key) => key in req.body);
    sendSuccess(
      res,
      200,
      isCampaign
        ? await updateCampaign(id, req.body)
        : await updateBroadcast(id, req.body)
    );
  }
);

export const getSegmentCountsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const comicId = req.query.comicId;
    if (comicId !== undefined && typeof comicId !== "string") {
      throw new ValidationError("comicId must be a single value");
    }
    sendSuccess(res, 200, await getSegmentCounts(comicId || null));
  }
);

export const getBroadcastAudienceHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await getBroadcastAudience(req.params.id as string));
  }
);

export const scheduleBroadcastHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(
      res,
      200,
      await scheduleBroadcast(
        req.params.id as string,
        new Date(req.body.scheduledAt),
        req.body.confirmRecipientCount
      )
    );
  }
);

export const duplicateBroadcastHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const admin = { id: req.user!.id, email: req.user!.email };
    sendSuccess(
      res,
      201,
      await duplicateBroadcast(req.params.id as string, admin)
    );
  }
);

export const getBroadcastStatsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await getBroadcastStats(req.params.id as string));
  }
);

export const getSenderSettingsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await getSenderSettings());
  }
);

export const updateSenderSettingsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await updateSenderSettings(req.body));
  }
);

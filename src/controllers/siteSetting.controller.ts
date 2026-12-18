import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";
import {
  getSiteSettingAdmin,
  getSiteSettingPublic,
  updateSiteSetting,
} from "../services/siteSetting.service.js";
import { allowShortBrowserCache, publicCache } from "../utils/publicCache.js";

export const getPublicSiteSettingHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const setting = await publicCache.get("site-settings", getSiteSettingPublic);
    allowShortBrowserCache(res);
    sendSuccess(res, 200, setting);
  }
);

export const getAdminSiteSettingHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const setting = await getSiteSettingAdmin();
    sendSuccess(res, 200, setting);
  }
);

export const updateSiteSettingHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const setting = await updateSiteSetting(req.body);
    sendSuccess(res, 200, setting);
  }
);

import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";
import { getUnreadCounts, markSeen } from "../services/unread.service.js";

export const getUnreadCountsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const user = req.user as { id: string; role?: string };
    sendSuccess(
      res,
      200,
      await getUnreadCounts(user.id, user.role === "ADMIN")
    );
  }
);

export const markOrdersSeenHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await markSeen(req.user!.id, "orders");
    res.status(204).send();
  }
);

export const markContactEnquiriesSeenHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await markSeen(req.user!.id, "contactEnquiries");
    res.status(204).send();
  }
);

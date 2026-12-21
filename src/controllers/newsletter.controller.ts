import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";
import {
  confirmSubscription,
  describeConfirmation,
  subscribeToNewsletter,
} from "../services/newsletter.service.js";
import { resolveClick } from "../services/emailClick.service.js";

/** The token is the only thing in these URLs; keep it out of caches and out of Referer headers. */
function noTrace(res: Response) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

// The same answer for every well formed signup, so the form cannot be used to probe which addresses we know.
export const subscribeHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await subscribeToNewsletter(req.body);
    sendSuccess(res, 200, { status: "CHECK_YOUR_EMAIL" });
  }
);

export const describeConfirmationHandler = asyncHandler(
  async (req: Request, res: Response) => {
    noTrace(res);
    sendSuccess(
      res,
      200,
      await describeConfirmation(req.params.token as string)
    );
  }
);

export const confirmSubscriptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    noTrace(res);
    sendSuccess(
      res,
      200,
      await confirmSubscription(req.params.token as string)
    );
  }
);

// The link inside a campaign mail: counts the click, then sends the reader on. Never an error page.
export const clickRedirectHandler = asyncHandler(
  async (req: Request, res: Response) => {
    noTrace(res);
    const target = await resolveClick(
      req.params.token as string,
      req.method === "GET"
    );
    res.redirect(302, target);
  }
);

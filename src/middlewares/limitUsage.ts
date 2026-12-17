import type { Request, Response, NextFunction } from "express";
import { config } from "../config/env.js";
import {
  MAX_UPLOAD_URLS_PER_SESSION,
  TOO_MANY_REQUESTS_MESSAGE,
  UPLOAD_URL_SESSION_WINDOW_SECONDS,
  USAGE_LIMITS,
  type UsageLimitName,
} from "../config/usageLimits.js";
import { TooManyRequestsError } from "../utils/errors.js";
import { hitLimit, normaliseAddress } from "../utils/usageLimiter.js";

/**
 * Limits how often one visitor address can use an anonymous route. Does nothing
 * unless USAGE_LIMIT_IP is "on", because the address is only trustworthy once it
 * has been checked behind the live proxy. Never attach it to the route the page
 * polls for progress.
 */
export const limitUsage =
  (name: UsageLimitName) =>
  async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!config.usageLimitIpEnabled) return next();
      const subject = normaliseAddress(req.ip);
      if (!subject) return next();
      const { max, windowSeconds } = USAGE_LIMITS[name];
      const result = await hitLimit(name, subject, max, windowSeconds);
      if (!result.allowed) {
        return next(
          new TooManyRequestsError(
            TOO_MANY_REQUESTS_MESSAGE,
            result.retryAfterSeconds
          )
        );
      }
      next();
    } catch (err) {
      next(err);
    }
  };

/**
 * Limits upload links per book. Always on: it counts the session, not the
 * address, so it holds even when the address cannot be trusted.
 */
export async function limitUploadUrlPerSession(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  try {
    const sessionId = String(req.params.sessionId ?? "");
    if (!sessionId) return next();
    const result = await hitLimit(
      "upload-url-session",
      sessionId,
      MAX_UPLOAD_URLS_PER_SESSION,
      UPLOAD_URL_SESSION_WINDOW_SECONDS
    );
    if (!result.allowed) {
      return next(
        new TooManyRequestsError(
          TOO_MANY_REQUESTS_MESSAGE,
          result.retryAfterSeconds
        )
      );
    }
    next();
  } catch (err) {
    next(err);
  }
}

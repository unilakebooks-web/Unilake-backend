import type { Request, Response, NextFunction } from "express";
import { config } from "../config/env.js";
import {
  tooManyRequestsMessage,
  USAGE_LIMITS,
  type UsageLimitName,
} from "../config/usageLimits.js";
import { resolveClientAddress } from "../utils/clientAddress.js";
import { TooManyRequestsError } from "../utils/errors.js";
import { hitLimit, normaliseAddress } from "../utils/usageLimiter.js";

/**
 * Limits how often one visitor address can use an anonymous route. Does nothing
 * unless USAGE_LIMIT_IP is "on", because the address is only trustworthy once it
 * has been checked behind the live proxy. Never attach it to the route the page
 * polls for progress.
 */
export const limitUsage = (name: UsageLimitName) => {
  const middleware = async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!config.usageLimitIpEnabled) return next();
      const subject = normaliseAddress(resolveClientAddress(req));
      if (!subject) return next();
      const { max, windowSeconds } = USAGE_LIMITS[name];
      const result = await hitLimit(name, subject, max, windowSeconds);
      if (!result.allowed) {
        return next(
          new TooManyRequestsError(
            tooManyRequestsMessage(result.retryAfterSeconds),
            result.retryAfterSeconds
          )
        );
      }
      next();
    } catch (err) {
      next(err);
    }
  };
  // A readable name so a test can see which routes carry which limit.
  Object.defineProperty(middleware, "name", { value: `limitUsage(${name})` });
  return middleware;
};

import { randomUUID } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";
import {
  FORM_BUSY_MESSAGE,
  FORM_DAILY_CAP,
  FORM_DAILY_WINDOW_SECONDS,
  FORM_MIN_FILL_MILLISECONDS,
  USAGE_LIMITS,
  type UsageLimitName,
} from "../config/usageLimits.js";
import { sendSuccess } from "../utils/response.js";
import { TooManyRequestsError } from "../utils/errors.js";
import { hitLimit, normaliseAddress } from "../utils/usageLimiter.js";

/**
 * Keeps scripts out of the public feedback and contact forms. Place it after
 * the body check, so it only sees well formed bodies.
 *
 * 1. A bot that fills the hidden field, or sends the form faster than a person
 *    can type, gets the normal success answer and nothing is saved. It learns
 *    nothing, so it has no reason to change. The page reports its own open time,
 *    so a script that leaves it out is not caught here; the limits below still
 *    apply to it.
 * 2. A per visitor address limit, only when USAGE_LIMIT_IP is "on" (the same
 *    switch as the other anonymous routes). It is checked first, so one noisy
 *    address cannot use up the daily cap for everybody else.
 * 3. A cap per day on the form over all visitors, always on. The day is a fixed
 *    window counted from the first message of that window, not a sliding one.
 *    If Redis is down it lets the request through (see hitLimit).
 *
 * The 429 asks people to email instead, so a real person on a busy shared
 * address is never stuck.
 */
export const guardForm = (
  name: Extract<UsageLimitName, "feedbackForm" | "contactForm">
) => {
  const middleware = async (
    req: Request,
    res: Response,
    next: NextFunction
  ) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { confirm_ref, formAgeMs, ...fields } = body;

      const honeypotFilled =
        confirm_ref !== undefined &&
        !(typeof confirm_ref === "string" && confirm_ref.trim() === "");
      const tooFast =
        typeof formAgeMs === "number" && formAgeMs < FORM_MIN_FILL_MILLISECONDS;
      if (honeypotFilled || tooFast) {
        logger.info(
          { form: name, reason: honeypotFilled ? "hidden field" : "too fast" },
          "Form submission discarded as spam"
        );
        const now = new Date().toISOString();
        return sendSuccess(res, 201, {
          id: randomUUID(),
          ...fields,
          status: "OPEN",
          createdAt: now,
          updatedAt: now,
        });
      }
      // The service picks its own fields, but the extra two are not data.
      req.body = fields;

      if (config.usageLimitIpEnabled) {
        const subject = normaliseAddress(req.ip);
        if (subject) {
          const { max, windowSeconds } = USAGE_LIMITS[name];
          const result = await hitLimit(name, subject, max, windowSeconds);
          if (!result.allowed) {
            return next(
              new TooManyRequestsError(
                FORM_BUSY_MESSAGE,
                result.retryAfterSeconds
              )
            );
          }
        }
      }

      const daily = await hitLimit(
        `${name}Daily`,
        "all",
        FORM_DAILY_CAP,
        FORM_DAILY_WINDOW_SECONDS
      );
      if (!daily.allowed) {
        return next(
          new TooManyRequestsError(FORM_BUSY_MESSAGE, daily.retryAfterSeconds)
        );
      }
      next();
    } catch (err) {
      next(err);
    }
  };
  Object.defineProperty(middleware, "name", { value: `guardForm(${name})` });
  return middleware;
};

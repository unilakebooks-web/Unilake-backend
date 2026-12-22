import { randomUUID } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";
import {
  FORM_BUSY_MESSAGE,
  FORM_DAILY_CAP,
  FORM_DAILY_WINDOW_SECONDS,
  FORM_MIN_FILL_MILLISECONDS,
  FORM_STALE_MESSAGE,
  USAGE_LIMITS,
  type UsageLimitName,
} from "../config/usageLimits.js";
import { resolveClientAddress } from "../utils/clientAddress.js";
import { sendSuccess } from "../utils/response.js";
import { TooManyRequestsError, ValidationError } from "../utils/errors.js";
import { hitLimit, normaliseAddress } from "../utils/usageLimiter.js";

/**
 * Keeps scripts out of the public feedback and contact forms. Place it after
 * the body check, so it only sees well formed bodies.
 *
 * 1. A bot that fills the hidden field, or sends the form faster than a person
 *    can type, gets the normal success answer and nothing is saved. It learns
 *    nothing, so it has no reason to change. A form sent without its open time is
 *    refused with a message, not dropped silently: the only real person who can
 *    hit that has a very old tab open, and must know the message was not sent.
 *    The time is reported by the caller, so this stops only simple scripts; the
 *    limits below apply to every caller.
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
  name: Extract<UsageLimitName, "feedbackForm" | "contactForm" | "newsletterForm">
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
        // The signup form answers a bot exactly as it answers a person, so it cannot tell it was caught.
        if (name === "newsletterForm") {
          return sendSuccess(res, 200, { status: "CHECK_YOUR_EMAIL" });
        }
        const now = new Date().toISOString();
        return sendSuccess(res, 201, {
          id: randomUUID(),
          ...fields,
          status: "OPEN",
          createdAt: now,
          updatedAt: now,
        });
      }
      if (formAgeMs === undefined) {
        return next(new ValidationError(FORM_STALE_MESSAGE));
      }
      // The service picks its own fields, but the extra two are not data.
      req.body = fields;

      if (config.usageLimitIpEnabled) {
        const subject = normaliseAddress(resolveClientAddress(req));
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

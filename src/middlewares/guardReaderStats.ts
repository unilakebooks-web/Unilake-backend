import type { Request, Response, NextFunction } from "express";
import { config } from "../config/env.js";
import {
  READER_STATS_DAILY_CAP,
  READER_STATS_DAILY_WINDOW_SECONDS,
  tooManyRequestsMessage,
} from "../config/usageLimits.js";
import { TooManyRequestsError } from "../utils/errors.js";
import { hitLimit } from "../utils/usageLimiter.js";

/**
 * First on the reader page view route. While READER_STATS_ON is not "on" the report is answered with an empty
 * 204 and nothing else runs: no limit is counted and the database is not touched, so switching the feature on
 * later is the only step that starts any work.
 */
export const readerStatsSwitch = (
  _req: Request,
  res: Response,
  next: NextFunction
) => {
  if (!config.readerStatsEnabled) return res.status(204).end();
  next();
};

/**
 * The cap per day over all visitors, always on while the feature is on. Placed after the per address limit
 * (limitUsage) and the body check, so one noisy address cannot use up the day for everybody else and a
 * malformed body is not counted. A fixed window counted from the first view, as for the forms. If Redis is
 * down it lets the request through (see hitLimit).
 */
export const readerStatsDailyCap = async (
  _req: Request,
  _res: Response,
  next: NextFunction
) => {
  try {
    const daily = await hitLimit(
      "readerStatsDaily",
      "all",
      READER_STATS_DAILY_CAP,
      READER_STATS_DAILY_WINDOW_SECONDS
    );
    if (!daily.allowed) {
      return next(
        new TooManyRequestsError(
          tooManyRequestsMessage(daily.retryAfterSeconds),
          daily.retryAfterSeconds
        )
      );
    }
    next();
  } catch (err) {
    next(err);
  }
};

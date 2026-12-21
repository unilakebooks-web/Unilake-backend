import { redisClient } from "../lib/redis.js";
import { redisLooksDown } from "./redisState.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import {
  BUSY_TODAY_MESSAGE,
  PREVIEW_CAP_KEY_SECONDS,
  PREVIEW_CAP_WARNING_SHARE,
} from "../config/usageLimits.js";
import { TooManyRequestsError } from "./errors.js";
import { withinLimit } from "./attemptLimiter.js";
import { notifyPreviewCapAlert } from "../services/notification.service.js";

export { normaliseAddress } from "./clientAddress.js";

/**
 * Limits for anonymous visitors, counted in Redis.
 *
 * hitLimit counts requests per subject (a visitor address or a session) in a
 * window. reservePreviewJobs is the daily overall cap on free preview page
 * jobs. Both let the request through and log a warning when Redis is
 * unavailable: losing a limit for a moment is better than blocking every
 * customer, the same trade-off as the coupon attempt limiter.
 */

// The slash is allowed for the "/64" that ends an IPv6 network key.
const PLAIN_SUBJECT = /^[A-Za-z0-9:./-]{1,64}$/;

export type HitResult = { allowed: boolean; retryAfterSeconds: number };

/**
 * Counts one request for this subject and says whether it is within `max` for
 * the window. The window starts at the first request.
 */
export async function hitLimit(
  name: string,
  subject: string,
  max: number,
  windowSeconds: number
): Promise<HitResult> {
  // Only plain subjects get a key, so nobody can fill Redis with odd or huge
  // keys. A subject that is not plain is not limited.
  if (!PLAIN_SUBJECT.test(subject)) {
    logger.debug({ name }, "Usage limit skipped for a subject that is not plain");
    return { allowed: true, retryAfterSeconds: 0 };
  }
  // Redis is known to be down: let the request through without waiting for it.
  if (redisLooksDown(redisClient)) return { allowed: true, retryAfterSeconds: 0 };
  const key = `usage:${name}:${subject}`;
  try {
    // Created with its expiry in one command (NX: only when it does not exist
    // yet), so a crash between two calls can never leave a counter that never
    // expires. INCR is atomic, so parallel requests cannot both take the last place.
    await withinLimit(redisClient.set(key, 0, "EX", windowSeconds, "NX"));
    const count = await withinLimit(redisClient.incr(key));
    if (count <= max) return { allowed: true, retryAfterSeconds: 0 };
    let retryAfterSeconds = windowSeconds;
    try {
      const ttl = await withinLimit(redisClient.ttl(key));
      if (ttl > 0) retryAfterSeconds = ttl;
    } catch {
      // the full window is a safe answer
    }
    return { allowed: false, retryAfterSeconds };
  } catch (err) {
    logger.warn(
      { err, name },
      "Usage limiter unavailable; allowing the request"
    );
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

// ============================================================
// DAILY CAP ON FREE PREVIEW PAGE JOBS
// ============================================================

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

function secondsUntilNextUtcDay(now: Date): number {
  const next = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1
  );
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

/**
 * Emails the team at most once per day for each kind. Never throws. If the
 * email fails it is not tried again that day: the day's mark is already set.
 */
async function alertOnce(
  day: string,
  kind: "warning" | "reached",
  used: number,
  cap: number
): Promise<void> {
  if (redisLooksDown(redisClient)) return;
  try {
    const first = await withinLimit(
      redisClient.set(
        `usage:preview-alert:${day}:${kind}`,
        1,
        "EX",
        PREVIEW_CAP_KEY_SECONDS,
        "NX"
      )
    );
    if (first === "OK") await notifyPreviewCapAlert(kind, used, cap);
  } catch (err) {
    logger.warn({ err }, "Could not send the daily preview cap alert");
  }
}

/**
 * Takes `jobs` free preview page jobs from today's allowance, over all
 * visitors. Throws TooManyRequestsError when the day's cap would be exceeded
 * (the whole batch is refused, nothing is counted). Call it only for free
 * preview pages, never for the pages of a paid book.
 *
 * Increment first, compare after, and hand the increment back when over: two
 * requests at the boundary can never both take the last places. If Redis does
 * not answer in time the jobs are allowed and a warning is logged.
 *
 * Returns the day the jobs were counted on, to pass to releasePreviewJobs so a
 * hand-back after midnight still goes to the right day. Returns null when
 * nothing was counted.
 */
export async function reservePreviewJobs(
  jobs: number,
  now: Date = new Date()
): Promise<string | null> {
  if (jobs <= 0) return null;
  if (redisLooksDown(redisClient)) return null;
  const cap = config.dailyPreviewJobCap;
  const day = utcDay(now);
  const key = `usage:preview-jobs:${day}`;
  let used: number;
  try {
    await withinLimit(
      redisClient.set(key, 0, "EX", PREVIEW_CAP_KEY_SECONDS, "NX")
    );
    used = await withinLimit(redisClient.incrby(key, jobs));
  } catch (err) {
    logger.warn({ err }, "Daily preview cap unavailable; allowing the jobs");
    return null;
  }

  if (used > cap) {
    try {
      await withinLimit(redisClient.decrby(key, jobs));
    } catch (err) {
      logger.warn({ err }, "Could not hand back a refused preview job count");
    }
    void alertOnce(day, "reached", Math.min(used - jobs, cap), cap);
    throw new TooManyRequestsError(
      BUSY_TODAY_MESSAGE,
      secondsUntilNextUtcDay(now)
    );
  }

  if (used >= cap) void alertOnce(day, "reached", used, cap);
  else if (used >= Math.ceil(cap * PREVIEW_CAP_WARNING_SHARE)) {
    void alertOnce(day, "warning", used, cap);
  }
  return day;
}

/**
 * Gives back jobs taken by reservePreviewJobs that were then not started. Pass
 * the day that reservePreviewJobs returned; with null nothing was counted, so
 * nothing is handed back. Never throws.
 */
export async function releasePreviewJobs(
  jobs: number,
  day: string | null
): Promise<void> {
  if (jobs <= 0 || !day || redisLooksDown(redisClient)) return;
  const key = `usage:preview-jobs:${day}`;
  try {
    const left = await withinLimit(redisClient.decrby(key, jobs));
    // Never leave a negative count, and never a count without an expiry.
    if (left < 0) {
      await withinLimit(redisClient.set(key, 0, "EX", PREVIEW_CAP_KEY_SECONDS));
    }
  } catch (err) {
    logger.warn({ err }, "Could not hand back unused preview job count");
  }
}

import { logger } from "./logger.js";

/** At most one warning about Redis problems per this long; the ones in between are only counted. */
export const REDIS_LOG_INTERVAL_MS = 60 * 1000;

let lastLoggedAt = 0;
let skipped = 0;

/**
 * Logs a Redis connection problem, but only once a minute. While Redis is slow or down every client (the shared one,
 * each queue, each worker and its waiting connection) reports the same error on every retry, which filled the log
 * with hundreds of identical lines. The next warning says how many were left out. Never throws.
 */
export function logRedisProblem(
  err: unknown,
  source: string,
  now: number = Date.now()
): void {
  if (now - lastLoggedAt < REDIS_LOG_INTERVAL_MS && lastLoggedAt !== 0) {
    skipped++;
    return;
  }
  const repeated = skipped;
  lastLoggedAt = now;
  skipped = 0;
  logger.warn(
    { err, source, repeated },
    "Redis connection problem (repeats are counted, not logged)"
  );
}

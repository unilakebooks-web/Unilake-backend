import { logger } from "./logger.js";

/** At most one log line per kind of Redis problem per this long; the repeats in between are only counted. */
export const REDIS_LOG_INTERVAL_MS = 60 * 1000;

type Seen = { lastLoggedAt: number; skipped: number };
const seen = new Map<string, Seen>();

/**
 * The kind of a problem: its error code when it has one (ETIMEDOUT, ECONNREFUSED), else the start of its message.
 * A wrong password or a bad address is a different kind from a connect timeout, so it is never hidden behind one.
 */
function kindOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code) return code;
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 40);
}

/**
 * Logs a Redis connection problem, but only the first of each kind in every minute, at error level so an alert on
 * error severity still fires. While Redis is slow or down every client (the shared one, each queue, each worker and
 * its waiting connection) reports the same error on every retry, which filled the log with hundreds of identical
 * lines. The next line of that kind says how many were left out. Never throws.
 */
export function logRedisProblem(
  err: unknown,
  source: string,
  now: number = Date.now()
): void {
  const kind = kindOf(err);
  const entry = seen.get(kind);
  if (entry && now - entry.lastLoggedAt < REDIS_LOG_INTERVAL_MS) {
    entry.skipped++;
    return;
  }
  const repeated = entry?.skipped ?? 0;
  seen.set(kind, { lastLoggedAt: now, skipped: 0 });
  logger.error(
    { err, source, kind, repeated },
    "Redis connection problem (repeats of the same kind are counted, not logged)"
  );
}

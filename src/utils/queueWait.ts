import { QUEUE_WAIT_MS } from "../config/pageRecovery.js";

export class QueueTimeoutError extends Error {}

/**
 * Stops the REQUEST waiting; it cannot cancel the command. redisClient is created with
 * maxRetriesPerRequest: null, so a command sent while Redis is down waits and runs later.
 */
export function withinLimit<T>(command: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new QueueTimeoutError("Redis did not answer in time")),
      QUEUE_WAIT_MS
    );
  });
  return Promise.race([command, timeout]).finally(() => clearTimeout(timer));
}

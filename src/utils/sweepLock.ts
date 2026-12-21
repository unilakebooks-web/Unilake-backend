import { randomUUID } from "node:crypto";
import { redisClient } from "../lib/redis.js";
import { logger } from "../lib/logger.js";

// Longer than any one sweep is given (SWEEP_TIMEOUT_MS in scheduledSweeps.service.ts), so a lock left behind by a
// crashed instance frees itself soon after.
export const SWEEP_LOCK_TTL_MS = 120_000;
// How long to wait for Redis before running without the lock.
const SWEEP_LOCK_WAIT_MS = 300;

type LockStore = {
  status?: string;
  set(
    key: string,
    value: string,
    mode: "PX",
    ms: number,
    nx: "NX"
  ): Promise<"OK" | null>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
};

const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

function within<T>(command: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Redis did not answer in time")),
      SWEEP_LOCK_WAIT_MS
    );
  });
  return Promise.race([command, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs a sweep on one server instance at a time. Every sweep is already safe to run twice (each unit of work is
 * claimed by a guarded write), so this only saves the second instance the duplicate work and keeps it from
 * competing for the same rows. If Redis is not ready, slow or down, the sweep runs without the lock, exactly as
 * it did before: a sweep must never stop because Redis is unreachable. Returns 0 when another instance holds it.
 */
export async function withSweepLock(
  name: string,
  run: () => Promise<number>,
  getStore: () => LockStore = () => redisClient as unknown as LockStore
): Promise<number> {
  const key = `sweep-lock:${name}`;
  const token = randomUUID();
  let store: LockStore | null = null;
  try {
    const candidate = getStore();
    if (candidate.status !== undefined && candidate.status !== "ready") {
      throw new Error("Redis is not ready");
    }
    const got = await within(
      candidate.set(key, token, "PX", SWEEP_LOCK_TTL_MS, "NX")
    );
    if (got !== "OK") {
      logger.info({ sweep: name }, "[Sweep lock] another instance is running this sweep, skipping");
      return 0;
    }
    store = candidate;
  } catch (err) {
    logger.warn({ err, sweep: name }, "[Sweep lock] unavailable, running without it");
  }
  try {
    return await run();
  } finally {
    if (store) {
      // Not waited for beyond the short limit; if it fails the lock frees itself when its time runs out.
      within(store.eval(RELEASE, 1, key, token)).catch(() => {});
    }
  }
}

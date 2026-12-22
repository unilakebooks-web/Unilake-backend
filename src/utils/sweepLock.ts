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

// Pushes the expiry out again, but only while the key still holds this holder's token.
const RENEW = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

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
 * it did before: a sweep must never stop because Redis is unreachable. Returns null when another instance holds it.
 * While the sweep runs, the lock is renewed every third of its time, so a sweep that takes longer than the lock's
 * time stays exclusive, and a holder that crashes frees it within the lock's time.
 */
export async function withSweepLock(
  name: string,
  run: () => Promise<number>,
  getStore: () => LockStore = () => redisClient as unknown as LockStore
): Promise<number | null> {
  const key = `sweep-lock:${name}`;
  const token = randomUUID();
  let store: LockStore | null = null;
  let heldBy: LockStore | null = null;
  try {
    const candidate = getStore();
    if (candidate.status !== undefined && candidate.status !== "ready") {
      throw new Error("Redis is not ready");
    }
    heldBy = candidate;
    const got = await within(
      candidate.set(key, token, "PX", SWEEP_LOCK_TTL_MS, "NX")
    );
    if (got !== "OK") {
      logger.info({ sweep: name }, "[Sweep lock] another instance is running this sweep, skipping");
      return null;
    }
    store = candidate;
  } catch (err) {
    // The lock may have been set although its answer did not arrive in time. Commands on one connection run in
    // order, so this release lands after that set and a late success does not hold the key for the full time.
    if (heldBy) within(heldBy.eval(RELEASE, 1, key, token)).catch(() => {});
    logger.warn({ err, sweep: name }, "[Sweep lock] unavailable, running without it");
  }
  let beat: NodeJS.Timeout | undefined;
  if (store) {
    const held = store;
    beat = setInterval(() => {
      within(held.eval(RENEW, 1, key, token, String(SWEEP_LOCK_TTL_MS)))
        .then((renewed) => {
          // Not ours any more (it ran out or was taken): nothing to renew.
          if (!renewed) clearInterval(beat);
        })
        .catch(() => {});
    }, SWEEP_LOCK_TTL_MS / 3);
    beat.unref();
  }
  try {
    return await run();
  } finally {
    clearInterval(beat);
    if (store) {
      // Not waited for beyond the short limit; if it fails the lock frees itself when its time runs out.
      within(store.eval(RELEASE, 1, key, token)).catch(() => {});
    }
  }
}

import { redisClient } from "../lib/redis.js";
import { logRedisProblem } from "../lib/redisLog.js";
import { withinLimit } from "./queueWait.js";

type ThrottleStore = {
  status?: string;
  set(
    key: string,
    value: string | number,
    ...args: (string | number)[]
  ): Promise<"OK" | null>;
  incr(key: string): Promise<number>;
  exists(key: string): Promise<number>;
  del(key: string): Promise<number>;
};

/**
 * Counters and cooldowns that every server instance shares, kept in Redis. They were per-instance memory, so with
 * several instances each one let a caller through on its own. Every function answers null (or does nothing) when
 * Redis is not ready, does not answer within the usual wait, or throws: the caller then carries on with the
 * in-memory count it always had, so a Redis outage never blocks or fails a request. Problems go through the
 * throttled Redis logger, so an outage is logged once a minute and not once per request.
 *
 * `getStore` is a function so that a missing client is just another failure to skip.
 */
const defaultStore = () => redisClient as unknown as ThrottleStore;

function readyStore(getStore: () => ThrottleStore): ThrottleStore {
  const store = getStore();
  // Nothing is sent while the connection is down or still coming up, so commands do not pile up in the client.
  if (store.status !== undefined && store.status !== "ready") {
    throw new Error("Redis is not ready");
  }
  return store;
}

function report(err: unknown): void {
  // Not ready is already reported by the Redis client itself; only a failed or slow command is new.
  if (err instanceof Error && err.message === "Redis is not ready") return;
  logRedisProblem(err, "shared-throttle");
}

/** Takes the key for `ttlMs` unless it is held. true: taken. false: held (by any instance). null: Redis unavailable. */
export async function claimShared(
  key: string,
  ttlMs: number,
  getStore: () => ThrottleStore = defaultStore
): Promise<boolean | null> {
  try {
    const got = await withinLimit(
      readyStore(getStore).set(key, 1, "PX", ttlMs, "NX")
    );
    return got === "OK";
  } catch (err) {
    report(err);
    return null;
  }
}

/** Frees a key taken with claimShared (a try that did nothing must not hold the next one back). Never throws. */
export function releaseShared(
  key: string,
  getStore: () => ThrottleStore = defaultStore
): void {
  try {
    withinLimit(readyStore(getStore).del(key)).catch(report);
  } catch (err) {
    report(err);
  }
}

/** Marks the key for `ttlMs`, whether or not it was held. Never throws. */
export function holdShared(
  key: string,
  ttlMs: number,
  getStore: () => ThrottleStore = defaultStore
): void {
  try {
    withinLimit(readyStore(getStore).set(key, 1, "PX", ttlMs)).catch(report);
  } catch (err) {
    report(err);
  }
}

/** true: the key is held. false: it is not. null: Redis unavailable. */
export async function isHeldShared(
  key: string,
  getStore: () => ThrottleStore = defaultStore
): Promise<boolean | null> {
  try {
    return (await withinLimit(readyStore(getStore).exists(key))) > 0;
  } catch (err) {
    report(err);
    return null;
  }
}

/**
 * Counts one hit in a window that starts at the first hit, and returns the count including this one. Null when
 * Redis is unavailable. Created with its expiry in one command (NX: only when it does not exist yet), so a crash
 * between two calls can never leave a counter that never expires; INCR is atomic across instances.
 */
export async function countShared(
  key: string,
  windowSeconds: number,
  getStore: () => ThrottleStore = defaultStore
): Promise<number | null> {
  try {
    const store = readyStore(getStore);
    await withinLimit(store.set(key, 0, "EX", windowSeconds, "NX"));
    return await withinLimit(store.incr(key));
  } catch (err) {
    report(err);
    return null;
  }
}

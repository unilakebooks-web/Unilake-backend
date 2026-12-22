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
  eval(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
};

// Counts and sets the expiry in one step on the server, so a key can never exist without one: it is set when the
// key is new, and also when an earlier run left a key with no expiry (TTL -1).
const COUNT = `local n = redis.call("incr", KEYS[1]) if n == 1 or redis.call("ttl", KEYS[1]) == -1 then redis.call("expire", KEYS[1], ARGV[1]) end return n`;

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
 * Redis is unavailable. One script does the count and the expiry together, so a crash or a slow answer between two
 * commands can never leave a counter that never expires; it is atomic across instances. One wait covers all of it.
 */
export async function countShared(
  key: string,
  windowSeconds: number,
  getStore: () => ThrottleStore = defaultStore
): Promise<number | null> {
  try {
    const n = await withinLimit(
      readyStore(getStore).eval(COUNT, 1, key, windowSeconds)
    );
    return Number(n);
  } catch (err) {
    report(err);
    return null;
  }
}

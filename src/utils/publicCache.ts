import type { Response } from "express";
import {
  PUBLIC_CACHE_LOAD_TIMEOUT_MS,
  PUBLIC_CACHE_MAX_ENTRIES,
  PUBLIC_CACHE_STALE_MS,
  PUBLIC_CACHE_TTL_MS,
  PUBLIC_CACHE_VERSION_BACKOFF_MS,
  PUBLIC_CACHE_VERSION_CHECK_MS,
  PUBLIC_CACHE_VERSION_KEY,
  PUBLIC_CACHE_VERSION_WAIT_MS,
  PUBLIC_LIST_CACHE_CONTROL,
} from "../config/publicCache.js";
import { logger } from "../lib/logger.js";
import { redisClient } from "../lib/redis.js";
import { createCacheVersionSync } from "./cacheVersion.js";
import { createTtlCache } from "./ttlCache.js";

const localCache = createTtlCache(
  PUBLIC_CACHE_TTL_MS,
  PUBLIC_CACHE_MAX_ENTRIES,
  PUBLIC_CACHE_LOAD_TIMEOUT_MS,
  PUBLIC_CACHE_STALE_MS,
  (err, key) =>
    logger.warn(
      { err, key },
      "Refreshing a kept public answer failed; the older answer is still served"
    )
);

const versionSync = createCacheVersionSync({
  getStore: () => redisClient,
  key: PUBLIC_CACHE_VERSION_KEY,
  onChange: () => localCache.clear(),
  checkEveryMs: PUBLIC_CACHE_VERSION_CHECK_MS,
  waitMs: PUBLIC_CACHE_VERSION_WAIT_MS,
  backoffMs: PUBLIC_CACHE_VERSION_BACKOFF_MS,
});

/**
 * Shared by the public read handlers. Never put anything about one visitor or one order in here.
 * Before a read it checks (at most once a second) whether another instance saw an admin change, and if so
 * empties this instance's answers too. `clear` empties this instance only; `clearEverywhere` also tells the others.
 */
export const publicCache = {
  ...localCache,
  get<T>(
    key: string,
    load: () => Promise<T>,
    keyStaleMs?: number
  ): Promise<T> {
    const waiting = versionSync.check();
    return waiting
      ? waiting.then(() => localCache.get(key, load, keyStaleMs))
      : localCache.get(key, load, keyStaleMs);
  },
  clearEverywhere() {
    localCache.clear();
    versionSync.bump();
  },
};

/** Call only once the answer is in hand, so that an error is never kept by a browser. */
export function allowShortBrowserCache(res: Response) {
  res.setHeader("Cache-Control", PUBLIC_LIST_CACHE_CONTROL);
}

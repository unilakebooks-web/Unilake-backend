import { logger } from "../lib/logger.js";

type VersionStore = {
  status?: string;
  get(key: string): Promise<string | null>;
  incr(key: string): Promise<number>;
};

/**
 * Lets several server instances empty their in-memory caches together. One small number lives in Redis:
 * `bump` raises it after a change, and `check` (called before a cache read) looks at it at most once per
 * `checkEveryMs` and runs `onChange` when it moved. Everything fails open: if Redis is not ready, does not
 * answer within `waitMs` or throws, the check is skipped for `backoffMs` and the caller carries on with
 * what its own cache holds, so a Redis outage never slows or breaks a read.
 *
 * `getStore` is a function so that a missing client is just another failure to skip.
 */
export function createCacheVersionSync(options: {
  getStore: () => VersionStore;
  key: string;
  onChange: () => void;
  checkEveryMs: number;
  waitMs: number;
  backoffMs: number;
}) {
  const { getStore, key, onChange, checkEveryMs, waitMs, backoffMs } = options;
  let known: string | null | undefined;
  let nextCheckAt = 0;
  let checking: Promise<void> | null = null;

  // Nothing is sent while the connection is down, so commands do not pile up in the client's queue.
  function readyStore(): VersionStore {
    const store = getStore();
    if (store.status !== undefined && store.status !== "ready") {
      throw new Error("Redis is not ready");
    }
    return store;
  }

  function withinWait<T>(command: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Redis did not answer in time")),
        waitMs
      );
    });
    return Promise.race([command, timeout]).finally(() => clearTimeout(timer));
  }

  async function look() {
    try {
      const version = await withinWait(readyStore().get(key));
      // The first look also empties: answers kept while Redis was unreachable may have missed a change.
      if (version !== known) {
        known = version;
        onChange();
      }
    } catch (err) {
      nextCheckAt = Date.now() + backoffMs;
      logger.debug({ err }, "Cache version check skipped");
    }
  }

  /** Returns null when nothing needs waiting for, so a cache hit stays as quick as before. */
  function check(): Promise<void> | null {
    if (checking) return checking;
    if (Date.now() < nextCheckAt) return null;
    nextCheckAt = Date.now() + checkEveryMs;
    checking = look().finally(() => {
      checking = null;
    });
    return checking;
  }

  /** Tells the other instances to empty. Not waited for: the change is already saved and must not fail on this. */
  function bump(): void {
    try {
      withinWait(readyStore().incr(key)).catch((err) => {
        logger.warn(
          { err },
          "Could not tell other instances to empty their public cache; they will catch up by expiry"
        );
      });
    } catch (err) {
      logger.warn(
        { err },
        "Could not tell other instances to empty their public cache; they will catch up by expiry"
      );
    }
  }

  return { check, bump };
}

type Entry = {
  value: unknown;
  expiresAt: number;
  // After `expiresAt` the value is still handed out until this time, while one reload refreshes it.
  staleUntil: number;
  // Set once a reload of this stale value has failed, so the failure is reported once rather than per visitor.
  reloadFailed?: boolean;
};

/**
 * A small in-memory cache with expiry and a size cap. Callers that miss the same key together share one
 * load. A failed load is not kept. A load still running after `loadTimeoutMs` is no longer shared or kept,
 * though those already waiting for it still get its answer. `clear` also forgets loads still running, so an answer read before a
 * change is never stored after it.
 *
 * With `staleMs` above zero, an expired answer is still handed out for that much longer while exactly one
 * background load refreshes it, so visitors do not queue behind the database each time an answer expires. If that
 * load fails the old answer stays in use (the next try waits one `ttlMs`) and `onReloadError` is told once. `clear`
 * removes stale answers too. A key with no answer at all is loaded as before, and callers share that load.
 *
 * `get` can be given its own stale window for one key (0 turns it off for that key), for answers that must
 * not be served long past their expiry.
 *
 * The cache lives in the memory of one server instance. An admin change empties it only on the instance that
 * handled the change, so the stale window assumes a single instance, or accepts that another instance may
 * show an older answer for up to the time to live plus the stale window.
 */
export function createTtlCache(
  ttlMs: number,
  maxEntries: number,
  loadTimeoutMs = 5_000,
  staleMs = 0,
  onReloadError?: (err: unknown, key: string) => void
) {
  const entries = new Map<string, Entry>();
  const loading = new Map<string, Promise<unknown>>();

  function get<T>(
    key: string,
    load: () => Promise<T>,
    keyStaleMs = staleMs
  ): Promise<T> {
    if (ttlMs <= 0) return load();

    const entry = entries.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      return Promise.resolve(entry.value as T);
    }

    if (entry && entry.staleUntil > Date.now()) {
      if (!loading.has(key)) {
        startLoad(key, async () => load(), keyStaleMs).catch((err) => {
          // Cleared or replaced meanwhile: nothing stale is left to protect.
          if (entries.get(key) !== entry) return;
          if (!entry.reloadFailed) {
            entry.reloadFailed = true;
            onReloadError?.(err, key);
          }
          entry.expiresAt = Math.min(Date.now() + ttlMs, entry.staleUntil);
        });
      }
      return Promise.resolve(entry.value as T);
    }

    const running = loading.get(key);
    if (running) return running as Promise<T>;

    return startLoad(key, load, keyStaleMs);
  }

  function startLoad<T>(
    key: string,
    load: () => Promise<T>,
    keyStaleMs: number
  ): Promise<T> {
    const promise: Promise<T> = load().then(
      (value) => {
        clearTimeout(timer);
        if (loading.get(key) !== promise) return value;
        loading.delete(key);
        // Delete first so a refreshed key counts as the newest one.
        entries.delete(key);
        const now = Date.now();
        entries.set(key, {
          value,
          expiresAt: now + ttlMs,
          staleUntil: now + ttlMs + keyStaleMs,
        });
        if (entries.size > maxEntries) {
          entries.delete(entries.keys().next().value as string);
        }
        return value;
      },
      (err) => {
        clearTimeout(timer);
        if (loading.get(key) === promise) loading.delete(key);
        throw err;
      }
    );
    loading.set(key, promise);
    const timer = setTimeout(() => {
      if (loading.get(key) === promise) loading.delete(key);
    }, loadTimeoutMs);
    timer.unref();
    return promise;
  }

  function clear() {
    entries.clear();
    loading.clear();
  }

  return { get, clear, size: () => entries.size };
}

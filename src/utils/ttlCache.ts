type Entry = { value: unknown; expiresAt: number };

/**
 * A small in-memory cache with expiry and a size cap. Callers that miss the same key together share one
 * load. A failed load is not kept. `clear` also forgets loads still running, so an answer read before a
 * change is never stored after it.
 */
export function createTtlCache(ttlMs: number, maxEntries: number) {
  const entries = new Map<string, Entry>();
  const loading = new Map<string, Promise<unknown>>();

  function get<T>(key: string, load: () => Promise<T>): Promise<T> {
    if (ttlMs <= 0) return load();

    const entry = entries.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      return Promise.resolve(entry.value as T);
    }

    const running = loading.get(key);
    if (running) return running as Promise<T>;

    const promise: Promise<T> = load().then(
      (value) => {
        if (loading.get(key) !== promise) return value;
        loading.delete(key);
        // Delete first so a refreshed key counts as the newest one.
        entries.delete(key);
        entries.set(key, { value, expiresAt: Date.now() + ttlMs });
        if (entries.size > maxEntries) {
          entries.delete(entries.keys().next().value as string);
        }
        return value;
      },
      (err) => {
        if (loading.get(key) === promise) loading.delete(key);
        throw err;
      }
    );
    loading.set(key, promise);
    return promise;
  }

  function clear() {
    entries.clear();
    loading.clear();
  }

  return { get, clear, size: () => entries.size };
}

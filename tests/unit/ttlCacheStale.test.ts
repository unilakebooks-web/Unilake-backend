import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTtlCache } from "../../src/utils/ttlCache.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const TTL = 1000;
const STALE = 5000;

function make(max = 10) {
  const onError = vi.fn();
  const cache = createTtlCache(TTL, max, 5_000, STALE, onError);
  return { cache, onError };
}

/** A load whose answer the test hands over later. */
function pending<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("a cache that serves an expired answer while it refreshes", () => {
  it("serves a fresh answer without loading", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a");
    const load = vi.fn().mockResolvedValue("b");
    vi.advanceTimersByTime(TTL - 1);
    expect(await cache.get("k", load)).toBe("a");
    expect(load).not.toHaveBeenCalled();
  });

  it("serves the old answer at once when expired, and the new one after the reload", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    const reload = pending<string>();
    const load = vi.fn(() => reload.promise);
    expect(await cache.get("k", load)).toBe("a");
    expect(load).toHaveBeenCalledTimes(1);
    // Still reloading: still the old answer, and no second load.
    expect(await cache.get("k", load)).toBe("a");
    expect(load).toHaveBeenCalledTimes(1);
    reload.resolve("b");
    await vi.advanceTimersByTimeAsync(0);
    const unused = vi.fn();
    expect(await cache.get("k", unused)).toBe("b");
    expect(unused).not.toHaveBeenCalled();
  });

  it("starts exactly one reload for 50 callers on an expired answer", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    const reload = pending<string>();
    const load = vi.fn(() => reload.promise);
    const answers = await Promise.all(
      Array.from({ length: 50 }, () => cache.get("k", load))
    );
    expect(new Set(answers)).toEqual(new Set(["a"]));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("waits for a fresh load once the answer is older than the extra time", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + STALE);
    expect(await cache.get("k", async () => "b")).toBe("b");
  });

  it("with no answer at all, callers share one load as before", async () => {
    const { cache } = make();
    const first = pending<string>();
    const load = vi.fn(() => first.promise);
    const all = Promise.all([
      cache.get("k", load),
      cache.get("k", load),
      cache.get("k", load),
    ]);
    first.resolve("a");
    expect(await all).toEqual(["a", "a", "a"]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps serving the old answer when the reload fails, and reports it once", async () => {
    const { cache, onError } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    const failing = vi.fn().mockRejectedValue(new Error("database away"));
    expect(await cache.get("k", failing)).toBe("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe("k");
    // The next try waits one time period, so a broken database is not hit by every visitor.
    expect(await cache.get("k", failing)).toBe("a");
    expect(failing).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(TTL + 1);
    expect(await cache.get("k", failing)).toBe("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("recovers on the next try after a failed reload", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    await cache.get("k", () => Promise.reject(new Error("away")));
    await vi.advanceTimersByTimeAsync(TTL + 1);
    expect(await cache.get("k", async () => "b")).toBe("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(await cache.get("k", async () => "unused")).toBe("b");
  });

  it("stops serving the old answer after the extra time even if every reload failed", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    await cache.get("k", () => Promise.reject(new Error("away")));
    await vi.advanceTimersByTimeAsync(STALE);
    await expect(
      cache.get("k", () => Promise.reject(new Error("still away")))
    ).rejects.toThrow("still away");
  });

  it("survives a load that throws before it returns anything", async () => {
    const { cache, onError } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    const throwing = vi.fn(() => {
      throw new Error("bad load");
    });
    expect(await cache.get("k", throwing as never)).toBe("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("clear removes the old answers too, so nothing from before a change is served", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    cache.clear();
    expect(cache.size()).toBe(0);
    expect(await cache.get("k", async () => "after")).toBe("after");
  });

  it("clear during a reload: the answer read before the change is never kept", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    const reload = pending<string>();
    expect(await cache.get("k", () => reload.promise)).toBe("a");
    cache.clear();
    const fresh = cache.get("k", async () => "after");
    reload.resolve("before");
    await vi.advanceTimersByTimeAsync(0);
    expect(await fresh).toBe("after");
    expect(await cache.get("k", async () => "unused")).toBe("after");
  });

  it("clear during a failing reload does not bring the old answer back", async () => {
    const { cache, onError } = make();
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL + 1);
    const reload = pending<string>();
    await cache.get("k", () => reload.promise);
    cache.clear();
    reload.reject(new Error("away"));
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.size()).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  });

  it("never holds more than the cap, stale answers included", async () => {
    const { cache } = make(3);
    for (let i = 0; i < 20; i++) {
      await cache.get(`k${i}`, async () => i);
      vi.advanceTimersByTime(TTL + 1);
    }
    expect(cache.size()).toBe(3);
    // The newest kept answer is stale: served at once, refreshed behind.
    expect(await cache.get("k19", async () => "new")).toBe(19);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.size()).toBe(3);
    expect(await cache.get("k19", async () => "unused")).toBe("new");
    // The oldest was dropped: loaded fresh.
    expect(await cache.get("k0", async () => "again")).toBe("again");
  });

  it("keeps today's behaviour when no extra time is given", async () => {
    const cache = createTtlCache(TTL, 10);
    await cache.get("k", async () => "a");
    vi.advanceTimersByTime(TTL);
    expect(await cache.get("k", async () => "b")).toBe("b");
  });

  it("is off when the time is zero, whatever the extra time", async () => {
    const cache = createTtlCache(0, 10, 5_000, STALE);
    const load = vi.fn().mockResolvedValue("a");
    await cache.get("k", load);
    await cache.get("k", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("uses a stale window given for one call instead of the cache's own", async () => {
    const { cache } = make();
    await cache.get("short", async () => "a", 2000);
    await cache.get("none", async () => "a", 0);
    await cache.get("default", async () => "a");
    vi.advanceTimersByTime(TTL + 2001);
    // Past its own short window: waits for the fresh answer.
    expect(await cache.get("short", async () => "b", 2000)).toBe("b");
    // No window: waits for the fresh answer at once after expiry.
    vi.advanceTimersByTime(TTL + 1);
    expect(await cache.get("none", async () => "b", 0)).toBe("b");
    // No override: the cache's own window still applies.
    const load = vi.fn().mockResolvedValue("b");
    expect(await cache.get("default", load)).toBe("a");
  });

  it("serves the old answer inside the short window of a call", async () => {
    const { cache } = make();
    await cache.get("k", async () => "a", 2000);
    vi.advanceTimersByTime(TTL + 1000);
    expect(await cache.get("k", async () => "b", 2000)).toBe("a");
  });
});

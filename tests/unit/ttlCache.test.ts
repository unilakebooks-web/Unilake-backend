import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTtlCache } from "../../src/utils/ttlCache.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createTtlCache", () => {
  it("loads once, serves the kept answer, then loads again after expiry", async () => {
    const cache = createTtlCache(1000, 10);
    const load = vi.fn().mockResolvedValueOnce("a").mockResolvedValueOnce("b");
    expect(await cache.get("k", load)).toBe("a");
    vi.advanceTimersByTime(999);
    expect(await cache.get("k", load)).toBe("a");
    vi.advanceTimersByTime(1);
    expect(await cache.get("k", load)).toBe("b");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps an empty answer such as null", async () => {
    const cache = createTtlCache(1000, 10);
    const load = vi.fn().mockResolvedValue(null);
    await cache.get("k", load);
    expect(await cache.get("k", load)).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not keep a failure", async () => {
    const cache = createTtlCache(1000, 10);
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue("ok");
    await expect(cache.get("k", load)).rejects.toThrow("down");
    expect(await cache.get("k", load)).toBe("ok");
  });

  it("shares one load between 50 callers on an expired key", async () => {
    const cache = createTtlCache(1000, 10);
    await cache.get("k", async () => "old");
    vi.advanceTimersByTime(1001);
    const load = vi.fn().mockResolvedValue("new");
    const answers = await Promise.all(
      Array.from({ length: 50 }, () => cache.get("k", load))
    );
    expect(new Set(answers)).toEqual(new Set(["new"]));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps different keys apart", async () => {
    const cache = createTtlCache(1000, 10);
    expect(await cache.get("faqs:HOME", async () => "home")).toBe("home");
    expect(await cache.get("faqs:COMIC", async () => "comic")).toBe("comic");
  });

  it("never holds more than the cap, dropping the oldest", async () => {
    const cache = createTtlCache(1000, 3);
    for (let i = 0; i < 10000; i++) await cache.get(`k${i}`, async () => i);
    expect(cache.size()).toBe(3);
    const load = vi.fn().mockResolvedValue("again");
    expect(await cache.get("k0", load)).toBe("again");
    expect(await cache.get("k9999", load)).toBe(9999);
  });

  it("does not keep an answer that was being read while the cache was cleared", async () => {
    const cache = createTtlCache(1000, 10);
    let finish!: (value: string) => void;
    const stale = cache.get(
      "k",
      () => new Promise<string>((r) => (finish = r))
    );
    cache.clear();
    const fresh = cache.get("k", async () => "after");
    finish("before");
    expect(await stale).toBe("before");
    expect(await fresh).toBe("after");
    expect(await cache.get("k", async () => "unused")).toBe("after");
  });

  it("is off when the time is zero", async () => {
    const cache = createTtlCache(0, 10);
    const load = vi.fn().mockResolvedValue("a");
    await cache.get("k", load);
    await cache.get("k", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("stops sharing a load that hangs, and never keeps its late answer", async () => {
    const cache = createTtlCache(60_000, 10, 5000);
    let finish!: (value: string) => void;
    const load = vi.fn(() => new Promise<string>((r) => (finish = r)));
    const first = cache.get("k", load);
    vi.advanceTimersByTime(4999);
    const second = cache.get("k", load);
    expect(load).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(await cache.get("k", async () => "new")).toBe("new");
    finish("late");
    expect(await first).toBe("late");
    expect(await second).toBe("late");
    expect(await cache.get("k", async () => "unused")).toBe("new");
  });
});

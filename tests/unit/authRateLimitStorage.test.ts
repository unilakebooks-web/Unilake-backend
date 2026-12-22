import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));

import { createAuthRateLimitStorage } from "../../src/utils/authRateLimitStorage.js";

const rule = { window: 10, max: 3 };

describe("auth rate limit storage", () => {
  it("allows up to the maximum on the shared count, then refuses with the window", async () => {
    let n = 0;
    const count = vi.fn(async () => ++n);
    const storage = createAuthRateLimitStorage(count);
    for (let i = 0; i < 3; i++) {
      expect(await storage.consume("1.2.3.4|/sign-in/email", rule)).toEqual({
        allowed: true,
        retryAfter: null,
      });
    }
    expect(await storage.consume("1.2.3.4|/sign-in/email", rule)).toEqual({
      allowed: false,
      retryAfter: 10,
    });
    const [key, window] = count.mock.calls[0] as unknown as [string, number];
    expect(key).toMatch(/^auth-rate:[0-9a-f]{32}$/);
    expect(window).toBe(10);
  });

  it("uses one key for one caller and path, and another for another", async () => {
    const count = vi.fn(async () => 1);
    const storage = createAuthRateLimitStorage(count);
    await storage.consume("a|/x", rule);
    await storage.consume("a|/x", rule);
    await storage.consume("b|/x", rule);
    const keys = count.mock.calls.map((c) => (c as unknown as [string])[0]);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("counts in memory when Redis is unavailable, and still refuses past the maximum", async () => {
    const storage = createAuthRateLimitStorage(async () => null);
    for (let i = 0; i < 3; i++) {
      expect((await storage.consume("k", rule)).allowed).toBe(true);
    }
    const refused = await storage.consume("k", rule);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfter).toBeGreaterThan(0);
    expect((await storage.consume("other", rule)).allowed).toBe(true);
  });

  it("starts a new in-memory window after the window passes", async () => {
    vi.useFakeTimers();
    const storage = createAuthRateLimitStorage(async () => null);
    for (let i = 0; i < 3; i++) await storage.consume("k", rule);
    expect((await storage.consume("k", rule)).allowed).toBe(false);
    vi.advanceTimersByTime(10_500);
    expect((await storage.consume("k", rule)).allowed).toBe(true);
    vi.useRealTimers();
  });
});

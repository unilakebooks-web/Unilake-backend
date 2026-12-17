import { describe, it, expect, vi, beforeEach } from "vitest";

// An in-memory stand-in for the Redis commands the limiter uses. `failNext`
// makes the next command reject; `hang` makes commands never answer.
const redis = vi.hoisted(() => {
  const store = new Map<string, number>();
  const expiries = new Map<string, number>();
  const state = { failNext: false, hang: false };
  const check = async () => {
    if (state.hang) await new Promise(() => {});
    if (state.failNext) {
      state.failNext = false;
      throw new Error("redis down");
    }
  };
  return {
    store,
    expiries,
    state,
    client: {
      set: async (
        key: string,
        value: number,
        _ex: string,
        seconds: number,
        nx: string
      ) => {
        await check();
        if (nx === "NX" && store.has(key)) return null;
        store.set(key, value);
        expiries.set(key, seconds);
        return "OK";
      },
      incr: async (key: string) => {
        await check();
        const next = (store.get(key) ?? 0) + 1;
        store.set(key, next);
        return next;
      },
      ttl: async (key: string) => {
        await check();
        return expiries.get(key) ?? -2;
      },
    },
  };
});
const logger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("../../src/config/env.js", () => ({
  config: { dailyPreviewJobCap: 600 },
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: redis.client }));
vi.mock("../../src/lib/logger.js", () => ({ logger }));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyPreviewCapAlert: vi.fn(),
}));

import { hitLimit, normaliseAddress } from "../../src/utils/usageLimiter.js";

describe("hitLimit", () => {
  beforeEach(() => {
    redis.store.clear();
    redis.expiries.clear();
    redis.state.failNext = false;
    redis.state.hang = false;
    vi.clearAllMocks();
  });

  it("allows up to the maximum and refuses the next one", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await hitLimit("t", "a", 3, 60)).allowed).toBe(true);
    }
    const refused = await hitLimit("t", "a", 3, 60);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBe(60);
  });

  it("counts each subject and each name separately", async () => {
    await hitLimit("t", "a", 1, 60);
    expect((await hitLimit("t", "b", 1, 60)).allowed).toBe(true);
    expect((await hitLimit("u", "a", 1, 60)).allowed).toBe(true);
  });

  it("starts again once the window has passed (the key has expired)", async () => {
    await hitLimit("t", "a", 1, 60);
    expect((await hitLimit("t", "a", 1, 60)).allowed).toBe(false);
    redis.store.clear(); // Redis removed the key at its expiry
    expect((await hitLimit("t", "a", 1, 60)).allowed).toBe(true);
  });

  it("creates every counter with an expiry", async () => {
    await hitLimit("t", "a", 1, 90);
    expect(redis.expiries.get("usage:t:a")).toBe(90);
  });

  it("lets exactly the maximum through under 50 parallel calls", async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, () => hitLimit("t", "a", 20, 60))
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
  });

  it("allows the request and logs a warning when Redis fails", async () => {
    redis.state.failNext = true;
    expect((await hitLimit("t", "a", 1, 60)).allowed).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("creates no key for a subject that is not plain", async () => {
    for (const subject of ["a b", "x;y", "é", "", "a".repeat(65)]) {
      expect((await hitLimit("t", subject, 1, 60)).allowed).toBe(true);
      expect((await hitLimit("t", subject, 1, 60)).allowed).toBe(true);
    }
    expect(redis.store.size).toBe(0);
    expect(logger.debug).toHaveBeenCalled();
    expect((await hitLimit("t", "a".repeat(64), 1, 60)).allowed).toBe(true);
    expect(redis.store.size).toBe(1);
  });

  it("limits an IPv6 network key, which ends in /64", async () => {
    const subject = normaliseAddress("2401:4900:1c5a:3b2::7")!;
    expect((await hitLimit("t", subject, 2, 60)).allowed).toBe(true);
    expect((await hitLimit("t", subject, 2, 60)).allowed).toBe(true);
    expect((await hitLimit("t", subject, 2, 60)).allowed).toBe(false);
  });

  it("allows the request when Redis does not answer in time", async () => {
    redis.state.hang = true;
    const result = await hitLimit("t", "a", 1, 60);
    expect(result.allowed).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("normaliseAddress", () => {
  it("keeps an IPv4 address", () => {
    expect(normaliseAddress("203.0.113.7")).toBe("203.0.113.7");
  });

  it("maps an IPv4-mapped IPv6 address to the IPv4 address", () => {
    expect(normaliseAddress("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normaliseAddress("::FFFF:cb00:7107")).toBe("203.0.113.7");
  });

  it("reduces IPv6 addresses to their /64", () => {
    const a = normaliseAddress("2401:4900:1c5a:3b2::1");
    const b = normaliseAddress("2401:4900:1c5a:3b2:aaaa:bbbb:cccc:dddd");
    expect(a).toBe("2401:4900:1c5a:3b2::/64");
    expect(b).toBe(a);
  });

  it("gives different /64 networks different keys", () => {
    expect(normaliseAddress("2401:4900:1c5a:3b2::1")).not.toBe(
      normaliseAddress("2401:4900:1c5a:3b3::1")
    );
  });

  it("writes one network one way whatever the spelling", () => {
    expect(normaliseAddress("2001:0DB8:0000:0000:0000:0000:0000:0001")).toBe(
      normaliseAddress("2001:db8::1")
    );
    expect(normaliseAddress("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });

  it("ignores a zone suffix", () => {
    expect(normaliseAddress("fe80::1%eth0")).toBe(normaliseAddress("fe80::1"));
  });

  it("returns null when there is no usable address", () => {
    expect(normaliseAddress(undefined)).toBeNull();
    expect(normaliseAddress("")).toBeNull();
    expect(normaliseAddress("not an address")).toBeNull();
    expect(normaliseAddress("1:2:3")).toBeNull();
    expect(normaliseAddress("1::2::3")).toBeNull();
  });
});

describe("normaliseAddress through the limiter", () => {
  beforeEach(() => {
    redis.store.clear();
    redis.expiries.clear();
    redis.state.failNext = false;
    redis.state.hang = false;
    vi.clearAllMocks();
  });

  it.each(["::1", "::ffff:1.2.3.4", "2001:db8::1", "::", "::1.2.3.4"])(
    "gives %s a usable key that is limited on the second call",
    async (address) => {
      const subject = normaliseAddress(address);
      expect(subject).not.toBeNull();
      expect((await hitLimit("t", subject!, 1, 60)).allowed).toBe(true);
      expect((await hitLimit("t", subject!, 1, 60)).allowed).toBe(false);
    }
  );

  it("shares one key between ::ffff:1.2.3.4 and 1.2.3.4", async () => {
    expect(normaliseAddress("::ffff:1.2.3.4")).toBe(
      normaliseAddress("1.2.3.4")
    );
    await hitLimit("t", normaliseAddress("1.2.3.4")!, 1, 60);
    expect(
      (await hitLimit("t", normaliseAddress("::ffff:1.2.3.4")!, 1, 60)).allowed
    ).toBe(false);
  });
});

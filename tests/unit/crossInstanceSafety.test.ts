import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Hermetic: no .env, no Redis connection and no real logger.
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));

import { createCacheVersionSync } from "../../src/utils/cacheVersion.js";
import { createTtlCache } from "../../src/utils/ttlCache.js";
import { withSweepLock } from "../../src/utils/sweepLock.js";
import {
  publishToOtherInstances,
  startSessionEventBridge,
} from "../../src/websocket/crossInstance.js";

// A stand-in for the shared Redis: one set of values, used by two "instances".
function fakeRedis() {
  const values = new Map<string, string>();
  return {
    status: "ready",
    values,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    incr: vi.fn(async (key: string) => {
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, String(next));
      return next;
    }),
  };
}

function instance(store: ReturnType<typeof fakeRedis> | (() => never)) {
  const cache = createTtlCache(30_000, 50, 5_000, 300_000);
  const sync = createCacheVersionSync({
    getStore: typeof store === "function" ? store : () => store,
    key: "v",
    onChange: () => cache.clear(),
    checkEveryMs: 1000,
    waitMs: 150,
    backoffMs: 5000,
  });
  const get = async (load: () => Promise<string>) => {
    await sync.check();
    return cache.get("k", load);
  };
  return { cache, sync, get };
}

describe("emptying the public cache on every instance", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("an admin change on one instance empties the other within a second", async () => {
    const redis = fakeRedis();
    const a = instance(redis);
    const b = instance(redis);
    let db = "old";
    const load = async () => db;

    expect(await a.get(load)).toBe("old");
    expect(await b.get(load)).toBe("old");

    db = "new";
    a.cache.clear();
    a.sync.bump();
    await vi.advanceTimersByTimeAsync(0);

    // Inside the check interval B still answers from its own cache.
    expect(await b.get(load)).toBe("old");
    await vi.advanceTimersByTimeAsync(1001);
    expect(await b.get(load)).toBe("new");
    expect(await a.get(load)).toBe("new");
  });

  it("looks at Redis at most once per interval", async () => {
    const redis = fakeRedis();
    const a = instance(redis);
    await a.get(async () => "x");
    await a.get(async () => "x");
    await a.get(async () => "x");
    expect(redis.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1001);
    await a.get(async () => "x");
    expect(redis.get).toHaveBeenCalledTimes(2);
  });

  it("keeps answering from its own cache when Redis does not answer", async () => {
    const redis = fakeRedis();
    redis.get = vi.fn(() => new Promise<string | null>(() => {}));
    const a = instance(redis);
    let reads = 0;
    const load = async () => `v${++reads}`;
    const first = a.get(load);
    await vi.advanceTimersByTimeAsync(151);
    expect(await first).toBe("v1");
    // Skipped for the backoff time: no further waiting and no further Redis calls.
    expect(await a.get(load)).toBe("v1");
    expect(redis.get).toHaveBeenCalledTimes(1);
  });

  it("does not send anything while the connection is not ready or missing", async () => {
    const redis = fakeRedis();
    redis.status = "reconnecting";
    const a = instance(redis);
    expect(await a.get(async () => "x")).toBe("x");
    a.sync.bump();
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.incr).not.toHaveBeenCalled();

    const gone = instance(() => {
      throw new Error("no client");
    });
    expect(await gone.get(async () => "y")).toBe("y");
    expect(() => gone.sync.bump()).not.toThrow();
  });

  it("a failed bump does not throw", async () => {
    const redis = fakeRedis();
    redis.incr = vi.fn(async () => {
      throw new Error("down");
    });
    const a = instance(redis);
    expect(() => a.sync.bump()).not.toThrow();
    await vi.advanceTimersByTimeAsync(10);
  });
});

describe("sweep lock", () => {
  function lockStore(held = false) {
    const keys = new Map<string, string>();
    if (held) keys.set("sweep-lock:s", "someone-else");
    return {
      status: "ready",
      keys,
      set: vi.fn(async (key: string, value: string) => {
        if (keys.has(key)) return null;
        keys.set(key, value);
        return "OK" as const;
      }),
      eval: vi.fn(async (_s: string, _n: number, key: string, token: string) => {
        if (keys.get(key) === token) keys.delete(key);
        return 1;
      }),
    };
  }

  it("runs when free and releases afterwards", async () => {
    const store = lockStore();
    const run = vi.fn(async () => 3);
    expect(await withSweepLock("s", run, () => store)).toBe(3);
    expect(run).toHaveBeenCalledOnce();
    await new Promise((r) => setTimeout(r, 5));
    expect(store.keys.size).toBe(0);
  });

  it("skips when another instance holds it", async () => {
    const store = lockStore(true);
    const run = vi.fn(async () => 3);
    expect(await withSweepLock("s", run, () => store)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(store.keys.get("sweep-lock:s")).toBe("someone-else");
  });

  it("two instances starting together run it once", async () => {
    const store = lockStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const run = vi.fn(async () => {
      await gate;
      return 1;
    });
    const first = withSweepLock("s", run, () => store);
    const second = withSweepLock("s", run, () => store);
    expect(await second).toBeNull();
    release();
    expect(await first).toBe(1);
    expect(run).toHaveBeenCalledOnce();
  });

  it("runs without the lock when Redis is down, and still releases nothing", async () => {
    const run = vi.fn(async () => 2);
    const down = {
      status: "reconnecting",
      set: vi.fn(),
      eval: vi.fn(),
    };
    expect(await withSweepLock("s", run, () => down as never)).toBe(2);
    expect(down.set).not.toHaveBeenCalled();
    expect(down.eval).not.toHaveBeenCalled();
    const broken = {
      set: vi.fn(async () => {
        throw new Error("boom");
      }),
      eval: vi.fn(),
    };
    expect(await withSweepLock("s", run, () => broken as never)).toBe(2);
  });

  it("renews the lock so a sweep three times its time stays exclusive, then stops renewing", async () => {
    vi.useFakeTimers();
    try {
      const TTL = 120_000;
      const store = lockStore();
      const renew = vi.fn(async (_s: string, _n: number, key: string, token: string) => {
        return store.keys.get(key) === token ? 1 : 0;
      });
      const evalFn = vi.fn(async (script: string, n: number, key: string, token: string, ms?: string) => {
        if (ms !== undefined) return renew(script, n, key, token);
        return store.eval(script, n, key, token);
      });
      const withEval = { ...store, eval: evalFn };
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const first = withSweepLock("s", async () => (await gate, 1), () => withEval);
      await vi.advanceTimersByTimeAsync(0);
      // Three times the lock's time: renewed each third, and a second instance is still turned away.
      await vi.advanceTimersByTimeAsync(TTL * 3);
      expect(renew.mock.calls.length).toBeGreaterThanOrEqual(8);
      expect(evalFn.mock.calls.find((c) => c[4] !== undefined)?.[4]).toBe(String(TTL));
      expect(await withSweepLock("s", async () => 9, () => withEval)).toBeNull();
      release();
      expect(await first).toBe(1);
      const calls = renew.mock.calls.length;
      await vi.advanceTimersByTimeAsync(TTL * 3);
      expect(renew.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops renewing once the lock is no longer its own", async () => {
    vi.useFakeTimers();
    try {
      const store = lockStore();
      const renewals = vi.fn();
      const evalFn = vi.fn(async (_s: string, _n: number, key: string, token: string, ms?: string) => {
        if (ms === undefined) return store.eval(_s, _n, key, token);
        renewals();
        return store.keys.get(key) === token ? 1 : 0;
      });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const first = withSweepLock("s", async () => (await gate, 1), () => ({ ...store, eval: evalFn }));
      await vi.advanceTimersByTimeAsync(0);
      store.keys.set("sweep-lock:s", "someone-else");
      await vi.advanceTimersByTimeAsync(120_000 * 3);
      expect(renewals).toHaveBeenCalledTimes(1);
      release();
      await first;
      expect(store.keys.get("sweep-lock:s")).toBe("someone-else");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go of a lock whose answer did not arrive in time", async () => {
    vi.useFakeTimers();
    try {
      const evalFn = vi.fn(async (..._args: unknown[]) => 1);
      const slow = {
        status: "ready",
        set: vi.fn(() => new Promise<"OK" | null>(() => {})),
        eval: evalFn,
      };
      const run = vi.fn(async () => 5);
      const result = withSweepLock("s", run, () => slow);
      await vi.advanceTimersByTimeAsync(400);
      expect(await result).toBe(5);
      expect(evalFn).toHaveBeenCalledTimes(1);
      expect(String(evalFn.mock.calls[0]?.[0])).toContain("del");
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the lock when the sweep throws", async () => {
    const store = lockStore();
    await expect(
      withSweepLock("s", async () => {
        throw new Error("sweep failed");
      }, () => store)
    ).rejects.toThrow("sweep failed");
    await new Promise((r) => setTimeout(r, 5));
    expect(store.keys.size).toBe(0);
  });
});

describe("session events between instances", () => {
  it("publishes with this instance's mark and skips it when it comes back", () => {
    const published: string[] = [];
    publishToOtherInstances("s1", '{"type":"x"}', () => ({
      status: "ready",
      publish: async (_c: string, m: string) => {
        published.push(m);
        return 1;
      },
    }));
    expect(published).toHaveLength(1);

    const listeners: Record<string, (...a: any[]) => void> = {};
    const subscriber = {
      on: (e: string, l: (...a: any[]) => void) => (listeners[e] = l),
      subscribe: vi.fn(async () => 1),
      quit: vi.fn(async () => "OK"),
      disconnect: vi.fn(),
    };
    const deliver = vi.fn();
    const stop = startSessionEventBridge(deliver, () => ({
      duplicate: () => subscriber,
    }));
    expect(subscriber.subscribe).toHaveBeenCalledWith("ws:session-events");

    // Its own message: ignored.
    listeners.message!("ws:session-events", published[0]);
    expect(deliver).not.toHaveBeenCalled();

    // Another instance's message: handed to the local sockets.
    const foreign = JSON.stringify({ from: "other", sessionId: "s2", message: '{"type":"y"}' });
    listeners.message!("ws:session-events", foreign);
    expect(deliver).toHaveBeenCalledWith("s2", '{"type":"y"}');

    // Garbage is ignored.
    listeners.message!("ws:session-events", "not json");
    expect(deliver).toHaveBeenCalledOnce();

    stop();
    expect(subscriber.quit).toHaveBeenCalled();
  });

  it("does nothing and does not throw when Redis is not ready or missing", () => {
    const publish = vi.fn();
    expect(() =>
      publishToOtherInstances("s", "m", () => ({ status: "connecting", publish }) as never)
    ).not.toThrow();
    expect(publish).not.toHaveBeenCalled();
    expect(() =>
      publishToOtherInstances("s", "m", () => {
        throw new Error("no client");
      })
    ).not.toThrow();
    const stop = startSessionEventBridge(vi.fn(), () => {
      throw new Error("no client");
    });
    expect(() => stop()).not.toThrow();
  });
});

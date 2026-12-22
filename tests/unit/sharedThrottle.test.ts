import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
const logged = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/redisLog.js", () => ({
  logRedisProblem: (...args: unknown[]) => logged(...args),
}));

import {
  claimShared,
  countShared,
  holdShared,
  isHeldShared,
  releaseShared,
} from "../../src/utils/sharedThrottle.js";

const never = () => new Promise<never>(() => {});

function store(overrides: Record<string, unknown> = {}) {
  return {
    status: "ready",
    set: vi.fn().mockResolvedValue("OK"),
    incr: vi.fn().mockResolvedValue(1),
    exists: vi.fn().mockResolvedValue(0),
    del: vi.fn().mockResolvedValue(1),
    ...overrides,
  } as any;
}

afterEach(() => {
  vi.useRealTimers();
  logged.mockClear();
});

describe("claimShared", () => {
  it("takes a free key with SET NX PX", async () => {
    const s = store();
    expect(await claimShared("k", 3000, () => s)).toBe(true);
    expect(s.set).toHaveBeenCalledWith("k", 1, "PX", 3000, "NX");
  });

  it("says false when another instance holds the key", async () => {
    const s = store({ set: vi.fn().mockResolvedValue(null) });
    expect(await claimShared("k", 3000, () => s)).toBe(false);
  });

  it("says null without sending anything while Redis is not ready", async () => {
    const s = store({ status: "reconnecting" });
    expect(await claimShared("k", 3000, () => s)).toBeNull();
    expect(s.set).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it("says null and logs through the throttled logger when the command fails", async () => {
    const s = store({ set: vi.fn().mockRejectedValue(new Error("boom")) });
    expect(await claimShared("k", 3000, () => s)).toBeNull();
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("gives up after the wait when Redis does not answer", async () => {
    vi.useFakeTimers();
    const s = store({ set: never });
    const result = claimShared("k", 3000, () => s);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await result).toBeNull();
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("says null when there is no client at all", async () => {
    expect(
      await claimShared("k", 3000, () => {
        throw new Error("no client");
      })
    ).toBeNull();
  });
});

describe("countShared", () => {
  it("creates the key with its expiry, then counts", async () => {
    const s = store({ incr: vi.fn().mockResolvedValue(4) });
    expect(await countShared("c", 60, () => s)).toBe(4);
    expect(s.set).toHaveBeenCalledWith("c", 0, "EX", 60, "NX");
    expect(s.incr).toHaveBeenCalledWith("c");
  });

  it("says null when Redis is down or slow", async () => {
    expect(
      await countShared("c", 60, () => store({ status: "close" }))
    ).toBeNull();
    vi.useFakeTimers();
    const result = countShared("c", 60, () => store({ incr: never }));
    await vi.advanceTimersByTimeAsync(5001);
    expect(await result).toBeNull();
  });
});

describe("isHeldShared, holdShared, releaseShared", () => {
  it("reads whether the key exists", async () => {
    expect(
      await isHeldShared("h", () =>
        store({ exists: vi.fn().mockResolvedValue(1) })
      )
    ).toBe(true);
    expect(await isHeldShared("h", () => store())).toBe(false);
    expect(await isHeldShared("h", () => store({ status: "end" }))).toBeNull();
  });

  it("marks and frees a key without waiting, and never throws", async () => {
    const s = store();
    holdShared("h", 500, () => s);
    releaseShared("h", () => s);
    expect(s.set).toHaveBeenCalledWith("h", 1, "PX", 500);
    expect(s.del).toHaveBeenCalledWith("h");
    const broken = store({ del: vi.fn().mockRejectedValue(new Error("x")) });
    expect(() => releaseShared("h", () => broken)).not.toThrow();
    expect(() =>
      holdShared("h", 1, () => store({ status: "close" }))
    ).not.toThrow();
  });
});

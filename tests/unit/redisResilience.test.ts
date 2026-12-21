// What must hold when Redis is slow or down: warnings are rare, limiters let people through at once, and a queue
// that does not answer becomes a short "try again" answer instead of a wait.
import { beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
const redis = vi.hoisted(() => ({
  client: {
    status: "ready",
    set: vi.fn(async () => "OK"),
    incr: vi.fn(async () => 1),
    get: vi.fn(async () => "0"),
    ttl: vi.fn(async () => 5),
    incrby: vi.fn(async () => 1),
    decrby: vi.fn(async () => 0),
  },
}));

vi.mock("../../src/lib/logger.js", () => ({ logger }));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: redis.client }));
vi.mock("../../src/config/env.js", () => ({
  config: { dailyPreviewJobCap: 600, couponIpLimitEnabled: false, nodeEnv: "test" },
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyPreviewCapAlert: vi.fn(),
}));

import { REDIS_LOG_INTERVAL_MS, logRedisProblem } from "../../src/lib/redisLog.js";
import { redisLooksDown } from "../../src/utils/redisState.js";
import { hitLimit, releasePreviewJobs, reservePreviewJobs } from "../../src/utils/usageLimiter.js";
import { isCouponAttemptLimited, recordFailedCouponAttempt } from "../../src/utils/attemptLimiter.js";
import { QueueTimeoutError } from "../../src/utils/queueWait.js";
import { errorHandler } from "../../src/middlewares/errorHandler.js";

describe("logRedisProblem", () => {
  it("warns once a minute and counts the repeats in between", () => {
    const t0 = 1_000_000;
    logRedisProblem(new Error("a"), "client", t0);
    for (let i = 1; i <= 5; i++) logRedisProblem(new Error("b"), "queue x", t0 + i * 1000);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    logRedisProblem(new Error("c"), "worker y", t0 + REDIS_LOG_INTERVAL_MS);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[1]![0]).toMatchObject({ repeated: 5, source: "worker y" });
  });
});

describe("redisLooksDown", () => {
  it("is true only while the connection is being retried or closed", () => {
    for (const status of ["reconnecting", "close", "end"]) {
      expect(redisLooksDown({ status })).toBe(true);
    }
    for (const status of ["ready", "connecting", "connect", undefined]) {
      expect(redisLooksDown({ status })).toBe(false);
    }
  });
});

describe("limiters with Redis down", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redis.client.status = "reconnecting";
  });

  it("let every request through without sending a command", async () => {
    expect(await hitLimit("t", "a", 1, 60)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(await reservePreviewJobs(3)).toBeNull();
    await releasePreviewJobs(3, "2026-12-22");
    expect(await isCouponAttemptLimited("user-1", "1.2.3.4")).toBe(false);
    await recordFailedCouponAttempt("user-1", "1.2.3.4");
    for (const fn of Object.values(redis.client)) {
      if (typeof fn === "function") expect(fn).not.toHaveBeenCalled();
    }
  });

  it("count again once Redis is ready", async () => {
    redis.client.status = "ready";
    await hitLimit("t", "a", 1, 60);
    expect(redis.client.incr).toHaveBeenCalled();
  });
});

describe("errorHandler with a queue that did not answer", () => {
  it("answers 503 with a retry message, not 500", () => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
    const req = { method: "POST", originalUrl: "/api/x" };
    errorHandler(new QueueTimeoutError("Redis did not answer in time"), req as never, res as never, vi.fn());
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json.mock.calls[0]![0].error.code).toBe("QUEUE_UNAVAILABLE");
  });
});

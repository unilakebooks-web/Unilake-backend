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
  const connectError = (text: string) => Object.assign(new Error(text), { code: "ETIMEDOUT" });

  beforeEach(() => vi.clearAllMocks());

  it("logs the first of a kind each minute as an error and counts the repeats", () => {
    const t0 = 1_000_000;
    logRedisProblem(connectError("a"), "client", t0);
    for (let i = 1; i <= 5; i++) logRedisProblem(connectError("b"), "queue x", t0 + i * 1000);
    expect(logger.error).toHaveBeenCalledTimes(1);

    logRedisProblem(connectError("c"), "worker y", t0 + REDIS_LOG_INTERVAL_MS);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error.mock.calls[1]![0]).toMatchObject({ repeated: 5, source: "worker y" });
  });

  it("does not hide a different kind of problem behind a connect error", () => {
    const t0 = 5_000_000;
    logRedisProblem(connectError("timeout"), "client", t0);
    logRedisProblem(new Error("WRONGPASS invalid username-password pair"), "client", t0 + 1000);
    expect(logger.error).toHaveBeenCalledTimes(2);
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

  it("let a visitor through without sending a command (the checks that count nothing)", async () => {
    expect(await hitLimit("t", "a", 1, 60)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(await isCouponAttemptLimited("user-1", "1.2.3.4")).toBe(false);
    for (const fn of Object.values(redis.client)) {
      if (typeof fn === "function") expect(fn).not.toHaveBeenCalled();
    }
  });

  it("still count the daily preview cap and failed coupon attempts while reconnecting", async () => {
    expect(await reservePreviewJobs(3)).not.toBeNull();
    expect(redis.client.incrby).toHaveBeenCalled();
    await releasePreviewJobs(3, "2026-12-22");
    expect(redis.client.decrby).toHaveBeenCalled();
    await recordFailedCouponAttempt("user-1");
    expect(redis.client.incr).toHaveBeenCalled();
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

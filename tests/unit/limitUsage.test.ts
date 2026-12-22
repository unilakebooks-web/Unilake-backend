import { describe, it, expect, vi, beforeEach } from "vitest";

const settings = vi.hoisted(() => ({
  usageLimitIpEnabled: true,
  dailyPreviewJobCap: 600,
}));
const limiter = vi.hoisted(() => ({ hitLimit: vi.fn() }));

vi.mock("../../src/config/env.js", () => ({ config: settings }));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/utils/usageLimiter.js", async () => {
  const real = await vi.importActual<
    typeof import("../../src/utils/usageLimiter.js")
  >("../../src/utils/usageLimiter.js");
  return { ...real, hitLimit: limiter.hitLimit };
});

import { limitUsage } from "../../src/middlewares/limitUsage.js";
import { errorHandler } from "../../src/middlewares/errorHandler.js";
import { TooManyRequestsError } from "../../src/utils/errors.js";
import {
  tooManyRequestsMessage,
  USAGE_LIMITS,
} from "../../src/config/usageLimits.js";

const req = (ip: string | undefined, sessionId = "s1") =>
  ({
    headers: { "x-forwarded-for": ip },
    socket: {},
    params: { sessionId },
  }) as never;

describe("limitUsage (per visitor address)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.usageLimitIpEnabled = true;
    limiter.hitLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  });

  it("does nothing when the switch is off", async () => {
    settings.usageLimitIpEnabled = false;
    const next = vi.fn();
    await limitUsage("generate")(req("1.2.3.4"), {} as never, next);
    expect(limiter.hitLimit).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it("counts the normalised address against the named limit", async () => {
    const next = vi.fn();
    await limitUsage("generate")(req("::ffff:1.2.3.4"), {} as never, next);
    expect(limiter.hitLimit).toHaveBeenCalledWith(
      "generate",
      "1.2.3.4",
      USAGE_LIMITS.generate.max,
      USAGE_LIMITS.generate.windowSeconds
    );
    expect(next).toHaveBeenCalledWith();
  });

  it("lets the request through when there is no address", async () => {
    const next = vi.fn();
    await limitUsage("generate")(req(undefined), {} as never, next);
    expect(limiter.hitLimit).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it("passes a 429 error on when the limit is used up", async () => {
    limiter.hitLimit.mockResolvedValue({
      allowed: false,
      retryAfterSeconds: 1200,
    });
    const next = vi.fn();
    await limitUsage("generate")(req("1.2.3.4"), {} as never, next);
    const err = next.mock.calls[0]![0] as TooManyRequestsError;
    expect(err).toBeInstanceOf(TooManyRequestsError);
    expect(err.statusCode).toBe(429);
    expect(err.message).toBe(tooManyRequestsMessage(1200));
    expect(err.retryAfterSeconds).toBe(1200);
  });

  it("ignores a forged header: only the last forwarded address is used", async () => {
    const next = vi.fn();
    const forged = {
      headers: { "x-forwarded-for": "9.9.9.9, 1.2.3.4" },
      socket: {},
      params: {},
    } as never;
    await limitUsage("generate")(forged, {} as never, next);
    expect(limiter.hitLimit.mock.calls[0]![1]).toBe("1.2.3.4");
  });
});

describe("the 429 answer", () => {
  it("has the usual error shape and a Retry-After header", () => {
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const setHeader = vi.fn();
    errorHandler(
      new TooManyRequestsError(
        "Too many requests, please try again in a few minutes.",
        90.2
      ),
      { method: "POST", originalUrl: "/x" } as never,
      { status, setHeader } as never,
      vi.fn()
    );
    expect(status).toHaveBeenCalledWith(429);
    expect(setHeader).toHaveBeenCalledWith("Retry-After", "91");
    expect(json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests, please try again in a few minutes.",
      },
    });
  });
});

describe("the refusal message", () => {
  it.each([
    [1, "in 1 minute,"],
    [61, "in 2 minutes,"],
    [3600, "in 60 minutes,"],
  ])("for %s seconds says %s", (seconds, expected) => {
    expect(tooManyRequestsMessage(seconds)).toContain(expected);
  });

  it("can always take the photo of a book that was allowed to start", () => {
    expect(USAGE_LIMITS.uploadUrl.max).toBeGreaterThan(
      USAGE_LIMITS.createSession.max
    );
  });
});

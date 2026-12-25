// GET /health/deep: 200 with only ok, or 503 naming only the check that failed; each check has one second; never
// cached; carries the light per-address limit. /health itself is not touched.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({ $queryRaw: vi.fn() }));
const redis = vi.hoisted(() => ({ ping: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: redis }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  DEEP_HEALTH_CHECK_TIMEOUT_MS,
  DEEP_HEALTH_REUSE_MS,
  deepHealthHandler,
  resetDeepHealthForTest,
} from "../../src/controllers/health.controller.js";
import { USAGE_LIMITS } from "../../src/config/usageLimits.js";

function call() {
  return new Promise<{
    statusCode: number;
    headers: Record<string, string>;
    body: unknown;
  }>((resolve, reject) => {
    const res = {
      statusCode: 0,
      headers: {} as Record<string, string>,
      body: undefined as unknown,
      setHeader(name: string, value: string) {
        this.headers[name] = value;
        return this;
      },
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
        resolve(this);
        return this;
      },
    };
    deepHealthHandler({} as never, res as never, (err?: unknown) =>
      reject(err)
    );
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDeepHealthForTest();
  db.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
  redis.ping.mockResolvedValue("PONG");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("deep health", () => {
  it("answers 200 with only ok when both answer, and is never cached", async () => {
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(res.headers["Cache-Control"]).toBe("no-store");
  });

  it("answers 503 naming only the database when it fails", async () => {
    db.$queryRaw.mockRejectedValue(new Error("connection string secret"));
    const res = await call();
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ ok: false, failed: ["database"] });
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });

  it("answers 503 naming only Redis when it fails", async () => {
    redis.ping.mockRejectedValue(new Error("down"));
    const res = await call();
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ ok: false, failed: ["redis"] });
  });

  it("gives a check that does not answer one second", async () => {
    vi.useFakeTimers();
    redis.ping.mockImplementation(() => new Promise(() => {}));
    const pending = call();
    await vi.advanceTimersByTimeAsync(DEEP_HEALTH_CHECK_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(DEEP_HEALTH_CHECK_TIMEOUT_MS).toBe(1000);
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ ok: false, failed: ["redis"] });
  });

  it("reuses an answer for a few seconds, so a flood does not reach the database", async () => {
    vi.useFakeTimers();
    await call();
    await call();
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + DEEP_HEALTH_REUSE_MS + 1);
    await call();
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("has a limit per address that an uptime check every 30 seconds stays well under", () => {
    expect(USAGE_LIMITS.healthDeep.max).toBe(1200);
    const checksPerWindow = USAGE_LIMITS.healthDeep.windowSeconds / 30;
    expect(USAGE_LIMITS.healthDeep.max).toBeGreaterThan(checksPerWindow * 2);
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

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
        nx?: string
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
      ttl: async () => 60,
      incrby: async (key: string, by: number) => {
        await check();
        const next = (store.get(key) ?? 0) + by;
        store.set(key, next);
        return next;
      },
      decrby: async (key: string, by: number) => {
        await check();
        const next = (store.get(key) ?? 0) - by;
        store.set(key, next);
        return next;
      },
    },
  };
});
const settings = vi.hoisted(() => ({ dailyPreviewJobCap: 10 }));
const notify = vi.hoisted(() => ({ notifyPreviewCapAlert: vi.fn() }));
const prismaMock = vi.hoisted(() => ({
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
  sessionPage: { findFirst: vi.fn(), findMany: vi.fn() },
  order: { findUnique: vi.fn() },
  pageVersion: {
    count: vi.fn(),
    create: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  $transaction: vi.fn(),
}));
const queueMock = vi.hoisted(() => ({
  addBulk: vi.fn(),
  add: vi.fn(),
  getJob: vi.fn(),
}));

vi.mock("../../src/services/couponCheckout.service.js", () => ({}));
vi.mock("../../src/config/env.js", () => ({ config: settings }));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: redis.client }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/services/notification.service.js", () => notify);
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: queueMock,
  shiprocketQueue: queueMock,
  pdfCompilationQueue: queueMock,
}));

import {
  releasePreviewJobs,
  reservePreviewJobs,
} from "../../src/utils/usageLimiter.js";
import {
  createPhotoUploadUrl,
  regeneratePage,
  triggerGeneration,
} from "../../src/services/session.service.js";
import {
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
} from "../../src/utils/errors.js";
import {
  BUSY_TODAY_MESSAGE,
  TOO_MANY_REQUESTS_MESSAGE,
} from "../../src/config/usageLimits.js";

const day = (d: Date) => `usage:preview-jobs:${d.toISOString().slice(0, 10)}`;
const today = () => redis.store.get(day(new Date())) ?? 0;
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.clearAllMocks();
  redis.store.clear();
  redis.state.failNext = false;
  redis.state.hang = false;
  settings.dailyPreviewJobCap = 10;
});

describe("reservePreviewJobs", () => {
  it("takes jobs up to the cap and refuses what would go over", async () => {
    await reservePreviewJobs(6);
    await reservePreviewJobs(4);
    expect(today()).toBe(10);
    const refused = reservePreviewJobs(1);
    await expect(refused).rejects.toBeInstanceOf(TooManyRequestsError);
    await expect(reservePreviewJobs(1)).rejects.toMatchObject({
      statusCode: 429,
      message: BUSY_TODAY_MESSAGE,
    });
    expect(today()).toBe(10); // every refusal handed its count back
  });

  it("refuses a batch that would cross the cap as a whole", async () => {
    await reservePreviewJobs(9);
    await expect(reservePreviewJobs(3)).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
    expect(today()).toBe(9);
    await reservePreviewJobs(1); // the one place left is still available
    expect(today()).toBe(10);
  });

  it("gives Retry-After as the seconds until the next UTC day", async () => {
    settings.dailyPreviewJobCap = 1;
    const now = new Date("2026-12-17T23:00:00Z");
    await reservePreviewJobs(1, now);
    await expect(reservePreviewJobs(1, now)).rejects.toMatchObject({
      retryAfterSeconds: 3600,
    });
  });

  it("counts per UTC day and starts again the next day", async () => {
    settings.dailyPreviewJobCap = 2;
    const d1 = new Date("2026-12-17T23:59:00Z");
    const d2 = new Date("2026-12-18T00:01:00Z");
    await reservePreviewJobs(2, d1);
    await expect(reservePreviewJobs(1, d1)).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
    await reservePreviewJobs(2, d2);
    expect(redis.store.get(day(d2))).toBe(2);
  });

  it("lets exactly the cap through under 50 parallel calls", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => reservePreviewJobs(1))
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    expect(today()).toBe(10);
  });

  it("hands back to the day it counted on, even after midnight", async () => {
    const d1 = new Date("2026-12-17T23:59:59Z");
    const token = await reservePreviewJobs(3, d1);
    expect(token).toBe("2026-12-17");
    await releasePreviewJobs(3, token);
    expect(redis.store.get(day(d1))).toBe(0);
    expect(redis.store.has(day(new Date("2026-12-18T00:00:01Z")))).toBe(false);
  });

  it("never leaves a negative counter, and keeps an expiry on it", async () => {
    redis.store.set(day(new Date()), 1);
    await releasePreviewJobs(5, new Date().toISOString().slice(0, 10));
    expect(today()).toBe(0);
    expect(redis.expiries.get(day(new Date()))).toBeGreaterThan(0);
  });

  it("hands nothing back when nothing was counted", async () => {
    await releasePreviewJobs(2, null);
    expect(redis.store.size).toBe(0);
  });

  it("does nothing for zero jobs", async () => {
    await reservePreviewJobs(0);
    expect(redis.store.size).toBe(0);
  });

  it("fails open when Redis errors or does not answer in time", async () => {
    redis.state.failNext = true;
    await expect(reservePreviewJobs(5)).resolves.toBeNull();
    redis.state.hang = true;
    await expect(reservePreviewJobs(5)).resolves.toBeNull();
  });

  it("emails the team once at 80 percent and once at 100 percent", async () => {
    await reservePreviewJobs(7);
    await flush();
    expect(notify.notifyPreviewCapAlert).not.toHaveBeenCalled();
    await reservePreviewJobs(1); // 8 = 80%
    await reservePreviewJobs(1); // 9
    await flush();
    expect(notify.notifyPreviewCapAlert).toHaveBeenCalledTimes(1);
    expect(notify.notifyPreviewCapAlert).toHaveBeenLastCalledWith(
      "warning",
      8,
      10
    );
    await reservePreviewJobs(1); // 10 = cap
    await expect(reservePreviewJobs(1)).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
    await expect(reservePreviewJobs(1)).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
    await flush();
    expect(notify.notifyPreviewCapAlert).toHaveBeenCalledTimes(2);
    expect(notify.notifyPreviewCapAlert).toHaveBeenLastCalledWith(
      "reached",
      10,
      10
    );
  });

  it("still enforces the cap when the alert email cannot be sent", async () => {
    notify.notifyPreviewCapAlert.mockRejectedValue(new Error("mail down"));
    settings.dailyPreviewJobCap = 1;
    await reservePreviewJobs(1);
    await expect(reservePreviewJobs(1)).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
  });
});

const future = new Date(Date.now() + 60 * 60 * 1000);

function arrangeRegenerate(opts: {
  isSample?: boolean;
  status: string;
  orderStatus?: string;
  existing?: number;
}) {
  prismaMock.orderSession.findUnique.mockResolvedValue({
    id: "s1",
    status: opts.status,
    isSample: opts.isSample ?? false,
    expiresAt: future,
    filesDeletedAt: null,
    photoDeletedAt: null,
  });
  prismaMock.order.findUnique.mockResolvedValue({
    status: opts.orderStatus ?? "CREATED",
  });
  prismaMock.sessionPage.findFirst.mockResolvedValue({
    page: { id: "p1", pageNumber: 2 },
    isPreviewPage: true,
  });
  prismaMock.pageVersion.count.mockResolvedValue(opts.existing ?? 0);
  prismaMock.pageVersion.create.mockResolvedValue({
    id: "v1",
    variantIndex: 0,
  });
  prismaMock.$transaction.mockImplementation(
    async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock)
  );
  prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
}

describe("free page regeneration and the daily cap", () => {
  it("counts one job and enqueues it", async () => {
    arrangeRegenerate({ status: "PREVIEW_READY" });
    await regeneratePage("s1", 2);
    expect(today()).toBe(1);
    expect(queueMock.addBulk).toHaveBeenCalledTimes(1);
  });

  it("at the cap refuses, creates nothing and leaves the session alone", async () => {
    redis.store.set(day(new Date()), 10);
    arrangeRegenerate({ status: "FAILED" });
    await expect(regeneratePage("s1", 2)).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
    expect(prismaMock.pageVersion.create).not.toHaveBeenCalled();
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    expect(queueMock.addBulk).not.toHaveBeenCalled();
  });

  it("never counts or blocks a paid book, even at the cap", async () => {
    redis.store.set(day(new Date()), 10);
    arrangeRegenerate({ status: "PAID_PAGES_READY", orderStatus: "PAID" });
    await regeneratePage("s1", 2);
    expect(today()).toBe(10);
    expect(queueMock.addBulk).toHaveBeenCalledTimes(1);

    arrangeRegenerate({ status: "FAILED", orderStatus: "PAID" });
    await regeneratePage("s1", 2);
    expect(today()).toBe(10);
  });

  it("never counts or blocks an admin sample, even at the cap", async () => {
    redis.store.set(day(new Date()), 10);
    arrangeRegenerate({ status: "PREVIEW_READY", isSample: true });
    await regeneratePage("s1", 2);
    expect(today()).toBe(10);
    expect(queueMock.addBulk).toHaveBeenCalledTimes(1);
  });

  it("hands the count back when the variant limit refuses the request", async () => {
    arrangeRegenerate({ status: "PREVIEW_READY", existing: 3 });
    await expect(regeneratePage("s1", 2)).rejects.toBeInstanceOf(ConflictError);
    expect(today()).toBe(0);
  });
});

function arrangeGenerate(pageIds: string[], isSample = false) {
  prismaMock.orderSession.findUnique.mockResolvedValue({
    id: "s1",
    status: "PHOTO_UPLOADED",
    isSample,
    expiresAt: future,
    childName: "A",
    age: 5,
    pronounKey: "she",
    bestPhotoUrl: "sessions/s1/photo.jpg",
  });
  prismaMock.sessionPage.findMany.mockResolvedValue(
    pageIds.map((id, i) => ({
      isPreviewPage: true,
      page: { id, pageNumber: i + 1 },
    }))
  );
  prismaMock.pageVersion.findMany.mockResolvedValue([]);
  prismaMock.$transaction.mockImplementation(async (ops: Promise<unknown>[]) =>
    Promise.all(ops)
  );
  prismaMock.pageVersion.create.mockImplementation(
    async ({ data }: { data: { pageId: string } }) => ({
      id: `v-${data.pageId}`,
      pageId: data.pageId,
      status: "QUEUED",
    })
  );
  prismaMock.orderSession.update.mockResolvedValue({});
}

describe("free preview generation and the daily cap", () => {
  it("counts the jobs it enqueues and starts the session", async () => {
    arrangeGenerate(["a", "b", "c"]);
    const result = await triggerGeneration("s1");
    expect(result.jobsEnqueued).toBe(3);
    expect(today()).toBe(3);
    expect(prismaMock.orderSession.update).toHaveBeenCalled();
  });

  it("never counts or blocks an admin sample, even at the cap", async () => {
    redis.store.set(day(new Date()), 10);
    arrangeGenerate(["a", "b"], true);
    const result = await triggerGeneration("s1");
    expect(result.jobsEnqueued).toBe(2);
    expect(today()).toBe(10);
  });

  it("refuses a batch that crosses the cap and keeps the session retryable", async () => {
    redis.store.set(day(new Date()), 8);
    arrangeGenerate(["a", "b", "c"]);
    await expect(triggerGeneration("s1")).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
    expect(queueMock.addBulk).not.toHaveBeenCalled();
    expect(prismaMock.orderSession.update).not.toHaveBeenCalled();
    expect(today()).toBe(8);
  });

  it("works again on retry once there is room", async () => {
    redis.store.set(day(new Date()), 8);
    arrangeGenerate(["a", "b", "c"]);
    await expect(triggerGeneration("s1")).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
    redis.store.set(day(new Date()), 0); // next day
    await triggerGeneration("s1");
    expect(today()).toBe(3);
  });
});

describe("the per-book upload link limit", () => {
  const uploadSession = {
    id: "s1",
    status: "CREATED",
    isSample: false,
    expiresAt: future,
  };

  it("creates no counter for a session that does not exist", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(null);
    await expect(createPhotoUploadUrl("nope", "jpg")).rejects.toBeInstanceOf(
      NotFoundError
    );
    expect(redis.store.size).toBe(0);
  });

  it("refuses the eleventh link for a real session with the usual 429", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(uploadSession);
    redis.store.set("usage:upload-url-session:s1", 10);
    await expect(createPhotoUploadUrl("s1", "jpg")).rejects.toMatchObject({
      statusCode: 429,
      message: TOO_MANY_REQUESTS_MESSAGE,
    });
  });
});

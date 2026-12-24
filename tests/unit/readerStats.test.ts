// The anonymous page view count of a book: what the report may contain, that the count is raised by the server in
// one statement, that an unknown comic or page is refused, the switch and the daily cap, and the admin view.
import { describe, it, expect, vi, beforeEach } from "vitest";

const settings = vi.hoisted(() => ({ readerStatsEnabled: true }));
const prismaMock = vi.hoisted(() => ({
  page: { findUnique: vi.fn() },
  comic: { findUnique: vi.fn() },
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
}));
const limiter = vi.hoisted(() => ({ hitLimit: vi.fn() }));

vi.mock("../../src/config/env.js", () => ({ config: settings }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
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

import type { Prisma } from "../../src/generated/prisma/client.js";
import { readerPageViewSchema } from "../../src/validators/readerStats.schema.js";
import {
  getComicReaderStops,
  recordPageView,
  viewDay,
} from "../../src/services/readerStats.service.js";
import {
  readerStatsDailyCap,
  readerStatsSwitch,
} from "../../src/middlewares/guardReaderStats.js";
import { NotFoundError, TooManyRequestsError } from "../../src/utils/errors.js";
import {
  READER_STATS_DAILY_CAP,
  READER_STATS_DAILY_WINDOW_SECONDS,
  READER_STATS_MAX_PAGE_NUMBER,
  USAGE_LIMITS,
} from "../../src/config/usageLimits.js";

const COMIC = "0b7c3a5e-5d1e-4a53-9a43-0d3f7b6f9a10";

describe("readerPageViewSchema", () => {
  it("accepts a comic id and a page number", () => {
    const parsed = readerPageViewSchema.safeParse({
      comicId: COMIC,
      pageNumber: 3,
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses an id that is not a uuid", () => {
    expect(
      readerPageViewSchema.safeParse({ comicId: "not-an-id", pageNumber: 3 })
        .success
    ).toBe(false);
    expect(readerPageViewSchema.safeParse({ pageNumber: 3 }).success).toBe(
      false
    );
  });

  it.each([
    0,
    -1,
    1.5,
    READER_STATS_MAX_PAGE_NUMBER + 1,
    100000,
    "3",
    null,
    NaN,
  ])("refuses the page number %s", (pageNumber) => {
    expect(
      readerPageViewSchema.safeParse({ comicId: COMIC, pageNumber }).success
    ).toBe(false);
  });

  it("accepts the highest allowed page number", () => {
    expect(
      readerPageViewSchema.safeParse({
        comicId: COMIC,
        pageNumber: READER_STATS_MAX_PAGE_NUMBER,
      }).success
    ).toBe(true);
  });

  it("drops anything else the caller sends, so a count or an identifier is never kept", () => {
    const parsed = readerPageViewSchema.parse({
      comicId: COMIC,
      pageNumber: 2,
      count: 500,
      userId: "u1",
      sessionId: "s1",
    });
    expect(parsed).toEqual({ comicId: COMIC, pageNumber: 2 });
  });
});

describe("viewDay", () => {
  it("is the India calendar day, not the UTC day", () => {
    // 20:00 UTC on 24 December is 01:30 on 25 December in India.
    expect(viewDay(new Date("2026-12-24T20:00:00.000Z")).toISOString()).toBe(
      "2026-12-25T00:00:00.000Z"
    );
    expect(viewDay(new Date("2026-12-24T10:00:00.000Z")).toISOString()).toBe(
      "2026-12-24T00:00:00.000Z"
    );
  });
});

describe("recordPageView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.page.findUnique.mockResolvedValue({ id: "p1" });
    prismaMock.$executeRaw.mockResolvedValue(1);
  });

  it("raises the day's count by one in a single upsert statement", async () => {
    await recordPageView(COMIC, 4, new Date("2026-12-24T20:00:00.000Z"));

    expect(prismaMock.page.findUnique).toHaveBeenCalledWith({
      where: { comicId_pageNumber: { comicId: COMIC, pageNumber: 4 } },
      select: { id: true },
    });
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
    const query = prismaMock.$executeRaw.mock.calls[0]![0] as Prisma.Sql;
    expect(query.sql).toContain("INSERT INTO reader_page_views");
    expect(query.sql).toContain('ON CONFLICT ("comicId", "pageNumber", "day")');
    expect(query.sql).toContain('"count" = reader_page_views."count" + 1');
    expect(query.values).toEqual([
      COMIC,
      4,
      new Date("2026-12-25T00:00:00.000Z"),
    ]);
  });

  it("stores nothing about the reader: the statement takes only the comic, the page and the day", async () => {
    await recordPageView(COMIC, 1);
    const query = prismaMock.$executeRaw.mock.calls[0]![0] as Prisma.Sql;
    expect(query.values).toHaveLength(3);
  });

  it("refuses an unknown comic or page and writes nothing", async () => {
    prismaMock.page.findUnique.mockResolvedValue(null);
    await expect(recordPageView(COMIC, 99)).rejects.toBeInstanceOf(
      NotFoundError
    );
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
  });
});

describe("the switch", () => {
  beforeEach(() => {
    settings.readerStatsEnabled = true;
  });

  it("answers 204 and stops the request while the feature is off", () => {
    settings.readerStatsEnabled = false;
    const end = vi.fn();
    const res = { status: vi.fn(() => ({ end })) };
    const next = vi.fn();
    readerStatsSwitch({} as never, res as never, next);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(end).toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("lets the request on when the feature is on", () => {
    const res = { status: vi.fn() };
    const next = vi.fn();
    readerStatsSwitch({} as never, res as never, next);
    expect(next).toHaveBeenCalledWith();
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe("the daily cap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    limiter.hitLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  });

  it("counts every view against one shared daily window", async () => {
    const next = vi.fn();
    await readerStatsDailyCap({} as never, {} as never, next);
    expect(limiter.hitLimit).toHaveBeenCalledWith(
      "readerStatsDaily",
      "all",
      READER_STATS_DAILY_CAP,
      READER_STATS_DAILY_WINDOW_SECONDS
    );
    expect(next).toHaveBeenCalledWith();
  });

  it("refuses with a 429 once the day's cap is used", async () => {
    limiter.hitLimit.mockResolvedValue({
      allowed: false,
      retryAfterSeconds: 3600,
    });
    const next = vi.fn();
    await readerStatsDailyCap({} as never, {} as never, next);
    const err = next.mock.calls[0]![0];
    expect(err).toBeInstanceOf(TooManyRequestsError);
    expect(err.retryAfterSeconds).toBe(3600);
  });

  it("has a per address limit above a real visit", () => {
    expect(USAGE_LIMITS.readerStats.max).toBeGreaterThan(24 * 5);
  });
});

describe("getComicReaderStops", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.readerStatsEnabled = true;
    prismaMock.comic.findUnique.mockResolvedValue({ id: COMIC, title: "Moon" });
  });

  it("gives each page's views and its share of page 1", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { pageNumber: 1, isPreviewPage: true, views: 200 },
      { pageNumber: 2, isPreviewPage: true, views: 150 },
      { pageNumber: 3, isPreviewPage: false, views: 1 },
    ]);
    const result = await getComicReaderStops(COMIC, "30d");
    expect(result!.trackingOn).toBe(true);
    expect(result!.pages.map((p) => p.percentOfFirst)).toEqual([100, 75, 0.5]);
  });

  it("has no share when page 1 has no views", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { pageNumber: 1, isPreviewPage: true, views: 0 },
      { pageNumber: 2, isPreviewPage: true, views: 0 },
    ]);
    const result = await getComicReaderStops(COMIC, "all");
    expect(result!.pages.map((p) => p.percentOfFirst)).toEqual([null, null]);
  });

  it("uses the two chosen days for a custom window and says so", async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    const result = await getComicReaderStops(COMIC, "30d", {
      from: "2026-12-01",
      to: "2026-12-10",
    });
    expect(result).toMatchObject({
      range: "custom",
      from: "2026-12-01",
      to: "2026-12-10",
    });
    const query = prismaMock.$queryRaw.mock.calls[0]![0] as Prisma.Sql;
    expect(query.values).toEqual(
      expect.arrayContaining(["2026-12-01", "2026-12-10", COMIC])
    );
  });

  it("returns null for an unknown comic", async () => {
    prismaMock.comic.findUnique.mockResolvedValue(null);
    expect(await getComicReaderStops(COMIC, "30d")).toBeNull();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });
});

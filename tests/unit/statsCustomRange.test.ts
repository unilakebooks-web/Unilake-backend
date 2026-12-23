// The custom date window of the admin overview: what the query accepts, which instants it turns
// into, and that every figure of the range uses the same two instants. Presets stay as they were.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  paidPreview: { findMany: vi.fn(), aggregate: vi.fn(), groupBy: vi.fn() },
  order: {
    findMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
    fields: { amount: "amount-column" },
  },
  orderRefund: { groupBy: vi.fn() },
  feedback: { count: vi.fn() },
  contactEnquiry: { count: vi.fn() },
  $queryRaw: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));

import type { Prisma } from "../../src/generated/prisma/client.js";
import { statsRangeQuerySchema } from "../../src/validators/stats.schema.js";
import { customRangeBounds, istToday } from "../../src/utils/statsWindow.js";
import { getStatsSummary, getStatsTimeseries } from "../../src/services/stats.service.js";
import { getFunnelStats } from "../../src/services/funnel.service.js";

// 2027-03-10 12:00 in India (06:30 UTC).
const NOW = new Date("2027-03-10T06:30:00Z");

const parse = (query: Record<string, unknown>) => statsRangeQuerySchema.safeParse(query);
const message = (query: Record<string, unknown>) => {
  const result = parse(query);
  return result.success ? null : result.error.issues[0]!.message;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("the query of the overview", () => {
  it("keeps the presets and the default as they were", () => {
    expect(parse({}).data).toEqual({ range: "30d" });
    expect(parse({ range: "7d" }).data).toEqual({ range: "7d" });
    expect(parse({ range: "all" }).data).toEqual({ range: "all" });
    expect(message({ range: "90d" })).not.toBeNull();
  });

  it("accepts a custom window of real days", () => {
    expect(parse({ from: "2027-01-01", to: "2027-01-31" }).data).toEqual({
      range: "30d",
      from: "2027-01-01",
      to: "2027-01-31",
    });
    // One day, and ending today (India time) are allowed.
    expect(parse({ from: "2027-03-10", to: "2027-03-10" }).success).toBe(true);
  });

  it("asks for both days or neither", () => {
    expect(message({ from: "2027-01-01" })).toBe("Send both from and to, or neither");
    expect(message({ to: "2027-01-31" })).toBe("Send both from and to, or neither");
  });

  it("refuses a wrong format and days that do not exist", () => {
    expect(message({ from: "01-01-2027", to: "2027-01-31" })).toMatch(/YYYY-MM-DD/);
    expect(message({ from: "2027-1-1", to: "2027-01-31" })).toMatch(/YYYY-MM-DD/);
    expect(message({ from: "2027-02-30", to: "2027-03-01" })).toMatch(/real date/);
    expect(message({ from: "2027-13-01", to: "2027-03-01" })).toMatch(/real date/);
    expect(message({ from: "1999-12-31", to: "2027-03-01" })).toMatch(/real date/);
    expect(message({ from: "2027-01-01T00:00:00Z", to: "2027-01-31" })).toMatch(/YYYY-MM-DD/);
  });

  it("refuses a start after the end", () => {
    expect(message({ from: "2027-02-02", to: "2027-02-01" })).toBe(
      "The start day is after the end day"
    );
  });

  it("refuses an end day after today in India", () => {
    expect(message({ from: "2027-03-01", to: "2027-03-11" })).toBe(
      "The end day cannot be in the future"
    );
    // 20:00 UTC on the 10th is already the 11th in India, so the 11th is today then.
    vi.setSystemTime(new Date("2027-03-10T20:00:00Z"));
    expect(istToday()).toBe("2027-03-11");
    expect(parse({ from: "2027-03-01", to: "2027-03-11" }).success).toBe(true);
  });

  it("allows at most 366 days and refuses one more", () => {
    // 2026-03-10 to 2027-03-10 is 366 days counting both ends.
    expect(parse({ from: "2026-03-10", to: "2027-03-10" }).success).toBe(true);
    expect(message({ from: "2026-03-09", to: "2027-03-10" })).toBe(
      "Choose at most 366 days at a time"
    );
  });
});

describe("the instants of a custom window", () => {
  it("starts at India midnight of the first day and ends before the day after the last", () => {
    const { since, until } = customRangeBounds({ from: "2027-01-05", to: "2027-01-05" });
    expect(since.toISOString()).toBe("2027-01-04T18:30:00.000Z");
    expect(until.toISOString()).toBe("2027-01-05T18:30:00.000Z");
    // One whole day, so 23:59:59.999 India time on the last day is in and midnight after is out.
    expect(until.getTime() - since.getTime()).toBe(24 * 60 * 60 * 1000);
  });

  it("covers every day between, both ends included", () => {
    const { since, until } = customRangeBounds({ from: "2027-01-01", to: "2027-01-31" });
    expect((until.getTime() - since.getTime()) / 86_400_000).toBe(31);
  });
});

describe("the figures of a custom window", () => {
  const since = new Date("2027-01-31T18:30:00Z"); // 2027-02-01 00:00 India
  const until = new Date("2027-02-03T18:30:00Z"); // 2027-02-04 00:00 India, excluded
  const custom = { from: "2027-02-01", to: "2027-02-03" };

  function setUpSummary() {
    prismaMock.order.groupBy.mockResolvedValue([]);
    prismaMock.orderRefund.groupBy.mockResolvedValue([]);
    prismaMock.paidPreview.groupBy.mockResolvedValue([]);
    prismaMock.paidPreview.aggregate.mockResolvedValue({ _min: { expiresAt: null } });
    prismaMock.order.count.mockResolvedValue(0);
    prismaMock.order.findMany.mockResolvedValue([]);
    prismaMock.feedback.count.mockResolvedValue(0);
    prismaMock.contactEnquiry.count.mockResolvedValue(0);
    prismaMock.$queryRaw.mockResolvedValue([]);
  }

  it("filters every ranged order query on both instants and leaves the live counts alone", async () => {
    setUpSummary();
    const summary = await getStatsSummary("30d", custom);
    expect(summary).toMatchObject({ range: "custom", from: "2027-02-01", to: "2027-02-03" });

    const calls = prismaMock.order.groupBy.mock.calls.map((c) => c[0] as any);
    const byCurrency = calls.filter((c) => c.by[0] === "currency");
    // Paid in the range, paid ever, refunded in the range.
    expect(byCurrency).toHaveLength(3);
    expect(byCurrency.filter((c) => c.where.createdAt)).toHaveLength(2);
    for (const call of byCurrency.filter((c) => c.where.createdAt)) {
      expect(call.where.createdAt).toEqual({ gte: since, lt: until });
    }
    // The pipeline snapshot has no where at all.
    expect(calls.find((c) => c.by[0] === "status").where).toBeUndefined();
    // Paid previews bought in the range.
    expect(prismaMock.paidPreview.groupBy.mock.calls[0]![0].where.paidAt).toEqual({
      gte: since,
      lt: until,
    });
  });

  it("gives the best sellers and the preview money the same two instants", async () => {
    setUpSummary();
    await getStatsSummary("30d", custom);
    const sqls = prismaMock.$queryRaw.mock.calls
      .map((c) => c[0] as Prisma.Sql)
      .filter((q) => typeof q?.sql === "string");
    const topComics = sqls.find((q) => q.sql.includes("order_sessions"))!;
    expect(topComics.sql).toContain(`o."createdAt" >= ?`);
    expect(topComics.sql).toContain(`o."createdAt" < ?`);
    expect(topComics.values).toEqual(expect.arrayContaining([since, until]));
    const money = sqls.find((q) => q.sql.includes("allCount"))!;
    expect(money.sql).toContain("d >= ? AND d < ?");
    expect(money.values).toEqual(expect.arrayContaining([since, until]));
  });

  it("leaves a preset without an end, exactly as before", async () => {
    setUpSummary();
    const summary = await getStatsSummary("7d");
    expect(summary.range).toBe("7d");
    expect(summary).not.toHaveProperty("from");
    const ranged = prismaMock.order.groupBy.mock.calls
      .map((c) => c[0] as any)
      .filter((c) => c.where?.createdAt);
    for (const call of ranged) expect(call.where.createdAt).not.toHaveProperty("lt");
    const topComics = prismaMock.$queryRaw.mock.calls
      .map((c) => c[0] as Prisma.Sql)
      .find((q) => q.sql.includes("order_sessions"))!;
    expect(topComics.sql).not.toContain(`"createdAt" < ?`);
  });

  it("fills the chart with every day of the window, none more", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { bucket: "2027-02-02", currency: "INR", orders: 2, revenue: "450", previewFees: "0" },
    ]);
    const series = await getStatsTimeseries("30d", custom);
    expect(series).toMatchObject({ range: "custom", granularity: "day", from: "2027-02-01", to: "2027-02-03" });
    expect(series.points.map((p) => p.date)).toEqual(["2027-02-01", "2027-02-02", "2027-02-03"]);
    expect(series.points.map((p) => p.orders)).toEqual([0, 2, 0]);
    expect(series.points[1]!.revenue).toBe("450.00");
    const sql = prismaMock.$queryRaw.mock.calls[0]![0] as Prisma.Sql;
    expect(sql.sql).toContain(`o."createdAt" < ?`);
    expect(sql.sql).toContain(`p."paidAt" < ?`);
  });

  it("ends a window in the past on its own last day, not today", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { bucket: "2027-02-01", currency: "INR", orders: 1, revenue: "100", previewFees: "0" },
    ]);
    const series = await getStatsTimeseries("30d", { from: "2027-02-01", to: "2027-02-01" });
    expect(series.points).toHaveLength(1);
  });

  it("limits the books started to the days they were started", async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    const funnel = await getFunnelStats("30d", custom);
    expect(funnel).toMatchObject({ range: "custom", from: "2027-02-01", to: "2027-02-03" });
    const sql = prismaMock.$queryRaw.mock.calls[0]![0] as Prisma.Sql;
    expect(sql.sql).toContain(`s."createdAt" >= ?`);
    expect(sql.sql).toContain(`s."createdAt" < ?`);
    expect(sql.values).toEqual(expect.arrayContaining([since, until]));
  });
});

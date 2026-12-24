import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  orderSession: { findMany: vi.fn() },
}));
const coversMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/services/order.service.js", () => ({
  getUserGeneratedCovers: coversMock,
}));

import { listUserFreePreviews } from "../../src/services/freePreviewList.service.js";

const comic = { id: "c1", title: "Story", coverThumbnailUrls: ["t.webp"] };
const row = (overrides = {}) => ({
  id: "s1",
  status: "PREVIEW_READY",
  childName: "Mia",
  coverType: null,
  createdAt: new Date("2026-12-23T10:00:00.000Z"),
  expiresAt: new Date("2026-12-30T10:00:00.000Z"),
  comic,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  coversMock.mockResolvedValue(new Map());
});

describe("listUserFreePreviews", () => {
  it("asks only for this customer's live, unpaid, undeleted, non-sample previews", async () => {
    prismaMock.orderSession.findMany.mockResolvedValue([]);
    const before = Date.now();
    await listUserFreePreviews("u1");

    const args = prismaMock.orderSession.findMany.mock.calls[0]![0];
    expect(args.where).toMatchObject({
      userId: "u1",
      isSample: false,
      order: null,
      status: { in: ["GENERATING_PREVIEW", "PREVIEW_READY"] },
      photoDeletedAt: null,
      filesDeletedAt: null,
    });
    expect(args.where.expiresAt.gte.getTime()).toBeGreaterThanOrEqual(before);
    // A bought paid preview is shown by the Paid previews list, any other state is not.
    expect(args.where.OR).toEqual([
      { paidPreview: null },
      { paidPreview: { isNot: { status: "PAID" } } },
    ]);
    expect(args.orderBy).toEqual({ createdAt: "desc" });
    expect(args.take).toBe(20);
  });

  it("returns an empty list when there are no previews", async () => {
    prismaMock.orderSession.findMany.mockResolvedValue([]);
    expect(await listUserFreePreviews("u1")).toEqual([]);
    expect(coversMock).toHaveBeenCalledWith([]);
  });

  it("shapes each card and marks a finished preview ready", async () => {
    const cover = { imageUrl: "c.webp", width: 100, height: 200 };
    prismaMock.orderSession.findMany.mockResolvedValue([
      row(),
      row({ id: "s2", status: "GENERATING_PREVIEW", childName: null }),
    ]);
    coversMock.mockResolvedValue(new Map([["s1", cover]]));

    const list = await listUserFreePreviews("u1");

    expect(coversMock).toHaveBeenCalledWith(["s1", "s2"]);
    expect(list).toEqual([
      {
        sessionId: "s1",
        comic,
        generatedCover: cover,
        childName: "Mia",
        coverType: null,
        ready: true,
        createdAt: new Date("2026-12-23T10:00:00.000Z"),
        expiresAt: new Date("2026-12-30T10:00:00.000Z"),
      },
      expect.objectContaining({
        sessionId: "s2",
        generatedCover: null,
        ready: false,
      }),
    ]);
  });

  it("never exposes fields that are not on the card", async () => {
    prismaMock.orderSession.findMany.mockResolvedValue([row()]);
    const [card] = await listUserFreePreviews("u1");
    expect(Object.keys(card!).sort()).toEqual([
      "childName",
      "comic",
      "coverType",
      "createdAt",
      "expiresAt",
      "generatedCover",
      "ready",
      "sessionId",
    ]);
  });
});

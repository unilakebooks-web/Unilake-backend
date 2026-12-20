// Moving an unused paid preview to a new photo of the same comic.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const db = vi.hoisted(() => ({
  paidPreview: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    create: vi.fn(),
  },
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  pageVersion: { findMany: vi.fn() },
  $transaction: vi.fn(),
}));
const enqueue = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: { razorpay: {} } }));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: {},
  toSmallestUnit: (n: number) => Math.round(n * 100),
}));
vi.mock("../../src/services/session.service.js", () => ({
  assertNotExpired: vi.fn(),
  enqueuePaidGenerationJobs: enqueue,
  EXPIRY_EXEMPT_STATUSES: [],
}));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({}));
vi.mock("../../src/services/notification.service.js", () => ({}));

import { movePaidPreview } from "../../src/services/paidPreview.service.js";
import { getSessionPreviewView } from "../../src/services/paidPreviewView.service.js";

const DAY = 86_400_000;
const later = new Date(Date.now() + 20 * DAY);

const target = {
  id: "new",
  userId: "u1",
  comicId: "c1",
  status: "PREVIEW_READY",
  isSample: false,
  shippingCountry: null as string | null,
  filesDeletedAt: null,
  photoDeletedAt: null,
  expiresAt: new Date(Date.now() + 2 * DAY),
  notificationEmail: "parent@example.com",
  order: null as null | { status: string },
  sessionPages: [1, 2, 3, 4].map((n) => ({
    pageId: `p${n}`,
    isPreviewPage: n === 1,
    page: { pageNumber: n },
  })),
};
const credit = {
  id: "pp1",
  orderSessionId: "old",
  status: "PAID",
  pageIds: ["p2", "p3"],
  fee: new Prisma.Decimal(49),
  softcoverAdjustment: new Prisma.Decimal(49),
  hardcoverAdjustment: new Prisma.Decimal(150),
  paidAt: new Date(),
  expiresAt: later,
  notificationEmail: null,
  movedFromSessionId: null,
  orderSession: { childName: "Asha" },
};

beforeEach(() => {
  vi.resetAllMocks();
  db.orderSession.findUnique.mockResolvedValue(target);
  db.paidPreview.findUnique.mockResolvedValue(null);
  db.paidPreview.findFirst.mockResolvedValue(credit);
  db.paidPreview.findMany.mockResolvedValue([credit]);
  db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
  db.pageVersion.findMany.mockResolvedValue([]);
  db.$transaction.mockImplementation((work) => work(db));
});

describe("movePaidPreview", () => {
  it("moves the purchase once, keeps the number of pages and queues them", async () => {
    await movePaidPreview("new", "u1");
    const { where, data } = db.paidPreview.updateMany.mock.calls[0]![0];
    expect(where).toMatchObject({
      id: "pp1",
      orderSessionId: "old",
      status: "PAID",
      movedAt: null,
    });
    expect(data).toMatchObject({
      orderSessionId: "new",
      movedFromSessionId: "old",
      pageIds: ["p2", "p3"],
    });
    expect(db.orderSession.updateMany.mock.calls[0]![0].data).toEqual({
      expiresAt: later,
    });
    expect(enqueue).toHaveBeenCalledWith("new", ["p2", "p3"]);
  });

  it("looks only for an unused, unmoved, unheld purchase of the same account and comic", async () => {
    await movePaidPreview("new", "u1");
    const { where } = db.paidPreview.findFirst.mock.calls[0]![0];
    expect(where).toMatchObject({
      userId: "u1",
      comicId: "c1",
      status: "PAID",
      movedAt: null,
      orderSessionId: { not: "new" },
    });
    expect(JSON.stringify(where.AND)).toContain("heldAt");
  });

  it("lets an unpaid attempt on the new book take the old place", async () => {
    db.paidPreview.findUnique.mockResolvedValue({
      id: "pp2",
      status: "PENDING",
      orderSessionId: "new",
      razorpayOrderId: "rzp_2",
    });
    await movePaidPreview("new", "u1");
    expect(db.paidPreview.create.mock.calls[0]![0].data).toMatchObject({
      id: "pp2",
      orderSessionId: "old",
      razorpayOrderId: "rzp_2",
    });
  });

  it.each([
    ["another account", { userId: "u2" }],
    ["a paid book", { order: { status: "PAID" } }],
    ["a book for abroad", { shippingCountry: "US" }],
    ["a book still being made", { status: "GENERATING_PREVIEW" }],
  ])("refuses %s", async (_name, change) => {
    db.orderSession.findUnique.mockResolvedValue({ ...target, ...change });
    await expect(movePaidPreview("new", "u1")).rejects.toThrow();
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when there is nothing to move, or it changed meanwhile", async () => {
    db.paidPreview.findFirst.mockResolvedValueOnce(null);
    await expect(movePaidPreview("new", "u1")).rejects.toThrow(
      /cannot be moved/
    );
    db.paidPreview.updateMany.mockResolvedValue({ count: 0 });
    await expect(movePaidPreview("new", "u1")).rejects.toThrow(
      /cannot be moved/
    );
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("the session view of another book's purchase", () => {
  it("offers the move and names the book that was paid for", async () => {
    db.orderSession.findUnique.mockResolvedValue({ childName: "Asha" });
    const view = await getSessionPreviewView(target, []);
    expect(view.previewMove).toEqual({
      childName: "Asha",
      paidAt: credit.paidAt,
    });
    expect(view.previewCredit!.paidFor).toEqual({
      childName: "Asha",
      paidAt: credit.paidAt,
      movedAway: false,
    });
    expect(view.unlockedPageIds.size).toBe(0);
  });

  it("locks the pages of the book the purchase left and offers nothing more", async () => {
    const moved = {
      ...credit,
      orderSessionId: "new",
      movedFromSessionId: "old",
    };
    db.paidPreview.findMany.mockResolvedValue([moved]);
    db.paidPreview.findFirst.mockResolvedValue(null);
    db.orderSession.findUnique.mockResolvedValue({ childName: "Asha" });
    const view = await getSessionPreviewView({ ...target, id: "old" }, []);
    expect(view.previewMove).toBeNull();
    expect(view.previewCredit!.paidFor!.movedAway).toBe(true);
    expect(view.unlockedPageIds.size).toBe(0);
  });
});

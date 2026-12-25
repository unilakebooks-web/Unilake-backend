// Moving an unused paid preview to a new photo of the same comic.
import { describe, it, expect, vi, beforeEach } from "vitest";

// The new billing documents are off in these tests (the cut-over switch is off): nothing of them runs.
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: async () => false,
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  finishBillingDocument: vi.fn(),
  settleBillingDocuments: vi.fn(),
}));
vi.mock("../../src/services/billing/previewDocuments.service.js", () => ({
  issueReceiptVoucherInTx: vi.fn(),
  issueTaxInvoiceInTx: vi.fn(),
}));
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
  paidPreviewRefund: { findMany: vi.fn(), update: vi.fn() },
  pageVersion: { findMany: vi.fn(), count: vi.fn() },
  $transaction: vi.fn(),
}));
const enqueue = vi.hoisted(() => vi.fn());

// Redis is not part of this test: the shared throttles answer "unavailable", so the in-memory behaviour applies.
vi.mock("../../src/utils/sharedThrottle.js", () => ({
  claimShared: async () => null,
  countShared: async () => null,
  isHeldShared: async () => null,
  holdShared: () => {},
  releaseShared: () => {},
}));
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
const mocks = vi.hoisted(() => ({ refund: vi.fn(), alert: vi.fn() }));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({
  refundPreviewFee: mocks.refund,
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyTeamPreviewPagesFailed: mocks.alert,
}));

import {
  movePaidPreview,
  settlePreviewPageFailures,
} from "../../src/services/paidPreview.service.js";
import { hidesPage } from "../../src/utils/paidPreview.js";
import { redactSessionDetails } from "../../src/utils/sessionViewer.js";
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
  movedAt: null,
  heldAt: null,
  orderSession: { childName: "Asha" },
};

beforeEach(() => {
  vi.resetAllMocks();
  db.orderSession.findUnique.mockResolvedValue(target);
  db.paidPreview.findUnique.mockResolvedValue(null);
  db.paidPreview.findFirst.mockResolvedValue(credit);
  db.paidPreview.findMany.mockResolvedValue([credit]);
  db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
  db.paidPreviewRefund.findMany.mockResolvedValue([]);
  db.pageVersion.count.mockResolvedValue(0);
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
      movedAt: new Date(),
    };
    db.paidPreview.findMany.mockResolvedValue([moved]);
    const view = await getSessionPreviewView({ ...target, id: "old" }, []);
    expect(view.previewMove).toBeNull();
    expect(view.previewCredit!.paidFor!.movedAway).toBe(true);
    expect(view.unlockedPageIds.size).toBe(0);
  });
});

describe("a forwarded link", () => {
  const session = {
    userId: "u1",
    previewMove: { childName: "Asha" },
    previewCredit: { fee: "49", paidFor: { childName: "Asha" } },
  };
  it("names no other child, except to the owner and staff", () => {
    for (const userId of [null, "u2"]) {
      const seen = redactSessionDetails(session, { userId, isStaff: false });
      expect(seen.previewMove).toBeNull();
      expect(seen.previewCredit).toEqual({ fee: "49", paidFor: null });
    }
    expect(
      redactSessionDetails(session, { userId: "u1", isStaff: false })
    ).toBe(session);
    expect(redactSessionDetails(session, { userId: "s", isStaff: true })).toBe(
      session
    );
  });
});

describe("a cancelled book the purchase left", () => {
  it("still hides the pages that are not free", async () => {
    const page = { pageId: "p2", isPreviewPage: false };
    const cancelled = { status: "CANCELLED" };
    expect(hidesPage(page, cancelled, null, true)).toBe(true);
    expect(
      hidesPage({ ...page, isPreviewPage: true }, cancelled, null, true)
    ).toBe(false);
    db.paidPreview.findMany.mockResolvedValue([{ movedFromSessionId: "old" }]);
    const view = await getSessionPreviewView(
      { ...target, id: "old", order: cancelled },
      []
    );
    expect(view.movedAway).toBe(true);
  });
});

describe("a moved purchase with no page on the new book", () => {
  const moved = {
    ...credit,
    orderSessionId: "new",
    movedFromSessionId: "old",
    movedAt: new Date(),
    orderSession: { order: null },
  };
  const failed = ["p2", "p3"].map((pageId) => ({ pageId, status: "FAILED" }));
  const settle = async (made: number, queued: number) => {
    db.paidPreview.findUnique.mockResolvedValue(moved);
    db.pageVersion.findMany.mockResolvedValue(failed);
    db.pageVersion.count
      .mockResolvedValueOnce(made)
      .mockResolvedValueOnce(queued);
    await settlePreviewPageFailures("new");
  };
  it("keeps the fee when the pages were made on the earlier book", async () => {
    await settle(2, 0);
    expect(mocks.refund).not.toHaveBeenCalled();
    expect(db.pageVersion.count.mock.calls[0]![0].where.orderSessionId).toEqual(
      {
        in: ["new", "old"],
      }
    );
  });
  it("waits while a page is still queued", async () => {
    await settle(0, 1);
    expect(mocks.refund).not.toHaveBeenCalled();
  });
  it("sends the fee back when the buyer never had a page", async () => {
    await settle(0, 0);
    expect(mocks.refund).toHaveBeenCalledWith("pp1");
  });
});

describe("an attempt with refund rows on the new book", () => {
  it("is moved aside with its rows kept", async () => {
    const at = new Date("2026-12-01T00:00:00Z");
    db.paidPreview.findUnique.mockResolvedValue({
      id: "pp2",
      status: "PENDING",
    });
    db.paidPreviewRefund.findMany.mockResolvedValue([
      { id: "r1", updatedAt: at },
    ]);
    const steps: string[] = [];
    db.paidPreviewRefund.update.mockImplementation(async ({ data }) => {
      steps.push(data.paidPreviewId);
      expect(data.updatedAt).toBe(at);
    });
    db.paidPreview.delete.mockImplementation(async () => steps.push("delete"));
    db.paidPreview.create.mockImplementation(async () => steps.push("create"));
    await movePaidPreview("new", "u1");
    expect(steps).toEqual(["pp1", "delete", "create", "pp2"]);
  });
});

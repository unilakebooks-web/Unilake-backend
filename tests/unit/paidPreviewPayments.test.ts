// What a captured preview fee does to a purchase, and the credit on a book order.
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
    findUniqueOrThrow: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  orderSession: { updateMany: vi.fn() },
  pageVersion: { findMany: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  extra: vi.fn(),
  feeRefund: vi.fn(),
  enqueue: vi.fn(),
  alert: vi.fn(),
  feeMail: vi.fn(async () => ({ sent: true })),
}));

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
vi.mock("../../src/config/env.js", () => ({
  config: { razorpay: { razorpayKeyId: "key" } },
}));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: {},
  toSmallestUnit: (n: number) => Math.round(n * 100),
}));
vi.mock("../../src/services/session.service.js", () => ({
  enqueuePaidGenerationJobs: mocks.enqueue,
  EXPIRY_EXEMPT_STATUSES: ["AWAITING_PAYMENT"],
}));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({
  refundExtraPreviewPayment: mocks.extra,
  refundPreviewFee: mocks.feeRefund,
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyTeamPreviewPagesFailed: mocks.alert,
  notifyPreviewFeeReceived: mocks.feeMail,
}));

import { couponSummary } from "../../src/utils/couponSummary.js";
import {
  applyPreviewPayment,
  listUserPaidPreviews,
  settlePreviewPageFailures,
} from "../../src/services/paidPreview.service.js";
import {
  holdCreditInTx,
  previewCreditChanged,
  useCreditInTx,
} from "../../src/services/paidPreviewCredit.service.js";

const session = {
  id: "s1",
  status: "PREVIEW_READY",
  expiresAt: new Date(Date.now() + 86_400_000),
  filesDeletedAt: null,
  photoDeletedAt: null,
  order: null as null | { status: string },
};
const purchase = {
  id: "pp1",
  status: "PENDING",
  fee: new Prisma.Decimal(49),
  razorpayOrderId: "rzp_1",
  razorpayPaymentId: null as string | null,
  orderSessionId: "s1",
  pageIds: ["p4", "p5"],
  orderSession: session,
};
const paidNow = {
  amount: 4900,
  currency: "INR",
  created_at: Math.floor(Date.now() / 1000),
};

function arrange(changes: Record<string, unknown> = {}) {
  db.paidPreview.findUniqueOrThrow.mockResolvedValue({
    ...purchase,
    ...changes,
  });
  db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
  db.pageVersion.findMany.mockResolvedValue([]);
  db.$transaction.mockImplementation((work) => work(db));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.feeMail.mockResolvedValue({ sent: true });
});

describe("a captured preview fee", () => {
  it("is recorded once, keeps the book 30 days and queues the extra pages", async () => {
    arrange();
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", paidNow);
    const write = db.paidPreview.updateMany.mock.calls[0]![0];
    expect(write.where).toEqual({
      id: "pp1",
      status: "PENDING",
      razorpayOrderId: "rzp_1",
    });
    expect(write.data).toMatchObject({
      status: "PAID",
      razorpayPaymentId: "pay_1",
    });
    expect(write.data.expiresAt.getTime() - write.data.paidAt.getTime()).toBe(
      30 * 86_400_000
    );
    expect(db.orderSession.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.enqueue).toHaveBeenCalledWith("s1", ["p4", "p5"]);
    expect(mocks.extra).not.toHaveBeenCalled();
    expect(mocks.feeMail).toHaveBeenCalledTimes(1);
  });

  it("delivered again changes nothing and refunds nothing", async () => {
    arrange({ status: "PAID", razorpayPaymentId: "pay_1" });
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", paidNow);
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
    expect(mocks.extra).not.toHaveBeenCalled();
    expect(mocks.feeMail).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a second payment",
      { status: "PAID", razorpayPaymentId: "pay_0" },
      "rzp_1",
      paidNow,
    ],
    [
      "a payment after the credit was used",
      { status: "APPLIED", razorpayPaymentId: "pay_0" },
      "rzp_1",
      paidNow,
    ],
    ["a replaced payment order", {}, "rzp_old", paidNow],
    ["a wrong amount", {}, "rzp_1", { ...paidNow, amount: 100 }],
    ["a wrong currency", {}, "rzp_1", { ...paidNow, currency: "USD" }],
    [
      "a book already paid",
      { orderSession: { ...session, order: { status: "PAID" } } },
      "rzp_1",
      paidNow,
    ],
    [
      "deleted files",
      { orderSession: { ...session, filesDeletedAt: new Date() } },
      "rzp_1",
      paidNow,
    ],
    [
      "an expired preview",
      {
        orderSession: {
          ...session,
          expiresAt: new Date(Date.now() - 3_600_000),
        },
      },
      "rzp_1",
      paidNow,
    ],
  ])(
    "is sent back for %s",
    async (_name, changes, razorpayOrderId, payment) => {
      arrange(changes);
      await applyPreviewPayment("pp1", razorpayOrderId, "pay_2", payment);
      expect(mocks.extra).toHaveBeenCalledWith(
        expect.objectContaining({
          paidPreviewId: "pp1",
          razorpayPaymentId: "pay_2",
          amount: payment.amount,
        })
      );
      expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
      expect(mocks.enqueue).not.toHaveBeenCalled();
    }
  );
});

describe("failed preview pages", () => {
  const failed = (pageId: string) => ({ pageId, status: "FAILED" });
  const arrangeFailures = (
    versions: unknown[],
    orderStatus: string | null = null
  ) => {
    db.paidPreview.findUnique.mockResolvedValue({
      ...purchase,
      status: "PAID",
      orderSession: { order: orderStatus ? { status: orderStatus } : null },
    });
    db.pageVersion.findMany.mockResolvedValue(versions);
    db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
  };

  it("refunds the fee when every extra page failed", async () => {
    arrangeFailures([failed("p4"), failed("p5")]);
    await settlePreviewPageFailures("s1");
    expect(mocks.feeRefund).toHaveBeenCalledWith("pp1");
  });
  it("only tells the team when some failed", async () => {
    arrangeFailures([failed("p4"), { pageId: "p5", status: "SD_READY" }]);
    await settlePreviewPageFailures("s1");
    expect(mocks.feeRefund).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith("pp1");
  });
  it("waits while a page is still being made, and does nothing once the book is paid", async () => {
    arrangeFailures([failed("p4"), { pageId: "p5", status: "QUEUED" }]);
    await settlePreviewPageFailures("s1");
    arrangeFailures([failed("p4"), failed("p5")], "PAID");
    await settlePreviewPageFailures("s1");
    expect(mocks.feeRefund).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
  });
});

describe("the credit on a book order", () => {
  const owner = { id: "s2", userId: "u1", comicId: "c1" };
  const order = {
    id: "o2",
    currency: "INR",
    countryCode: "IN",
    paidPreviewId: null as string | null,
  };

  it("is used only while unused", async () => {
    db.paidPreview.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    expect(await useCreditInTx(db as never, "pp1", "o2")).toBe(true);
    expect(await useCreditInTx(db as never, "pp1", "o3")).toBe(false);
    const { where } = db.paidPreview.updateMany.mock.calls[0]![0];
    expect(where).toMatchObject({ id: "pp1", status: "PAID" });
    expect(JSON.stringify(where)).toContain("disputeStatus");
  });

  it("cannot be held once it is gone, which rolls the order back", async () => {
    db.paidPreview.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 0 });
    await expect(holdCreditInTx(db as never, "pp1", "o2")).rejects.toThrow(
      "preview credit changed"
    );
  });

  it("is noticed when it appeared or went since the order was priced", async () => {
    db.paidPreview.findMany.mockResolvedValue([
      { id: "pp1", orderSessionId: "s1", heldOrderId: null },
    ]);
    expect(await previewCreditChanged(order, owner)).toBe(true);
    db.paidPreview.findMany.mockResolvedValue([]);
    expect(
      await previewCreditChanged({ ...order, paidPreviewId: "pp1" }, owner)
    ).toBe(true);
    expect(await previewCreditChanged(order, owner)).toBe(false);
  });

  it("is taken back by the latest checkout without changing the price", async () => {
    db.paidPreview.findMany.mockResolvedValue([
      { id: "pp1", orderSessionId: "s1", heldOrderId: "o1" },
    ]);
    db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
    db.$transaction.mockImplementation((work) => work(db));
    expect(
      await previewCreditChanged({ ...order, paidPreviewId: "pp1" }, owner)
    ).toBe(false);
    expect(db.paidPreview.updateMany.mock.calls[1]![0].data.heldOrderId).toBe(
      "o2"
    );
  });
});

describe("what a returning customer sees", () => {
  it("lists only their own paid purchases, newest first, with money as text", async () => {
    db.paidPreview.findMany.mockResolvedValue([
      {
        id: "pp1",
        status: "PAID",
        fee: new Prisma.Decimal(49),
        orderSession: { comic: { title: "Alphabet Train" } },
      },
    ]);
    expect(await listUserPaidPreviews("u1")).toEqual([
      { id: "pp1", status: "PAID", fee: "49", comicTitle: "Alphabet Train" },
    ]);
    expect(db.paidPreview.findMany.mock.calls[0]![0]).toMatchObject({
      where: { userId: "u1", status: { not: "PENDING" } },
      orderBy: [{ paidAt: "desc" }, { id: "desc" }],
    });
  });

  it("carries the preview amounts on the stored coupon summary", () => {
    const summary = couponSummary({
      couponCode: "SAVE",
      discountAmount: new Prisma.Decimal(150),
      listAmount: new Prisma.Decimal(1499),
      amount: new Prisma.Decimal(1199),
      currency: "INR",
      previewAdvance: new Prisma.Decimal(49),
      previewDiscount: new Prisma.Decimal(101),
      couponRedemption: null,
    });
    expect(summary).toMatchObject({
      finalAmount: "1199",
      previewAdvance: "49",
      previewDiscount: "101",
    });
  });
});

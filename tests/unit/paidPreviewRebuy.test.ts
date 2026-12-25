// Buying the preview of a book again after its fee was given back: which ends allow it, what the
// reopened purchase looks like, and that money, refund rows and invoices are left alone.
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
  paidPreviewSetting: { findUnique: vi.fn() },
  paidPreview: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
    findMany: vi.fn(),
    aggregate: vi.fn(),
  },
  user: { findMany: vi.fn() },
  billingDocument: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
  paidPreviewRefund: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  previewInvoiceCounter: { upsert: vi.fn(), update: vi.fn() },
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  siteSetting: { findUnique: vi.fn() },
  pageVersion: { findMany: vi.fn(), deleteMany: vi.fn() },
  $transaction: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  createOrder: vi.fn(),
  extra: vi.fn(),
  credit: vi.fn(),
  enqueue: vi.fn(),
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
  razorpay: { orders: { create: mocks.createOrder } },
  toSmallestUnit: (n: number) => Math.round(n * 100),
}));
vi.mock("../../src/services/session.service.js", () => ({
  assertNotExpired: vi.fn(),
  assertFilesNotDeleted: vi.fn(),
  attachUserToSession: vi.fn(),
  enqueuePaidGenerationJobs: mocks.enqueue,
  EXPIRY_EXEMPT_STATUSES: ["AWAITING_PAYMENT"],
}));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({
  refundExtraPreviewPayment: mocks.extra,
  refundPreviewFee: vi.fn(),
}));
vi.mock("../../src/services/paidPreviewCredit.service.js", () => ({
  findMovableCredit: vi.fn(),
  findUsableCredit: mocks.credit,
  notDisputed: {},
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyTeamPreviewPagesFailed: vi.fn(),
  notifyPreviewFeeReceived: vi.fn(async () => ({ sent: true })),
}));

import {
  applyPreviewPayment,
  checkoutPaidPreview,
  feeRefundState,
  listPaidPreviews,
} from "../../src/services/paidPreview.service.js";

const D = (n: number) => new Prisma.Decimal(n);
const settings = {
  id: "singleton",
  enabled: true,
  fee: D(49),
  softcoverAdjustment: D(49),
  hardcoverAdjustment: D(150),
  previewPercent: 75,
  heading: "h",
  description: "d",
  buttonLabel: "b",
  termsText: "t",
  gstin: null,
  sacCode: null,
  gstRatePercent: null,
  updatedAt: new Date(0),
};
const pages = Array.from({ length: 8 }, (_, i) => ({
  pageId: `p${i + 1}`,
  isPreviewPage: i < 2,
  page: { pageNumber: i + 1 },
}));
const session = {
  id: "s1",
  userId: "u1",
  comicId: "c1",
  isSample: false,
  status: "PREVIEW_READY",
  shippingCountry: null,
  notificationEmail: "a@example.test",
  order: null,
  sessionPages: pages,
};
const refunded = {
  id: "pp1",
  status: "REFUNDED",
  fee: D(49),
  razorpayOrderId: "rzp_old",
  razorpayPaymentId: "pay_old",
  disputeStatus: null,
  orderSessionId: "s1",
};

function arrange(existing: Record<string, unknown> | null, guardCount = 1) {
  db.paidPreviewSetting.findUnique.mockResolvedValue(settings);
  db.orderSession.findUnique.mockResolvedValue(session);
  db.siteSetting.findUnique.mockResolvedValue({ acceptingOrders: true });
  db.paidPreview.findUnique.mockResolvedValue(existing);
  db.paidPreview.count.mockResolvedValue(guardCount);
  db.paidPreview.updateMany.mockResolvedValue({ count: guardCount });
  db.pageVersion.deleteMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation((work) => work(db));
  mocks.createOrder.mockResolvedValue({ id: "rzp_new" });
  mocks.credit.mockResolvedValue(null);
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("buying the preview of a book again", () => {
  it("reopens the same purchase with a new Razorpay order after a refund was paid out", async () => {
    arrange(refunded);
    const result = await checkoutPaidPreview("s1", "u1");

    expect(result).toMatchObject({ razorpayOrderId: "rzp_new", amount: 4900 });
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    const write = db.paidPreview.updateMany.mock.calls[0]![0];
    // Guarded: only a refunded purchase, not lost in a dispute, with every refund paid out.
    expect(write.where).toMatchObject({
      id: "pp1",
      status: "REFUNDED",
      refunds: { some: {}, none: { status: { not: "PROCESSED" } } },
      // Only no dispute, or one that is over without being lost.
      OR: [{ disputeStatus: null }, { disputeStatus: { in: ["won", "closed"] } }],
    });
    expect(write.data).toMatchObject({
      status: "PENDING",
      razorpayOrderId: "rzp_new",
      fee: D(49),
      // The old order, and the old payment written down as a fee payment.
      supersededRazorpayOrderIds: { push: ["rzp_old", "pay:pay_old"] },
      paidAt: null,
      expiresAt: null,
      refundedAt: null,
      reminderDay: 0,
      disputeStatus: null,
      movedAt: null,
      // The first payment's voucher is not this purchase's: the new payment gets its own.
      receiptDocumentId: null,
    });
    // The old payment id stays until the new payment replaces it; no new row, no money moved.
    expect(write.data).not.toHaveProperty("razorpayPaymentId");
    expect(db.paidPreview.create).not.toHaveBeenCalled();
    expect(db.paidPreviewRefund.create).not.toHaveBeenCalled();
    expect(db.paidPreviewRefund.update).not.toHaveBeenCalled();
    expect(db.paidPreviewRefund.updateMany).not.toHaveBeenCalled();
    expect(db.previewInvoiceCounter.upsert).not.toHaveBeenCalled();
    expect(db.previewInvoiceCounter.update).not.toHaveBeenCalled();
    // Pages that failed the first time are made again.
    expect(db.pageVersion.deleteMany.mock.calls[0]![0].where).toMatchObject({
      orderSessionId: "s1",
      status: "FAILED",
    });
  });

  it("refuses while a refund is still open or failed, or the fee was lost in a dispute", async () => {
    arrange(refunded, 0);
    await expect(checkoutPaidPreview("s1", "u1")).rejects.toThrow(
      "refund of your earlier preview fee is not finished"
    );
    arrange({ ...refunded, disputeStatus: "lost" }, 0);
    await expect(checkoutPaidPreview("s1", "u1")).rejects.toThrow("cannot be bought again");
    expect(mocks.createOrder).not.toHaveBeenCalled();
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a fee that was invoiced, without asking for a refund state or touching a row", async () => {
    arrange({ ...refunded, status: "LAPSED" });
    await expect(checkoutPaidPreview("s1", "u1")).rejects.toThrow("cannot be bought again");
    expect(db.paidPreview.count).not.toHaveBeenCalled();
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
    expect(db.previewInvoiceCounter.upsert).not.toHaveBeenCalled();
  });

  it("still refuses a purchase that is paid or used", async () => {
    arrange({ ...refunded, status: "PAID" });
    await expect(checkoutPaidPreview("s1", "u1")).rejects.toThrow("already bought");
  });

  it("stops if the purchase changed between the check and the write", async () => {
    arrange(refunded);
    db.paidPreview.updateMany.mockResolvedValue({ count: 0 });
    await expect(checkoutPaidPreview("s1", "u1")).rejects.toThrow("This purchase changed");
    expect(db.pageVersion.deleteMany).not.toHaveBeenCalled();
  });
});

describe("the money of a reopened purchase", () => {
  const reopened = {
    id: "pp1",
    status: "PENDING",
    fee: D(49),
    razorpayOrderId: "rzp_new",
    razorpayPaymentId: "pay_old",
    orderSessionId: "s1",
    pageIds: ["p3"],
    orderSession: {
      id: "s1",
      status: "PREVIEW_READY",
      expiresAt: new Date(Date.now() + 86_400_000),
      filesDeletedAt: null,
      photoDeletedAt: null,
      order: null,
    },
  };
  const payment = { amount: 4900, currency: "INR", created_at: Math.floor(Date.now() / 1000) };

  function arrangePay() {
    db.paidPreview.findUniqueOrThrow.mockResolvedValue(reopened);
    db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
    db.pageVersion.findMany.mockResolvedValue([]);
    db.$transaction.mockImplementation((work) => work(db));
  }

  it("records the new payment once and replaces the old payment id", async () => {
    arrangePay();
    await applyPreviewPayment("pp1", "rzp_new", "pay_new", payment);
    expect(db.paidPreview.updateMany.mock.calls[0]![0]).toMatchObject({
      where: { id: "pp1", status: "PENDING", razorpayOrderId: "rzp_new" },
      data: { status: "PAID", razorpayPaymentId: "pay_new" },
    });
    expect(mocks.extra).not.toHaveBeenCalled();
  });

  it("does not refund or record again a late message about the old payment", async () => {
    arrangePay();
    await applyPreviewPayment("pp1", "rzp_old", "pay_old", payment);
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
    expect(mocks.extra).not.toHaveBeenCalled();
  });
});

describe("the admin purchases list", () => {
  function arrangeList(rows: Record<string, unknown>[] = []) {
    db.paidPreview.count.mockResolvedValue(rows.length);
    db.paidPreview.findMany.mockResolvedValue(rows);
    db.paidPreview.aggregate.mockResolvedValue({ _min: { expiresAt: null } });
    db.$queryRaw.mockResolvedValue([]);
    db.billingDocument.findMany.mockResolvedValue([]);
    db.user.findMany.mockResolvedValue([{ id: "u1", name: "Asha", email: "asha@example.test" }]);
  }
  const listed = (over: Record<string, unknown>) => ({
    id: "pp1",
    userId: "u1",
    status: "REFUNDED",
    fee: D(49),
    refunds: [],
    disputeStatus: null,
    paidAt: null,
    expiresAt: null,
    refundedAt: null,
    invoiceNumber: null,
    heldOrderId: null,
    heldAt: null,
    orderSession: { childName: "A", notificationEmail: null, comic: { title: "T" }, order: null },
    ...over,
  });

  it("shows everything but unpaid purchases when nothing is asked", async () => {
    arrangeList();
    await listPaidPreviews({ page: 1, pageSize: 20 });
    expect(db.paidPreview.findMany.mock.calls[0]![0].where).toEqual({ status: { not: "PENDING" } });
    // The only user lookup is for the names of the rows shown, not a search.
    expect(db.user.findMany.mock.calls[0]![0].where).toHaveProperty("id");
  });

  it("filters by status on the server", async () => {
    arrangeList();
    await listPaidPreviews({ page: 1, pageSize: 20, status: "LAPSED" });
    expect(db.paidPreview.count.mock.calls[0]![0].where).toEqual({ status: "LAPSED" });
  });

  it("searches all purchases in the database, with % and _ taken literally", async () => {
    arrangeList();
    db.$queryRaw.mockResolvedValueOnce([{ id: "pp9" }]);
    await listPaidPreviews({ page: 2, pageSize: 20, search: "50%_off\\x" });
    const query = db.$queryRaw.mock.calls[0]![0] as Prisma.Sql;
    expect(query.values).toEqual(Array(4).fill("%50\\%\\_off\\\\x%"));
    expect(query.sql).toContain("ILIKE ? ESCAPE");
    expect(query.sql).toContain('JOIN "user" u');
    // No cap on how many accounts match; the page still comes from the database.
    const call = db.paidPreview.findMany.mock.calls[0]![0];
    expect(call.where).toEqual({ status: { not: "PENDING" }, id: { in: ["pp9"] } });
    expect(call.skip).toBe(20);
    expect(call.take).toBe(20);
  });

  it("tells a refund that went through from one that failed, is waiting or was a lost dispute", async () => {
    const own = (status: string) => [{ razorpayPaymentId: "pay_1", status }];
    arrangeList([
      listed({ id: "a", razorpayPaymentId: "pay_1", refunds: own("PROCESSED") }),
      listed({ id: "b", razorpayPaymentId: "pay_1", refunds: own("FAILED") }),
      listed({ id: "c", razorpayPaymentId: "pay_1", refunds: own("REQUESTED") }),
      listed({ id: "d", razorpayPaymentId: "pay_1", disputeStatus: "lost" }),
      listed({ id: "e", status: "PAID" }),
    ]);
    const { entries } = await listPaidPreviews({ page: 1, pageSize: 20 });
    expect(entries.map((e) => e.feeRefund)).toEqual(["DONE", "FAILED", "WAITING", "LOST_DISPUTE", null]);
  });

  it("shows a lapse in the new numbering with its Tax Invoice and its GST", async () => {
    arrangeList([
      listed({ id: "n", status: "LAPSED" }),
      listed({ id: "o", status: "LAPSED", invoiceNumber: "PRV-26-00001" }),
    ]);
    db.billingDocument.findMany.mockResolvedValue([
      {
        paidPreviewId: "n",
        serial: "INV-26-27-00001",
        cgst: D(0),
        sgst: D(0),
        igst: new Prisma.Decimal("7.48"),
      },
    ]);
    const { entries } = await listPaidPreviews({ page: 1, pageSize: 20 });
    expect(entries[0]).toMatchObject({
      invoiceNumber: "INV-26-27-00001",
      invoiceGst: "7.48",
    });
    // An old style lapse keeps its own number.
    expect(entries[1]).toMatchObject({ invoiceNumber: "PRV-26-00001" });
    expect(db.billingDocument.findMany.mock.calls[0]![0].where).toMatchObject({
      docType: "INV",
      status: "ISSUED",
      paidPreviewId: { in: ["n", "o"] },
    });
  });

  it("is not told 'done' by an earlier refund or a refund of an extra payment", () => {
    const refunds = [
      { razorpayPaymentId: "pay_old", status: "PROCESSED" },
      { razorpayPaymentId: "pay_extra", status: "PROCESSED" },
      { razorpayPaymentId: "pay_new", status: "FAILED" },
    ];
    expect(feeRefundState({ razorpayPaymentId: "pay_new", disputeStatus: null, refunds })).toBe("FAILED");
    expect(
      feeRefundState({
        razorpayPaymentId: "pay_new",
        disputeStatus: null,
        refunds: refunds.slice(0, 2),
      })
    ).toBe("WAITING");
    expect(
      feeRefundState({ razorpayPaymentId: "pay_old", disputeStatus: null, refunds })
    ).toBe("DONE");
    // Accepted by Razorpay but not paid out yet is its own state.
    expect(
      feeRefundState({
        razorpayPaymentId: "pay_1",
        disputeStatus: null,
        refunds: [{ razorpayPaymentId: "pay_1", status: "PENDING" }],
      })
    ).toBe("PENDING");
  });
});

// The payment webhook and the paid preview: a fee is never taken for a book payment or an orphan,
// and a book paid with a credit that has gone is cancelled and refunded.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  webhookEvent: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  order: { findUnique: vi.fn() },
  orderSession: { updateMany: vi.fn() },
  paidPreview: { findUnique: vi.fn() },
  $transaction: vi.fn(),
}));
const tx = vi.hoisted(() => ({
  $executeRaw: vi.fn(async () => 0),
  order: { updateMany: vi.fn(), findUnique: vi.fn() },
  orderSession: { updateMany: vi.fn(), findUnique: vi.fn() },
}));
const mocks = vi.hoisted(() => ({
  flag: vi.fn(),
  handlePreview: vi.fn(),
  useCredit: vi.fn(),
  returnCredit: vi.fn(),
  feeRefund: vi.fn(),
  cancel: vi.fn(),
  send: vi.fn(),
  announce: vi.fn(),
  bill: vi.fn(),
  superseded: vi.fn(),
  redeem: vi.fn(),
  releaseCoupon: vi.fn(),
  enqueue: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: mocks.loggerError,
    debug: vi.fn(),
  },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));
vi.mock("../../src/lib/razorpay.js", () => ({
  verifyWebhookSignature: () => true,
  toSmallestUnit: (n: number) => Math.round(n * 100),
}));
vi.mock("../../src/services/paidPreview.service.js", () => ({
  handlePreviewPayment: mocks.handlePreview,
}));
vi.mock("../../src/services/paidPreviewCredit.service.js", () => ({
  useCreditInTx: mocks.useCredit,
  returnUsedCreditInTx: mocks.returnCredit,
}));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({
  refundPreviewFee: mocks.feeRefund,
}));
vi.mock("../../src/services/refund.service.js", () => ({
  cancelAndOpenRefundInTx: mocks.cancel,
  sendRefund: mocks.send,
  emailCancellationOnce: mocks.announce,
}));
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: mocks.flag,
}));
vi.mock("../../src/services/billing/billOfSupplyDocument.service.js", () => ({
  issueBillOfSupplyInTx: vi.fn(async () => null),
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  finishBillingDocument: vi.fn(),
}));
vi.mock("../../src/services/billOfSupply.service.js", () => ({
  assignBillNumber: mocks.bill,
}));
vi.mock("../../src/services/couponCheckout.service.js", () => ({
  findOrderBySupersededRazorpayOrderId: mocks.superseded,
  redeemCouponInTx: mocks.redeem,
  releaseCouponInTx: mocks.releaseCoupon,
}));
vi.mock("../../src/services/session.service.js", () => ({
  enqueuePaidGenerationJobs: mocks.enqueue,
  maybeMarkPaidReady: vi.fn(),
}));
vi.mock("../../src/websocket/event.js", () => ({
  emitSessionPaidReady: vi.fn(),
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyBookReady: vi.fn(),
  notifyPaidAfterDeletion: vi.fn(),
  notifyPaymentReceived: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/teamMail.service.js", () => ({
  notifyTeamNewOrder: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/shiprocket.service.js", () => ({}));
vi.mock("../../src/services/coupon.service.js", () => ({
  switchOffUsedUpCouponOfOrder: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/erasedMessage.service.js", () => ({
  scrubIfOrderErased: vi.fn(),
  scrubIfPreviewErased: vi.fn(),
}));
vi.mock("../../src/services/extraPayment.service.js", () => ({
  refundReplacedPayment: vi.fn(),
}));
vi.mock("../../src/services/refundEvents.service.js", () => ({}));

import { Prisma } from "../../src/generated/prisma/client.js";
import { handleRazorpayWebhook } from "../../src/services/webhook.service.js";

const order = (changes: Record<string, unknown> = {}) => ({
  id: "o1",
  orderSessionId: "s1",
  status: "CREATED",
  amount: new Prisma.Decimal(950),
  currency: "INR",
  couponCode: null,
  paidPreviewId: "pp1",
  orderSession: { id: "s1", status: "AWAITING_PAYMENT" },
  ...changes,
});

const capture = (createdAt?: number) =>
  handleRazorpayWebhook(
    Buffer.from(
      JSON.stringify({
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_1",
              order_id: "rzp_1",
              amount: 95000,
              currency: "INR",
              ...(createdAt && { created_at: createdAt }),
            },
          },
        },
      })
    ),
    "sig",
    "evt_1"
  );

beforeEach(() => {
  vi.resetAllMocks();
  for (const fn of [
    db.webhookEvent.create,
    db.webhookEvent.update,
    db.webhookEvent.delete,
  ]) {
    fn.mockResolvedValue({});
  }
  db.order.findUnique.mockResolvedValue(order());
  db.orderSession.updateMany.mockResolvedValue({ count: 1 });
  db.paidPreview.findUnique.mockResolvedValue(null);
  db.$transaction.mockImplementation((work) => work(tx));
  tx.order.updateMany.mockResolvedValue({ count: 1 });
  tx.orderSession.updateMany.mockResolvedValue({ count: 1 });
  tx.orderSession.findUnique.mockResolvedValue({
    photoDeletedAt: null,
    filesDeletedAt: null,
  });
  tx.$executeRaw.mockResolvedValue(0);
  mocks.flag.mockResolvedValue(false);
  mocks.cancel.mockResolvedValue({ id: "r1" });
  mocks.send.mockResolvedValue({});
  mocks.announce.mockResolvedValue(undefined);
  mocks.enqueue.mockResolvedValue(0);
});

describe("payment.captured and the paid preview", () => {
  it("hands a preview fee to the purchase and treats it as nothing else", async () => {
    db.order.findUnique.mockResolvedValue(null);
    mocks.handlePreview.mockResolvedValue(true);
    await capture();
    expect(mocks.handlePreview).toHaveBeenCalledWith(
      "rzp_1",
      "pay_1",
      expect.anything()
    );
    expect(mocks.superseded).not.toHaveBeenCalled();
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it("drops the event row when recording the fee fails, so it is retried", async () => {
    db.order.findUnique.mockResolvedValue(null);
    mocks.handlePreview.mockRejectedValue(new Error("db down"));
    await expect(capture()).rejects.toThrow("db down");
    expect(db.webhookEvent.delete).toHaveBeenCalledWith({
      where: { eventId: "evt_1" },
    });
  });

  it("uses the credit with the payment and bills the order", async () => {
    mocks.useCredit.mockResolvedValue(true);
    await capture();
    expect(mocks.useCredit).toHaveBeenCalledWith(tx, "pp1", "o1", undefined);
    expect(mocks.bill).toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("still records the payment when the billing switch cannot be read, and keeps the event row", async () => {
    mocks.flag.mockRejectedValue(new Error("db down"));
    mocks.useCredit.mockResolvedValue(true);
    await expect(capture()).resolves.toBeUndefined();
    expect(tx.order.updateMany).toHaveBeenCalled();
    expect(mocks.bill).toHaveBeenCalled();
    expect(db.webhookEvent.delete).not.toHaveBeenCalled();
    // The longer transaction limits are used, as for the new billing, because the answer is not known.
    expect(db.$transaction.mock.calls[0]![1]).toBeDefined();
  });

  it("hands the time of the payment to the credit, so a late message does not cost an early payer", async () => {
    mocks.useCredit.mockResolvedValue(true);
    await capture(1_800_000_000);
    expect(mocks.useCredit).toHaveBeenCalledWith(
      tx,
      "pp1",
      "o1",
      new Date(1_800_000_000_000)
    );
  });

  it("cancels and refunds when the credit had gone: no bill and no book", async () => {
    mocks.useCredit.mockResolvedValue(false);
    await capture();
    expect(mocks.cancel).toHaveBeenCalledWith(
      tx,
      "o1",
      expect.stringContaining("preview credit")
    );
    expect(mocks.send).toHaveBeenCalledWith("r1");
    expect(mocks.redeem).not.toHaveBeenCalled();
    expect(mocks.bill).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("gives the credit back when the coupon is what refuses the order", async () => {
    mocks.useCredit.mockResolvedValue(true);
    mocks.redeem.mockResolvedValue("over_limit");
    await capture();
    expect(mocks.returnCredit).toHaveBeenCalledWith(tx, "o1");
    expect(mocks.cancel).toHaveBeenCalled();
  });

  it("refunds this book's own unused fee when the book was paid without any credit", async () => {
    db.order.findUnique.mockResolvedValue(order({ paidPreviewId: null }));
    db.paidPreview.findUnique.mockResolvedValue({ id: "pp9", status: "PAID" });
    await capture();
    expect(mocks.feeRefund).toHaveBeenCalledWith("pp9");
  });
});

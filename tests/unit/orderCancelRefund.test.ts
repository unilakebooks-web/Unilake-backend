// Admin cancellation with refund, the refund of a shipped order, Razorpay's refund and dispute
// messages and the sweep. The database and Razorpay are pretend ones (refundFakes.ts); no
// call leaves the machine.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  cancelOrder: vi.fn(),
  notifyRefundAccepted: vi.fn(async () => ({ sent: true })),
  notifyOrderCancelled: vi.fn(async () => ({ sent: true })),
  remove: vi.fn(async () => undefined),
  openFeeRefund: vi.fn(async () => ({ id: "fee-row" })),
  sendFeeRefund: vi.fn(async () => undefined),
  returnCredit: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({
  openFeeRefundInTx: mocks.openFeeRefund,
  sendPreviewRefundSafely: mocks.sendFeeRefund,
  recordPreviewRefundEvent: async () => false,
}));
vi.mock("../../src/services/paidPreviewCredit.service.js", () => ({
  returnUsedCreditInTx: mocks.returnCredit,
}));

vi.mock("../../src/lib/prisma.js", async () => ({
  prisma: (await import("./refundFakes.js")).prismaFake,
}));
vi.mock("../../src/config/env.js", () => ({
  config: {
    razorpay: {
      razorpayKeyId: "rzp_test_fake",
      razorpayKeySecret: "fake",
      razorpayWebhookSecret: "fake",
    },
  },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/jobs/queues.js", () => {
  const queue = { getJob: vi.fn(async () => ({ remove: mocks.remove })) };
  return {
    sdGenerationQueue: queue,
    pdfCompilationQueue: queue,
    shiprocketQueue: queue,
  };
});
vi.mock("../../src/lib/shiprocket.js", () => ({
  cancelOrder: mocks.cancelOrder,
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyRefundAccepted: mocks.notifyRefundAccepted,
  notifyOrderCancelled: mocks.notifyOrderCancelled,
}));
vi.mock("../../src/services/couponCheckout.service.js", () => ({
  releasePaidCouponInTx: async (tx: any, orderId: string) =>
    tx.couponRedemption.updateMany({
      where: { orderId },
      data: { status: "RELEASED" },
    }),
}));

import {
  db,
  razorpayFake,
  fetchFake,
  resetFakes,
  addOrder,
} from "./refundFakes.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { cancelPaidOrder } from "../../src/services/orderCancel.service.js";
import {
  closeFailedRefund,
  recordManualRefund,
  refundMove,
  refundOrder,
  sweepRefunds,
} from "../../src/services/refund.service.js";
import {
  handleDisputeEvent,
  handleRefundEvent,
} from "../../src/services/refundEvents.service.js";
import { cancelPlan, refundState } from "../../src/utils/refundState.js";

const ADMIN = "admin-1";
const reason = "Customer asked";
const order = () => db.orders[0]!;
const later = () => new Date(Date.now() + 3 * 60_000);
const cancel = (extra = {}) =>
  cancelPaidOrder(order().id, { reason, ...extra }, ADMIN);

beforeEach(() => {
  resetFakes();
  mocks.cancelOrder.mockReset().mockResolvedValue({ cancelledCount: 1 });
  mocks.notifyRefundAccepted.mockClear();
  mocks.notifyOrderCancelled.mockClear();
  mocks.remove.mockClear();
  vi.stubGlobal("fetch", fetchFake);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("cancelPlan", () => {
  const plan = (status: string, extra = {}) =>
    cancelPlan({ status: status as never, ...extra });

  it("decides by stage", () => {
    expect(plan("CREATED").action).toBe("none");
    for (const status of ["PAID", "GENERATED", "CONFIRMED"]) {
      expect(plan(status)).toMatchObject({
        action: "cancel",
        courier: "none",
        releaseCoupon: true,
      });
    }
    expect(plan("READY_TO_SHIP", { shiprocketOrderId: "9" })).toMatchObject({
      courier: "api",
    });
    expect(
      plan("READY_TO_SHIP", { shiprocketOrderId: "9", awbNumber: "A" })
    ).toMatchObject({
      courier: "panel",
    });
    expect(
      plan("SHIPROCKET_FAILED", { awbNumber: "A", trackingStatus: "LOST" })
    ).toMatchObject({
      action: "cancel",
      courier: "none",
      releaseCoupon: false,
    });
    expect(
      plan("SHIPROCKET_FAILED", { awbNumber: "A", trackingStatus: "??" }).action
    ).toBe("refund");
    expect(
      plan("SHIPROCKET_FAILED", { trackingStatus: "DELIVERED" }).action
    ).toBe("refund");
    for (const status of ["SHIPPED", "DELIVERED", "CANCELLED"]) {
      expect(plan(status).action).toBe("refund");
    }
  });

  it("labels the refunded total", () => {
    const state = (refunded: number) =>
      refundState({
        amount: new Prisma.Decimal(10),
        refundedAmount: new Prisma.Decimal(refunded),
      });
    expect([state(0), state(4), state(10)]).toEqual([
      "NONE",
      "PARTIAL",
      "FULL",
    ]);
  });
});

describe("cancelling a paid order", () => {
  it("sends the preview fee back too unless the admin unticks it, then returns the credit", async () => {
    addOrder({ paidPreviewId: "pp1" });
    await cancel();
    expect(mocks.openFeeRefund).toHaveBeenCalledWith(expect.anything(), "pp1", ["APPLIED"]);
    expect(mocks.sendFeeRefund).toHaveBeenCalledWith({ id: "fee-row" });
    expect(mocks.returnCredit).not.toHaveBeenCalled();
    // The book refund stays what Razorpay charged for the book.
    expect(razorpayFake.posts).toHaveLength(1);

    resetFakes();
    mocks.openFeeRefund.mockClear();
    addOrder({ paidPreviewId: "pp1" });
    await cancel({ refundPreviewFee: false });
    expect(mocks.openFeeRefund).not.toHaveBeenCalled();
    expect(mocks.returnCredit).toHaveBeenCalledWith(expect.anything(), order().id);

    // The courier lost the parcel, so the coupon use stays used: the credit still comes back.
    resetFakes();
    mocks.returnCredit.mockClear();
    addOrder({ paidPreviewId: "pp1", status: "SHIPROCKET_FAILED", trackingStatus: "LOST" });
    expect(cancelPlan(order() as never)).toMatchObject({ action: "cancel", releaseCoupon: false });
    await cancel({ refundPreviewFee: false });
    expect(mocks.returnCredit).toHaveBeenCalledWith(expect.anything(), order().id);
  });

  it("flips it, releases the coupon, refunds everything once and emails once", async () => {
    addOrder();
    db.redemptions.push({
      orderId: order().id,
      status: "REDEEMED",
      coupon: { code: "ONE", isActive: false, usageLimit: 1 },
    });

    const result = await cancel();

    expect(order()).toMatchObject({
      status: "CANCELLED",
      cancelledById: ADMIN,
      cancelReason: reason,
    });
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
    expect(db.redemptions[0]!.status).toBe("RELEASED");
    expect(result.couponNote).toContain("ONE");
    expect(result.refund).toMatchObject({
      status: "PROCESSED",
      amount: "999.00",
    });
    expect(razorpayFake.posts).toHaveLength(1);
    const row = db.refunds[0]!;
    expect(razorpayFake.posts[0]!.headers["X-Refund-Idempotency"]).toBe(row.id);
    expect(razorpayFake.posts[0]!.body).toEqual({
      amount: 99900,
      speed: "normal",
      receipt: row.id,
      notes: { orderId: order().id },
    });
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledTimes(1);
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledWith(order().id, {
      state: "started",
      amount: "INR 999.00",
    });
    expect(mocks.notifyRefundAccepted).not.toHaveBeenCalled();
    expect(mocks.remove).toHaveBeenCalled();
    await expect(cancel()).rejects.toThrow("already cancelled");
    expect(razorpayFake.posts).toHaveLength(1);
  });

  it("two presses at once make one cancellation and one refund", async () => {
    addOrder();
    const results = await Promise.allSettled([cancel(), cancel()]);
    expect(results.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(db.refunds).toHaveLength(1);
    expect(razorpayFake.posts).toHaveLength(1);
  });

  it.each([
    ["USD", "12.50", 1250],
    ["JPY", "1500", 1500],
    ["KWD", "3.50", 3500],
  ])(
    "refunds %s in the order's currency and smallest unit",
    async (currency, amount, units) => {
      addOrder({ currency, amount: new Prisma.Decimal(amount) });
      await cancel();
      expect(razorpayFake.posts[0]!.body.amount).toBe(units);
      expect(db.refunds[0]!.currency).toBe(currency);
    }
  );

  it("refunds only what was not refunded before", async () => {
    addOrder({ refundedAmount: new Prisma.Decimal(100) });
    db.refunds.push({
      id: "old",
      orderId: order().id,
      status: "PROCESSED",
      amount: new Prisma.Decimal(100),
    });
    await cancel();
    expect(razorpayFake.posts[0]!.body.amount).toBe(89900);
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
  });

  it("refuses unpaid and shipped orders without changing them", async () => {
    addOrder({ status: "CREATED" });
    await expect(cancel()).rejects.toThrow("not been paid");
    order().status = "SHIPPED";
    await expect(cancel()).rejects.toThrow("Use Refund");
    expect(order().cancelRequestedAt).toBeNull();
    expect(db.refunds).toHaveLength(0);
  });

  it("refuses while a dispute is open or a refund is in progress", async () => {
    addOrder({ disputeStatus: "open" });
    await expect(cancel()).rejects.toThrow("disputed");
    order().disputeStatus = null;
    db.refunds.push({
      id: "r",
      orderId: order().id,
      status: "PENDING",
      amount: new Prisma.Decimal(1),
    });
    await expect(cancel()).rejects.toThrow("in progress");
    expect(order().status).toBe("PAID");
  });

  it("asks for the printer confirmation", async () => {
    addOrder({ status: "CONFIRMED", sentToPrinterAt: new Date() });
    await expect(cancel()).rejects.toMatchObject({
      code: "PRINTER_CONFIRMATION_REQUIRED",
    });
    expect(order().cancelRequestedAt).toBeNull();
    await cancel({ printerInformed: true });
    expect(order().status).toBe("CANCELLED");
  });

  it("cancels the courier booking first when there is no AWB", async () => {
    addOrder({ status: "READY_TO_SHIP", shiprocketOrderId: "555" });
    mocks.cancelOrder.mockImplementation(async () => {
      expect(order().status).toBe("READY_TO_SHIP");
      expect(order().cancelRequestedAt).toBeInstanceOf(Date);
      expect(db.refunds).toHaveLength(0);
    });
    await cancel();
    expect(mocks.cancelOrder).toHaveBeenCalledWith({
      shiprocketOrderIds: ["555"],
    });
    expect(order().status).toBe("CANCELLED");
  });

  it("asks for the panel confirmation once an AWB exists, and calls nothing", async () => {
    addOrder({
      status: "READY_TO_SHIP",
      shiprocketOrderId: "555",
      awbNumber: "A1",
    });
    await expect(cancel()).rejects.toMatchObject({
      code: "COURIER_CONFIRMATION_REQUIRED",
    });
    await cancel({ courierCancelled: true });
    expect(mocks.cancelOrder).not.toHaveBeenCalled();
    expect(order().status).toBe("CANCELLED");
  });

  it("a refusal by the courier lets the order go again", async () => {
    addOrder({ status: "READY_TO_SHIP", shiprocketOrderId: "555" });
    mocks.cancelOrder.mockRejectedValue(
      new Error("Shiprocket /orders/cancel failed with HTTP 422: no")
    );
    await expect(cancel()).rejects.toMatchObject({
      code: "COURIER_CANCEL_FAILED",
    });
    expect(order()).toMatchObject({
      status: "READY_TO_SHIP",
      cancelRequestedAt: null,
    });
    expect(razorpayFake.posts).toHaveLength(0);
  });

  it("no answer from the courier holds the order, and a later press finishes", async () => {
    addOrder({ status: "READY_TO_SHIP", shiprocketOrderId: "555" });
    mocks.cancelOrder.mockRejectedValueOnce(new Error("fetch failed"));
    await expect(cancel()).rejects.toMatchObject({
      code: "COURIER_CANCEL_UNKNOWN",
    });
    expect(order().cancelRequestedAt).toBeInstanceOf(Date);
    await expect(cancel()).rejects.toThrow("already being cancelled");

    order().cancelRequestedAt = new Date(Date.now() - 2 * 60_000);
    mocks.cancelOrder.mockRejectedValueOnce(
      new Error("failed with HTTP 400: Order already cancelled")
    );
    await cancel();
    expect(order().status).toBe("CANCELLED");
    expect(db.refunds).toHaveLength(1);
  });

  it("does not flip when an AWB appears during the courier call", async () => {
    addOrder({ status: "READY_TO_SHIP", shiprocketOrderId: "555" });
    mocks.cancelOrder.mockImplementation(async () => {
      order().awbNumber = "A9";
    });
    await expect(cancel()).rejects.toThrow("changed");
    expect(order().status).toBe("READY_TO_SHIP");
    expect(db.refunds).toHaveLength(0);
  });

  it("keeps the coupon used when the courier ended the shipment", async () => {
    addOrder({
      status: "SHIPROCKET_FAILED",
      awbNumber: "A1",
      trackingStatus: "RTO DELIVERED",
    });
    db.redemptions.push({ orderId: order().id, status: "REDEEMED" });
    await cancel();
    expect(db.redemptions[0]!.status).toBe("REDEEMED");
    expect(order().status).toBe("CANCELLED");
  });
});

describe("an unclear or refused answer from Razorpay", () => {
  it.each(["timeout", "500", "409", "inProgress"] as const)(
    "%s keeps the request, and the sweep sends the same request again",
    async (mode) => {
      addOrder();
      razorpayFake.next = [mode];
      const result = await cancel();
      expect(result.status).toBe("CANCELLED");
      expect(result.refund).toMatchObject({ status: "REQUESTED" });
      expect(order().refundedAmount.toFixed(2)).toBe("0.00");
      expect(mocks.notifyRefundAccepted).not.toHaveBeenCalled();
      expect(mocks.notifyOrderCancelled).toHaveBeenCalledWith(order().id, {
        state: "waiting",
      });

      expect(await sweepRefunds(later())).toBe(1);
      expect(razorpayFake.posts).toHaveLength(2);
      expect(razorpayFake.posts[1]).toEqual(razorpayFake.posts[0]);
      expect(razorpayFake.refunds).toHaveLength(1);
      expect(db.refunds[0]!.status).toBe("PROCESSED");
      expect(mocks.notifyOrderCancelled).toHaveBeenCalledTimes(1);
      expect(mocks.notifyRefundAccepted).toHaveBeenCalledTimes(1);
    }
  );

  it("a lost answer is found by its receipt and never sent twice", async () => {
    addOrder();
    razorpayFake.next = ["lost"];
    await cancel();
    await sweepRefunds(later());
    expect(razorpayFake.posts).toHaveLength(1);
    expect(db.refunds[0]).toMatchObject({
      status: "PROCESSED",
      razorpayRefundId: "rfnd_1",
    });
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
  });

  it("nothing is sent while the refunds at Razorpay cannot be listed", async () => {
    addOrder();
    razorpayFake.listDown = true;
    await cancel();
    await sweepRefunds(later());
    expect(razorpayFake.posts).toHaveLength(0);
    expect(db.refunds[0]!.status).toBe("REQUESTED");
  });

  it("a plain refusal fails with the reason, and a new refund can be made", async () => {
    addOrder();
    razorpayFake.next = ["400"];
    const result = await cancel();
    expect(result.refund).toMatchObject({
      status: "FAILED",
      failureReason: "Your account does not have enough balance",
    });
    const retry = await refundOrder(
      order().id,
      { alreadyRefunded: "0", reason },
      ADMIN
    );
    expect(retry.refund).toMatchObject({
      status: "PROCESSED",
      amount: "999.00",
    });
  });

  it("a pending refund counts, emails, and the sweep settles it", async () => {
    addOrder();
    razorpayFake.next = ["pending"];
    await cancel();
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledTimes(1);
    razorpayFake.refunds[0]!.status = "failed";
    await sweepRefunds(new Date(Date.now() + 2 * 3_600_000));
    expect(db.refunds[0]!.status).toBe("FAILED");
    expect(order().refundedAmount.toFixed(2)).toBe("0.00");
  });
});

describe("refunding a shipped or delivered order", () => {
  const refund = (input: { amount?: string; alreadyRefunded?: string }) =>
    refundOrder(order().id, { alreadyRefunded: "0", reason, ...input }, ADMIN);

  it("takes part amounts up to the total and no further", async () => {
    addOrder({ status: "DELIVERED" });
    await refund({ amount: "400" });
    await expect(refund({ amount: "400" })).rejects.toThrow("reload");
    await expect(
      refund({ amount: "600", alreadyRefunded: "400" })
    ).rejects.toThrow("at most 599.00");
    await refund({ alreadyRefunded: "400.00" });
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
    expect(order().status).toBe("DELIVERED");
    await expect(refund({ alreadyRefunded: "999" })).rejects.toThrow("in full");
  });

  it("two clicks at once send one refund", async () => {
    addOrder({ status: "SHIPPED" });
    razorpayFake.next = ["pending"];
    const results = await Promise.allSettled([
      refund({ amount: "500" }),
      refund({ amount: "500" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(razorpayFake.posts).toHaveLength(1);
  });

  it("validates the amount for the currency", async () => {
    addOrder({ status: "DELIVERED" });
    await expect(refund({ amount: "0.50" })).rejects.toThrow("at least");
    await expect(refund({ amount: "0" })).rejects.toThrow("above zero");
    order().currency = "JPY";
    await expect(refund({ amount: "10.5" })).rejects.toThrow("decimal");
    expect(razorpayFake.posts).toHaveLength(0);
  });

  it("an order that can still be cancelled is sent to Cancel", async () => {
    addOrder({ status: "PAID" });
    await expect(refund({})).rejects.toThrow("Use Cancel");
  });
});

describe("Razorpay refund messages", () => {
  const entity = (extra = {}) => ({
    id: "rfnd_x",
    payment_id: "pay_1",
    amount: 10000,
    status: "pending",
    ...extra,
  });
  const send = (
    type: string,
    refund = entity(),
    payment = { id: "pay_1", captured: true }
  ) => handleRefundEvent(`refund.${type}`, `evt_${type}`, refund, payment);

  it("records a dashboard refund without cancelling, once, in any order", async () => {
    addOrder({ status: "GENERATED" });
    await send("processed", entity({ status: "processed" }));
    await send("created");
    await send("processed", entity({ status: "processed" }));
    expect(db.refunds).toHaveLength(1);
    expect(db.refunds[0]).toMatchObject({
      source: "RAZORPAY",
      status: "PROCESSED",
    });
    expect(order().status).toBe("GENERATED");
    expect(order().refundedAmount.toFixed(2)).toBe("100.00");
    expect(mocks.notifyRefundAccepted).not.toHaveBeenCalled();
  });

  it("matches our own request by receipt, and emails once", async () => {
    addOrder();
    razorpayFake.next = ["timeout"];
    await cancel();
    const mine = entity({
      id: "rfnd_y",
      amount: 99900,
      receipt: db.refunds[0]!.id,
    });
    await send("created", mine);
    await send("processed", mine);
    expect(db.refunds).toHaveLength(1);
    expect(db.refunds[0]).toMatchObject({
      source: "ADMIN",
      status: "PROCESSED",
    });
    expect(mocks.notifyRefundAccepted).toHaveBeenCalledTimes(1);
  });

  it("a failure stops counting, and a late 'created' does not bring it back", async () => {
    addOrder();
    await send("created");
    await send("failed");
    await send("created");
    expect(db.refunds[0]!.status).toBe("FAILED");
    expect(order().refundedAmount.toFixed(2)).toBe("0.00");
  });

  it("ignores an automatic refund of an uncaptured payment and a second payment's refund", async () => {
    addOrder({ supersededRazorpayOrderIds: ["order_old"] });
    await send("created", entity(), { id: "pay_1", captured: false });
    await handleRefundEvent(
      "refund.created",
      "e",
      entity({ payment_id: "pay_2" }),
      {
        id: "pay_2",
        order_id: "order_old",
      } as never
    );
    expect(db.refunds).toHaveLength(0);
  });
});

describe("disputes", () => {
  const dispute = { id: "disp_1", payment_id: "pay_1", amount: 99900 };
  const send = (phase: string, id = "disp_1") =>
    handleDisputeEvent(
      `payment.dispute.${phase}`,
      `evt_${phase}`,
      { ...dispute, id },
      undefined
    );

  it("shows the state, never goes back, and a lost one counts as a refund once", async () => {
    addOrder({ status: "DELIVERED" });
    await send("created");
    expect(order().disputeStatus).toBe("open");
    await expect(
      refundOrder(order().id, { alreadyRefunded: "0", reason }, ADMIN)
    ).rejects.toThrow("disputed");
    await send("lost");
    await send("under_review");
    await send("lost");
    expect(order()).toMatchObject({
      disputeStatus: "lost",
      status: "DELIVERED",
    });
    expect(db.refunds).toHaveLength(1);
    expect(db.refunds[0]).toMatchObject({
      source: "DISPUTE_LOST",
      status: "PROCESSED",
    });
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
  });

  it("a won dispute takes no money", async () => {
    addOrder({ status: "DELIVERED" });
    await send("created");
    await send("won");
    expect(db.refunds).toHaveLength(0);
    expect(order().disputeStatus).toBe("won");
  });
});

describe("refunds made at Razorpay that the ledger does not know", () => {
  const outside = (amount: number, status = "processed") =>
    razorpayFake.refunds.push({
      id: `rfnd_ext_${amount}`,
      payment_id: "pay_1",
      amount,
      status,
    });
  const refund = (input: { amount?: string; alreadyRefunded: string }) =>
    refundOrder(order().id, { reason, ...input }, ADMIN);
  const noAnswer = async () => ({
    ok: false,
    status: 503,
    json: async () => ({}),
  });

  it("is recorded and nothing is sent until the screen is reloaded", async () => {
    addOrder({ status: "DELIVERED" });
    outside(40000);
    await expect(
      refund({ amount: "600", alreadyRefunded: "0" })
    ).rejects.toThrow("Reload");
    expect(razorpayFake.posts).toHaveLength(0);
    expect(db.refunds).toHaveLength(1);
    expect(db.refunds[0]).toMatchObject({ source: "RAZORPAY" });
    expect(order().refundedAmount.toFixed(2)).toBe("400.00");

    await refund({ alreadyRefunded: "400" });
    expect(razorpayFake.posts[0]!.body.amount).toBe(59900);
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
  });

  it("found only at sending time, the request is not sent", async () => {
    addOrder({ status: "DELIVERED" });
    outside(40000);
    // The first look (before the request is made) gets no answer.
    fetchFake.mockImplementationOnce(noAnswer);
    await expect(
      refund({ amount: "600", alreadyRefunded: "0" })
    ).rejects.toThrow("nothing was sent");
    expect(razorpayFake.posts).toHaveLength(0);
    const own = db.refunds.find((r) => r.source === "ADMIN")!;
    expect(own.status).toBe("FAILED");
    // The 400 found does not cover the 600 asked for, so it stays open.
    expect(own.closedAt).toBeNull();
  });

  it.each([
    ["before", 0],
    ["while sending", 1],
  ])("cancel refunds only what is left (found %s)", async (_when, misses) => {
    addOrder();
    outside(40000);
    if (misses) fetchFake.mockImplementationOnce(noAnswer);
    const result = await cancel();
    expect(razorpayFake.posts).toHaveLength(1);
    expect(razorpayFake.posts[0]!.body.amount).toBe(59900);
    expect(result.refund).toMatchObject({
      status: "PROCESSED",
      amount: "599.00",
    });
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledTimes(1);
  });

  it("cancel of a fully refunded order sends nothing and still tells the customer", async () => {
    addOrder();
    outside(99900, "pending");
    const result = await cancel();
    expect(result.refund).toBeNull();
    expect(razorpayFake.posts).toHaveLength(0);
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledWith(order().id, {
      state: "refunded",
      amount: "INR 999.00",
    });
  });
});

describe("a rest too small for Razorpay to refund", () => {
  const almostAll = () => {
    addOrder();
    razorpayFake.refunds.push({
      id: "rfnd_ext",
      payment_id: "pay_1",
      amount: 99850,
      status: "processed",
    });
  };

  it("does not stop the cancellation, and nothing more is sent or promised", async () => {
    almostAll();
    const result = await cancel();
    expect(order().status).toBe("CANCELLED");
    expect(result.refund).toBeNull();
    expect(razorpayFake.posts).toHaveLength(0);
    expect(db.refunds).toHaveLength(1);
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledWith(order().id, {
      state: "refunded",
      amount: "INR 998.50",
    });
  });

  it("is still refused as an amount an admin asks to refund", async () => {
    almostAll();
    await cancel();
    await expect(
      refundOrder(order().id, { alreadyRefunded: "998.5", reason }, ADMIN)
    ).rejects.toThrow("at least");
    expect(razorpayFake.posts).toHaveLength(0);
  });
});

describe("telling the customer about a cancellation", () => {
  it("says the refund is still to come when Razorpay refuses, once", async () => {
    addOrder();
    razorpayFake.next = ["400"];
    await cancel();
    await sweepRefunds(later());
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledTimes(1);
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledWith(order().id, {
      state: "waiting",
    });
    // A later refund that works is announced by its own mail.
    await refundOrder(order().id, { alreadyRefunded: "0", reason }, ADMIN);
    expect(mocks.notifyRefundAccepted).toHaveBeenCalledTimes(1);
  });

  it("the sweep tells a customer who was never told", async () => {
    addOrder({
      status: "CANCELLED",
      cancelledAt: new Date(Date.now() - 10 * 60_000),
    });
    await sweepRefunds();
    await sweepRefunds();
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledTimes(1);
    expect(mocks.notifyOrderCancelled).toHaveBeenCalledWith(order().id, {
      state: "none",
    });
  });
});

describe("the coupon when the courier shows the booking as cancelled", () => {
  const cancelled = {
    status: "SHIPROCKET_FAILED",
    awbNumber: "A1",
    trackingStatus: "CANCELED",
  };
  it.each([
    ["before the parcel left", {}, {}, "RELEASED"],
    [
      "cancelled by us in the panel",
      { shippedAt: new Date() },
      { courierCancelled: true },
      "RELEASED",
    ],
    [
      "between two presses",
      { shippedAt: new Date(), cancelRequestedAt: new Date(0) },
      {},
      "RELEASED",
    ],
    ["by the courier after pickup", { shippedAt: new Date() }, {}, "REDEEMED"],
  ])("%s", async (_name, data, input, expected) => {
    addOrder({ ...cancelled, ...data });
    db.redemptions.push({ orderId: order().id, status: "REDEEMED" });
    await cancel(input);
    expect(db.redemptions[0]!.status).toBe(expected);
  });
});

describe("failed and unanswered requests", () => {
  it("an accepted refund settles an earlier failed one", async () => {
    addOrder({ status: "DELIVERED" });
    razorpayFake.next = ["400"];
    await refundOrder(
      order().id,
      { amount: "100", alreadyRefunded: "0", reason },
      ADMIN
    );
    expect(db.refunds[0]!.closedAt).toBeNull();
    await refundOrder(
      order().id,
      { amount: "100", alreadyRefunded: "0", reason },
      ADMIN
    );
    expect(db.refunds[0]!.closedAt).toBeInstanceOf(Date);
  });

  it("an admin can close a failed refund, once", async () => {
    addOrder({ status: "DELIVERED" });
    razorpayFake.next = ["400"];
    await refundOrder(order().id, { alreadyRefunded: "0", reason }, ADMIN);
    const id = db.refunds[0]!.id;
    const result = await closeFailedRefund(
      order().id,
      id,
      "Paid by bank transfer",
      ADMIN
    );
    expect(result.refund.closedAt).toBeInstanceOf(Date);
    expect(db.refunds[0]!.failureReason).toContain("Paid by bank transfer");
    await expect(
      closeFailedRefund(order().id, id, "again", ADMIN)
    ).rejects.toThrow("Only a failed");
    await expect(
      closeFailedRefund("other", id, "x y z", ADMIN)
    ).rejects.toThrow("not found");
  });

  it("a request never answered is given up after three days", async () => {
    addOrder();
    razorpayFake.listDown = true;
    await cancel();
    db.refunds[0]!.createdAt = new Date(Date.now() - 4 * 24 * 3_600_000);
    await sweepRefunds(later());
    expect(db.refunds[0]!.status).toBe("FAILED");
  });

  it("records a refund reported before the payment was processed", async () => {
    addOrder({ status: "CREATED", razorpayPaymentId: null });
    await handleRefundEvent(
      "refund.processed",
      "e",
      {
        id: "rfnd_early",
        payment_id: "pay_1",
        amount: 99900,
        status: "processed",
      },
      { id: "pay_1", order_id: "order_1", captured: true } as never
    );
    expect(db.refunds).toHaveLength(1);
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
  });
});

describe("a refund made at Razorpay while our request waits", () => {
  const external = (amount: number) => ({
    id: `rfnd_ext_${amount}`,
    payment_id: "pay_1",
    amount,
    status: "processed",
  });
  /** Our request gets no answer, then Razorpay reports a dashboard refund, then the sweep runs. */
  const webhookThenSweep = async (amount: number) => {
    addOrder({ status: "DELIVERED" });
    razorpayFake.next = ["timeout"];
    await refundOrder(
      order().id,
      { amount: "400", alreadyRefunded: "0", reason },
      ADMIN
    );
    razorpayFake.refunds.push(external(amount));
    await handleRefundEvent("refund.created", "e1", external(amount), {
      id: "pay_1",
      captured: true,
    } as never);
    await sweepRefunds(later());
  };
  const own = () => db.refunds.find((r) => r.source === "ADMIN")!;

  it("is not sent again, even though the refund was already recorded", async () => {
    await webhookThenSweep(30000);
    expect(razorpayFake.posts).toHaveLength(1);
    expect(own()).toMatchObject({ status: "FAILED", closedAt: null });
    expect(own().failureReason).toContain("Not sent");
    expect(order().refundedAmount.toFixed(2)).toBe("300.00");
  });

  it("is put away when that refund covers it", async () => {
    await webhookThenSweep(40000);
    expect(razorpayFake.posts).toHaveLength(1);
    expect(own().closedAt).toBeInstanceOf(Date);
  });

  it("is replaced for a cancelled order by one for what is left", async () => {
    addOrder();
    razorpayFake.next = ["timeout"];
    await cancel();
    razorpayFake.refunds.push(external(40000));
    await handleRefundEvent("refund.created", "e1", external(40000), {
      id: "pay_1",
      captured: true,
    } as never);
    await sweepRefunds(later());
    expect(razorpayFake.posts.map((p) => p.body.amount)).toEqual([
      99900, 59900,
    ]);
    expect(order().refundedAmount.toFixed(2)).toBe("999.00");
    expect(db.refunds[0]!.closedAt).toBeInstanceOf(Date);
  });

  it("money arriving after a failure counts as new from then on", () => {
    const move = refundMove(
      { status: "FAILED", razorpayRefundId: null },
      "PROCESSED",
      "r"
    );
    expect(move).toMatchObject({ createdAt: expect.any(Date) });
  });
});

describe("which later refunds settle a failed one", () => {
  const refund = (amount: string, alreadyRefunded: string) =>
    refundOrder(order().id, { amount, alreadyRefunded, reason }, ADMIN);
  const failOne = async (amount: string) => {
    addOrder({ status: "DELIVERED" });
    razorpayFake.next = ["400"];
    await refund(amount, "0");
  };

  it("not a smaller one, but enough of them together", async () => {
    await failOne("200");
    await refund("10", "0");
    expect(db.refunds[0]!.closedAt).toBeNull();
    await refund("190", "10");
    expect(db.refunds[0]!.closedAt).toBeInstanceOf(Date);
  });

  it("each accepted amount covers one failure only", async () => {
    await failOne("200");
    razorpayFake.next = ["400"];
    await refund("200", "0");
    await refund("200", "0");
    expect(db.refunds[0]!.closedAt).toBeInstanceOf(Date);
    expect(db.refunds[1]!.closedAt).toBeNull();
  });

  it("money used for an earlier failure does not count against a later one", async () => {
    await failOne("100");
    await refund("100", "0");
    razorpayFake.next = ["400"];
    await refund("50", "100");
    expect(db.refunds[2]!.closedAt).toBeNull();
    await refund("50", "100");
    expect(db.refunds[0]!.closedAt).toBeInstanceOf(Date);
    expect(db.refunds[2]!.closedAt).toBeInstanceOf(Date);
  });

  it("any, once nothing is left to refund", async () => {
    await failOne("999");
    await refund("500", "0");
    expect(db.refunds[0]!.closedAt).toBeNull();
    await refund("499", "500");
    expect(db.refunds[0]!.closedAt).toBeInstanceOf(Date);
  });
});

describe("a courier booking that could not be taken back", () => {
  it("stops being listed once the admin confirms it is cancelled", async () => {
    addOrder({ status: "CANCELLED", courierCancelFailedAt: new Date() });
    await expect(cancel()).rejects.toThrow("already cancelled");
    await expect(cancel({ courierCancelled: true })).resolves.toMatchObject({
      refund: null,
    });
    expect(order().courierCancelFailedAt).toBeNull();
    await expect(cancel({ courierCancelled: true })).rejects.toThrow(
      "already cancelled"
    );
  });
});

describe("a refund paid outside Razorpay", () => {
  const record = (amount: string, alreadyRefunded = "0") =>
    recordManualRefund(
      order().id,
      { amount, alreadyRefunded, method: "UPI", reference: "U1", reason },
      ADMIN
    );
  const paid = () => addOrder({ status: "SHIPPED" });

  it("counts at once and is never sent to Razorpay", async () => {
    paid();
    const { refund } = await record("100");
    expect(refund).toMatchObject({ source: "MANUAL", status: "PROCESSED" });
    expect(refund.reason).toBe(`UPI, reference U1: ${reason}`);
    expect(order().refundedAmount.toFixed(2)).toBe("100.00");
    await sweepRefunds(later());
    expect(razorpayFake.posts).toHaveLength(0);
  });

  it("is not recorded while the refunds at Razorpay cannot be listed", async () => {
    paid();
    razorpayFake.listDown = true;
    await expect(record("100")).rejects.toThrow("could not be reached");
    expect(db.refunds).toHaveLength(0);
  });

  it("refuses a repeated submit and more than is left", async () => {
    paid();
    await record("100");
    await expect(record("100")).rejects.toThrow("changed");
    await expect(record(order().amount.toFixed(2), "100")).rejects.toThrow("at most");
    expect(db.refunds).toHaveLength(1);
  });

  it("refuses an unpaid order and an open dispute", async () => {
    addOrder({ status: "CREATED" });
    await expect(record("1")).rejects.toThrow("not been paid");
    resetFakes();
    addOrder({ status: "SHIPPED", disputeStatus: "open" });
    await expect(record("1")).rejects.toThrow("disputed");
  });
});

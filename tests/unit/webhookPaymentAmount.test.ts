// The Razorpay and courier webhook handlers with the database and the other services mocked:
// a captured payment that does not match its order is not applied, one that matches is applied
// as before, and the courier token is compared in constant time.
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

const prismaMock = vi.hoisted(() => ({
  paidPreview: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) },
  webhookEvent: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  order: { findUnique: vi.fn() },
  orderSession: { updateMany: vi.fn() },
  $transaction: vi.fn(),
}));
const txMock = vi.hoisted(() => ({
  order: { updateMany: vi.fn(), findUnique: vi.fn() },
  orderSession: { updateMany: vi.fn(), findUnique: vi.fn() },
  $executeRaw: vi.fn(),
}));
const sessionMock = vi.hoisted(() => ({
  enqueuePaidGenerationJobs: vi.fn(),
  maybeMarkPaidReady: vi.fn(),
}));
const socketMock = vi.hoisted(() => ({ emitSessionPaidReady: vi.fn() }));
const notifyMock = vi.hoisted(() => ({
  notifyBookReady: vi.fn(),
  notifyPaidAfterDeletion: vi.fn(),
  notifyPaymentReceived: vi.fn(),
}));
const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
const shiprocketMock = vi.hoisted(() => ({
  processShiprocketStatusUpdate: vi.fn(),
}));
const couponMock = vi.hoisted(() => ({
  switchOffUsedUpCouponOfOrder: vi.fn(),
}));
const couponCheckoutMock = vi.hoisted(() => ({
  findOrderBySupersededRazorpayOrderId: vi.fn(),
  redeemCouponInTx: vi.fn(),
}));

// Redis is not part of this test: the shared throttles answer "unavailable", so the in-memory behaviour applies.
vi.mock("../../src/utils/sharedThrottle.js", () => ({
  claimShared: async () => null,
  countShared: async () => null,
  isHeldShared: async () => null,
  holdShared: () => {},
  releaseShared: () => {},
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({ logger: loggerMock }));
vi.mock("../../src/config/env.js", () => ({
  config: {
    razorpay: {
      razorpayKeyId: "rzp_test_unit_key_id",
      razorpayKeySecret: "unit-key-secret",
      razorpayWebhookSecret: "unit-webhook-secret",
    },
    shiprocket: { webhookToken: "courier-token-unit-test" },
  },
}));
vi.mock("../../src/lib/razorpay.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/razorpay.js")
  >("../../src/lib/razorpay.js");
  return { ...actual, verifyWebhookSignature: () => true };
});
const teamMock = vi.hoisted(() => ({ notifyTeamNewOrder: vi.fn() }));
vi.mock("../../src/services/teamMail.service.js", () => teamMock);
vi.mock("../../src/services/session.service.js", () => sessionMock);
vi.mock("../../src/websocket/event.js", () => socketMock);
vi.mock("../../src/services/notification.service.js", () => notifyMock);
vi.mock("../../src/services/shiprocket.service.js", () => shiprocketMock);
vi.mock("../../src/services/billing/billOfSupplyDocument.service.js", () => ({
  issueBillOfSupplyInTx: vi.fn(async () => null),
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  finishBillingDocument: vi.fn(),
}));
vi.mock("../../src/services/billOfSupply.service.js", () => ({
  assignBillNumber: vi.fn(),
}));
vi.mock("../../src/services/coupon.service.js", () => couponMock);
vi.mock(
  "../../src/services/couponCheckout.service.js",
  () => couponCheckoutMock
);

import { Prisma } from "../../src/generated/prisma/client.js";
import {
  handleRazorpayWebhook,
  handleShiprocketWebhook,
  WebhookVerificationError,
} from "../../src/services/webhook.service.js";

const RZP_ORDER = "order_unit_1";

function makeOrder(over: Record<string, unknown> = {}) {
  return {
    id: "ord-1",
    orderSessionId: "sess-1",
    status: "CREATED",
    amount: new Prisma.Decimal("999.00"),
    currency: "INR",
    razorpayOrderId: RZP_ORDER,
    orderSession: { id: "sess-1", status: "AWAITING_PAYMENT" },
    ...over,
  };
}

function capture(entity: Record<string, unknown>, eventId = "evt-1") {
  const body = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_unit_1",
          order_id: RZP_ORDER,
          status: "captured",
          ...entity,
        },
      },
    },
  });
  return handleRazorpayWebhook(Buffer.from(body), "sig", eventId);
}

beforeEach(() => {
  vi.resetAllMocks();
  prismaMock.webhookEvent.create.mockResolvedValue({});
  prismaMock.webhookEvent.update.mockResolvedValue({});
  prismaMock.webhookEvent.delete.mockResolvedValue({});
  prismaMock.order.findUnique.mockResolvedValue(makeOrder());
  prismaMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.$transaction.mockImplementation(
    async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)
  );
  txMock.order.updateMany.mockResolvedValue({ count: 1 });
  txMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
  txMock.orderSession.findUnique.mockResolvedValue({
    photoDeletedAt: null,
    filesDeletedAt: null,
  });
  teamMock.notifyTeamNewOrder.mockResolvedValue(0);
  sessionMock.enqueuePaidGenerationJobs.mockResolvedValue(3);
  notifyMock.notifyPaymentReceived.mockResolvedValue(undefined);
  notifyMock.notifyBookReady.mockResolvedValue(undefined);
  sessionMock.maybeMarkPaidReady.mockResolvedValue("not-done");
  couponCheckoutMock.findOrderBySupersededRazorpayOrderId.mockResolvedValue(
    null
  );
  couponCheckoutMock.redeemCouponInTx.mockResolvedValue(undefined);
  couponMock.switchOffUsedUpCouponOfOrder.mockResolvedValue(undefined);
});

function wasApplied() {
  return (
    txMock.order.updateMany.mock.calls.length > 0 ||
    sessionMock.enqueuePaidGenerationJobs.mock.calls.length > 0
  );
}

describe("payment.captured amount check", () => {
  it("applies a payment that matches the order, as before", async () => {
    await capture({ amount: 99900, currency: "INR", amount_refunded: 0 });
    expect(txMock.order.updateMany).toHaveBeenCalledTimes(1);
    expect(txMock.order.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "ord-1", status: "CREATED", razorpayOrderId: RZP_ORDER },
      data: { status: "PAID", razorpayPaymentId: "pay_unit_1" },
    });
    expect(sessionMock.enqueuePaidGenerationJobs).toHaveBeenCalledWith(
      "sess-1"
    );
    // The event is linked to the order the usual way and its row is kept.
    expect(prismaMock.webhookEvent.update).toHaveBeenCalledWith({
      where: { eventId: "evt-1" },
      data: { orderId: "ord-1" },
    });
    expect(prismaMock.webhookEvent.delete).not.toHaveBeenCalled();
    expect(loggerMock.error).not.toHaveBeenCalled();
  });

  it("stores the message without the payer's details and still applies the payment", async () => {
    await capture({ amount: 99900, currency: "INR", email: "a@example.com", contact: "+919999999999" });
    const stored = prismaMock.webhookEvent.create.mock.calls[0]?.[0].data.payloadJson;
    expect(stored.payload.payment.entity).toMatchObject({ order_id: RZP_ORDER, amount: 99900 });
    expect(JSON.stringify(stored)).not.toMatch(/email|contact/);
    expect(txMock.order.updateMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["one unit lower", { amount: 99899, currency: "INR" }],
    ["one unit higher", { amount: 99901, currency: "INR" }],
    ["another currency", { amount: 99900, currency: "USD" }],
    ["a missing amount", { currency: "INR" }],
    ["a missing currency", { amount: 99900 }],
    [
      "a refund on the capture",
      { amount: 99900, currency: "INR", amount_refunded: 100 },
    ],
  ])(
    "does not apply a payment with %s, logs it and links the event",
    async (_name, entity) => {
      await capture(entity);
      expect(wasApplied()).toBe(false);
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
      expect(notifyMock.notifyPaymentReceived).not.toHaveBeenCalled();
      expect(loggerMock.error).toHaveBeenCalledTimes(1);
      expect(loggerMock.error.mock.calls[0]?.[0]).toMatchObject({
        orderId: "ord-1",
        razorpayPaymentId: "pay_unit_1",
        expectedCurrency: "INR",
      });
      // Linked to the order so the admin sees it, and the idempotency row is kept.
      expect(prismaMock.webhookEvent.update).toHaveBeenCalledWith({
        where: { eventId: "evt-1" },
        data: { orderId: "ord-1" },
      });
      expect(prismaMock.webhookEvent.delete).not.toHaveBeenCalled();
    }
  );

  it("still answers when linking the mismatched event fails", async () => {
    prismaMock.webhookEvent.update.mockRejectedValue(new Error("db down"));
    await expect(
      capture({ amount: 1, currency: "INR" })
    ).resolves.toBeUndefined();
    expect(wasApplied()).toBe(false);
    expect(loggerMock.error).toHaveBeenCalledTimes(2);
  });

  it("accepts the amount as a string, as long as it is the same amount", async () => {
    await capture({ amount: "99900", currency: "INR" });
    expect(txMock.order.updateMany).toHaveBeenCalledTimes(1);
  });

  it("checks a foreign-currency order in its own currency and unit", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      makeOrder({ amount: new Prisma.Decimal("14.99"), currency: "USD" })
    );
    await capture({ amount: 1499, currency: "USD" });
    expect(txMock.order.updateMany).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    prismaMock.webhookEvent.create.mockResolvedValue({});
    prismaMock.webhookEvent.update.mockResolvedValue({});
    prismaMock.order.findUnique.mockResolvedValue(
      makeOrder({ amount: new Prisma.Decimal("14.99"), currency: "USD" })
    );
    await capture({ amount: 1499, currency: "INR" }, "evt-2");
    expect(wasApplied()).toBe(false);
  });

  it("leaves the unknown-order and superseded branches as they were", async () => {
    prismaMock.order.findUnique.mockResolvedValue(null);
    await capture({ amount: 1, currency: "INR" });
    expect(loggerMock.error.mock.calls[0]?.[1]).toMatch(/no local Order found/);

    vi.clearAllMocks();
    prismaMock.webhookEvent.create.mockResolvedValue({});
    prismaMock.webhookEvent.update.mockResolvedValue({});
    prismaMock.order.findUnique.mockResolvedValue(null);
    couponCheckoutMock.findOrderBySupersededRazorpayOrderId.mockResolvedValue({
      id: "ord-9",
      razorpayOrderId: "order_new",
    });
    await capture({ amount: 1, currency: "INR" }, "evt-3");
    expect(loggerMock.warn.mock.calls[0]?.[1]).toMatch(/SUPERSEDED/);
    expect(prismaMock.webhookEvent.update).toHaveBeenCalledWith({
      where: { eventId: "evt-3" },
      data: { orderId: "ord-9" },
    });
    expect(wasApplied()).toBe(false);
  });

  it("still skips an already processed order before looking at the amount", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      makeOrder({
        status: "PAID",
        orderSession: { id: "sess-1", status: "GENERATING_PAID" },
      })
    );
    await capture({ amount: 5, currency: "INR" });
    expect(
      loggerMock.info.mock.calls.some((c) =>
        /already-processed/.test(String(c[1]))
      )
    ).toBe(true);
    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(wasApplied()).toBe(false);
  });

  it("skips a redelivery of the same event as a duplicate, before any amount check", async () => {
    prismaMock.webhookEvent.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("dup", {
        code: "P2002",
        clientVersion: "test",
      })
    );
    await capture({ amount: 5, currency: "INR" });
    expect(prismaMock.order.findUnique).not.toHaveBeenCalled();
    expect(wasApplied()).toBe(false);
  });
});

describe("payment.captured amount check, more cases", () => {
  it("applies a correct payment under a new event id after a mismatched one", async () => {
    await capture({ amount: 1, currency: "INR" }, "evt-a");
    expect(wasApplied()).toBe(false);
    await capture({ amount: 99900, currency: "INR" }, "evt-b");
    expect(txMock.order.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.webhookEvent.update).toHaveBeenLastCalledWith({
      where: { eventId: "evt-b" },
      data: { orderId: "ord-1" },
    });
  });

  it("skips a paid order with a wrong amount as already processed, without a mismatch log", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      makeOrder({
        status: "PAID",
        orderSession: { id: "sess-1", status: "GENERATING_PAID" },
      })
    );
    await capture({ amount: 1, currency: "EUR" });
    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(wasApplied()).toBe(false);
  });

  it("stops a cancelled order at the status check even when its session still awaits payment", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      makeOrder({ status: "CANCELLED" })
    );
    await capture({ amount: 99900, currency: "INR" });
    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(wasApplied()).toBe(false);
  });

  it("applies nothing when the payload has no payment at all", async () => {
    const body = JSON.stringify({ event: "payment.captured", payload: {} });
    await handleRazorpayWebhook(Buffer.from(body), "sig", "evt-nopay");
    expect(wasApplied()).toBe(false);
    expect(prismaMock.order.findUnique).not.toHaveBeenCalled();
    expect(loggerMock.error.mock.calls[0]?.[1]).toMatch(
      /missing order_id or payment id/
    );
  });

  it("does not match a lower-case stored currency against the upper-case one Razorpay sends", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      makeOrder({ currency: "inr" })
    );
    await capture({ amount: 99900, currency: "INR" });
    expect(wasApplied()).toBe(false);
    expect(loggerMock.error).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["padded", " 99900 "],
    ["in exponent form", "9.99e4"],
  ])(
    "accepts an amount string %s, because it equals the order amount after number conversion",
    async (_name, amount) => {
      await capture({ amount, currency: "INR" });
      expect(txMock.order.updateMany).toHaveBeenCalledTimes(1);
    }
  );
});

describe("courier webhook token", () => {
  const body = Buffer.from(JSON.stringify({}));

  it("rejects a missing token", async () => {
    await expect(handleShiprocketWebhook(body, undefined)).rejects.toThrow(
      "Missing x-api-key header"
    );
    await expect(handleShiprocketWebhook(body, "")).rejects.toThrow(
      "Missing x-api-key header"
    );
  });

  it("rejects a wrong token, a token of another length and a prefix of the right one", async () => {
    for (const wrong of [
      "courier-token-unit-tesX",
      "short",
      "courier-token-unit-test-and-more",
      "courier-token-unit-tes",
    ]) {
      const err = await handleShiprocketWebhook(body, wrong).catch((e) => e);
      expect(err).toBeInstanceOf(WebhookVerificationError);
      expect(err.message).toBe("Invalid webhook token");
    }
  });

  it("rejects every token when no courier token is configured", async () => {
    const mod = await import("../../src/config/env.js");
    const shiprocket = mod.config.shiprocket as { webhookToken: string };
    const original = shiprocket.webhookToken;
    shiprocket.webhookToken = "";
    try {
      for (const token of ["anything", " ", "courier-token-unit-test"]) {
        const err = await handleShiprocketWebhook(body, token).catch((e) => e);
        expect(err).toBeInstanceOf(WebhookVerificationError);
        expect(err.message).toBe("Invalid webhook token");
      }
    } finally {
      shiprocket.webhookToken = original;
    }
  });

  it("accepts the right token and goes on to read the body", async () => {
    // An empty object has no awb, so the handler stops quietly after the token check.
    await expect(
      handleShiprocketWebhook(body, "courier-token-unit-test")
    ).resolves.not.toThrow();
  });
});

describe("a paid book with every page already made", () => {
  const paid = () => capture({ amount: 99900, currency: "INR" });

  it("is marked ready and the customer is told", async () => {
    sessionMock.enqueuePaidGenerationJobs.mockResolvedValue(0);
    sessionMock.maybeMarkPaidReady.mockResolvedValue("ready");
    await paid();
    expect(sessionMock.maybeMarkPaidReady).toHaveBeenCalledWith("sess-1");
    expect(socketMock.emitSessionPaidReady).toHaveBeenCalledWith("sess-1");
    expect(notifyMock.notifyBookReady).toHaveBeenCalledWith("sess-1");
  });

  it("says nothing when the pages were only just queued", async () => {
    await paid();
    expect(socketMock.emitSessionPaidReady).not.toHaveBeenCalled();
    expect(notifyMock.notifyBookReady).not.toHaveBeenCalled();
  });

  it("is not checked by a repeat that did not start the book", async () => {
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
    await paid();
    expect(sessionMock.maybeMarkPaidReady).not.toHaveBeenCalled();
    expect(notifyMock.notifyBookReady).not.toHaveBeenCalled();
  });

  it("never fails the payment when the check fails", async () => {
    sessionMock.maybeMarkPaidReady.mockRejectedValue(new Error("db down"));
    await expect(paid()).resolves.toBeUndefined();
    expect(prismaMock.webhookEvent.delete).not.toHaveBeenCalled();
    expect(couponMock.switchOffUsedUpCouponOfOrder).toHaveBeenCalledWith(
      "ord-1"
    );
    expect(notifyMock.notifyBookReady).not.toHaveBeenCalled();
    expect(loggerMock.error).toHaveBeenCalled();
  });
});

describe("the team's new order mail", () => {
  const paid = { amount: 99900, currency: "INR", amount_refunded: 0 };

  it("goes after the customer's payment mail, without holding up the webhook", async () => {
    let customerMailDone: () => void = () => {};
    notifyMock.notifyPaymentReceived.mockReturnValue(
      new Promise<void>((resolve) => (customerMailDone = resolve))
    );
    await capture(paid);
    expect(teamMock.notifyTeamNewOrder).not.toHaveBeenCalled();
    customerMailDone();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(teamMock.notifyTeamNewOrder).toHaveBeenCalledWith("ord-1");
  });

  it("still goes when queueing the pages fails", async () => {
    sessionMock.enqueuePaidGenerationJobs.mockRejectedValue(new Error("redis"));
    await expect(capture(paid)).rejects.toThrow("redis");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(teamMock.notifyTeamNewOrder).toHaveBeenCalledTimes(1);
  });
});

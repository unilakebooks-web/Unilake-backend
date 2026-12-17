// The Razorpay and courier webhook handlers with the database and the other services mocked:
// a captured payment that does not match its order is not applied, one that matches is applied
// as before, and the courier token is compared in constant time.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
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
const sessionMock = vi.hoisted(() => ({ enqueuePaidGenerationJobs: vi.fn() }));
const notifyMock = vi.hoisted(() => ({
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
vi.mock("../../src/services/session.service.js", () => sessionMock);
vi.mock("../../src/services/notification.service.js", () => notifyMock);
vi.mock("../../src/services/shiprocket.service.js", () => shiprocketMock);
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
  sessionMock.enqueuePaidGenerationJobs.mockResolvedValue(3);
  notifyMock.notifyPaymentReceived.mockResolvedValue(undefined);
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
    expect(loggerMock.error.mock.calls[0]?.[1]).toMatch(/SUPERSEDED/);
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

  it("accepts the right token and goes on to read the body", async () => {
    // An empty object has no awb, so the handler stops quietly after the token check.
    await expect(
      handleShiprocketWebhook(body, "courier-token-unit-test")
    ).resolves.not.toThrow();
  });
});

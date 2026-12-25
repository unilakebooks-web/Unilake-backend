import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const prismaMock = vi.hoisted(() => ({
  // No preview purchase: the credit lookups find nothing.
  paidPreview: { findMany: vi.fn().mockResolvedValue([]) },
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  order: { create: vi.fn() },
  siteSetting: { findUnique: vi.fn() },
  country: { findUnique: vi.fn() },
  pricingRule: { findUnique: vi.fn() },
  $transaction: vi.fn(),
}));
const razorpayMock = vi.hoisted(() => ({ orders: { create: vi.fn() } }));
const repriceMock = vi.hoisted(() => ({
  repriceUnpaidOrder: vi.fn(),
  couponResponseFields: () => ({}),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { razorpay: { razorpayKeyId: "key" } },
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/utils/attemptLimiter.js", () => ({}));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: razorpayMock,
  toSmallestUnit: (n: number) => Math.round(n * 100),
  currencyExponent: () => 2,
}));
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/services/session.service.js", () => ({
  assertNotExpired: vi.fn(),
  assertFilesNotDeleted: vi.fn(),
}));
vi.mock("../../src/jobs/queues.js", () => ({}));
vi.mock("../../src/services/couponCheckout.service.js", () => repriceMock);

import { initiateCheckout } from "../../src/services/checkout.service.js";
import { logger } from "../../src/lib/logger.js";
import { ConflictError } from "../../src/utils/errors.js";

const readAt = new Date("2026-12-17T10:00:00.000Z");

function session(over: Record<string, unknown> = {}) {
  return {
    id: "s1",
    comicId: "c1",
    status: "PREVIEW_READY",
    userId: "u1",
    coverType: "HARDCOVER",
    notificationEmail: "a@example.com",
    shippingName: "A",
    shippingLine1: "1 Road",
    shippingLine2: null,
    shippingCity: "Pune",
    shippingState: "MH",
    shippingZip: "411001",
    shippingCountry: "IN",
    shippingPhone: "9999999999",
    isSample: false,
    updatedAt: readAt,
    order: null,
    comic: { id: "c1", title: "T" },
    ...over,
  };
}

function arrangeFresh() {
  prismaMock.orderSession.findUnique.mockResolvedValue(session());
  prismaMock.siteSetting.findUnique.mockResolvedValue(null);
  prismaMock.country.findUnique.mockResolvedValue({
    id: "k1",
    code: "IN",
    name: "India",
    isActive: true,
    currencyCode: "INR",
  });
  prismaMock.pricingRule.findUnique.mockResolvedValue({
    price: new Prisma.Decimal("999"),
  });
  razorpayMock.orders.create.mockResolvedValue({ id: "rzp_1" });
  prismaMock.order.create.mockResolvedValue({
    id: "o1",
    notificationEmail: "a@example.com",
    couponCode: null,
    listAmount: null,
    discountAmount: new Prisma.Decimal("0"),
  });
  prismaMock.$transaction.mockImplementation(
    async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock)
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("checkout while the session is edited", () => {
  it("proceeds as before when the session is unchanged", async () => {
    arrangeFresh();
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
    // the deletion marker re-read inside the transaction
    prismaMock.orderSession.findUnique
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce({ filesDeletedAt: null, photoDeletedAt: null });

    const out = await initiateCheckout("s1");

    expect(out.orderId).toBe("o1");
    expect(out.razorpayOrderId).toBe("rzp_1");
    expect(prismaMock.orderSession.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", status: "PREVIEW_READY", updatedAt: readAt },
      data: { status: "AWAITING_PAYMENT" },
    });
  });

  it("saves state 26 on the order in the short spelling the courier accepts", async () => {
    arrangeFresh();
    prismaMock.orderSession.findUnique.mockResolvedValue(
      session({ shippingState: "Dadra and Nagar Haveli and Daman and Diu" })
    );
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orderSession.findUnique
      .mockResolvedValueOnce(
        session({ shippingState: "Dadra and Nagar Haveli and Daman and Diu" })
      )
      .mockResolvedValueOnce({ filesDeletedAt: null, photoDeletedAt: null });

    await initiateCheckout("s1");

    expect(prismaMock.order.create.mock.calls[0]![0].data.shippingState).toBe(
      "Dadra and Nagar Haveli"
    );
  });

  it("refuses with a conflict when the session changed after it was read", async () => {
    arrangeFresh();
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });

    await expect(initiateCheckout("s1")).rejects.toBeInstanceOf(ConflictError);
    // the order insert sits in the transaction that threw, so it rolls back with it
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.orderSession.findUnique).toHaveBeenCalledTimes(1);
  });

  it("resumes an existing unpaid order without the guard", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      session({
        status: "AWAITING_PAYMENT",
        order: {
          id: "o1",
          status: "CREATED",
          razorpayOrderId: "rzp_1",
          amount: new Prisma.Decimal("999"),
          currency: "INR",
          notificationEmail: "a@example.com",
          couponCode: null,
          listAmount: null,
          discountAmount: new Prisma.Decimal("0"),
        },
      })
    );
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });

    const out = await initiateCheckout("s1");

    expect(out.razorpayOrderId).toBe("rzp_1");
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(razorpayMock.orders.create).not.toHaveBeenCalled();
  });

  describe("an existing unpaid order that drifted back to PREVIEW_READY", () => {
    const orderRow = {
      id: "o1",
      status: "CREATED",
      razorpayOrderId: "rzp_1",
      amount: new Prisma.Decimal("999"),
      currency: "INR",
      notificationEmail: "a@example.com",
      couponCode: null,
      listAmount: null,
      discountAmount: new Prisma.Decimal("0"),
    };
    function arrangeDrifted() {
      prismaMock.orderSession.findUnique.mockResolvedValue(
        session({ order: orderRow })
      );
    }

    it("hands the repricing the stamped updatedAt when a coupon code is passed", async () => {
      arrangeDrifted();
      prismaMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
      repriceMock.repriceUnpaidOrder.mockResolvedValue({ orderId: "o1" });

      await initiateCheckout("s1", { couponCode: "SAVE" });

      const write = prismaMock.orderSession.updateMany.mock.calls[0]![0];
      expect(write.where).toEqual({
        id: "s1",
        status: "PREVIEW_READY",
        updatedAt: readAt,
      });
      const stamped = write.data.updatedAt as Date;
      expect(stamped).toBeInstanceOf(Date);
      const args = repriceMock.repriceUnpaidOrder.mock.calls[0]![0];
      expect(args.session.updatedAt).toBe(stamped);
    });

    it("refuses with a conflict when the session changed since it was read", async () => {
      arrangeDrifted();
      prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        initiateCheckout("s1", { couponCode: "SAVE" })
      ).rejects.toBeInstanceOf(ConflictError);
      expect(repriceMock.repriceUnpaidOrder).not.toHaveBeenCalled();
    });

    it("carries on with the fresh row when a second resume finds it already converged", async () => {
      arrangeDrifted();
      const convergedAt = new Date("2026-12-17T10:00:01.000Z");
      prismaMock.orderSession.findUnique
        .mockResolvedValueOnce(session({ order: orderRow }))
        .mockResolvedValueOnce(
          session({
            status: "AWAITING_PAYMENT",
            updatedAt: convergedAt,
            order: orderRow,
          })
        );
      prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
      repriceMock.repriceUnpaidOrder.mockResolvedValue(null);

      const out = await initiateCheckout("s1", { couponCode: "SAVE" });

      expect(out.orderId).toBe("o1");
      expect(out.razorpayOrderId).toBe("rzp_1");
      expect(out.amount).toBe(99900);
      expect(prismaMock.orderSession.findUnique).toHaveBeenCalledTimes(2);
      expect(
        repriceMock.repriceUnpaidOrder.mock.calls[0]![0].session.updatedAt
      ).toBe(convergedAt);
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it("still refuses when the re-read shows the session is still PREVIEW_READY", async () => {
      arrangeDrifted();
      prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });

      await expect(initiateCheckout("s1")).rejects.toBeInstanceOf(
        ConflictError
      );
      expect(prismaMock.orderSession.findUnique).toHaveBeenCalledTimes(2);
    });

    it("refuses when the re-read shows a different state or order", async () => {
      arrangeDrifted();
      prismaMock.orderSession.findUnique
        .mockResolvedValueOnce(session({ order: orderRow }))
        .mockResolvedValueOnce(
          session({
            status: "AWAITING_PAYMENT",
            order: { ...orderRow, id: "o2" },
          })
        );
      prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });

      await expect(initiateCheckout("s1")).rejects.toBeInstanceOf(
        ConflictError
      );
    });
  });
});

describe("a conflict after the payment order was created", () => {
  it("is logged as a warning, not an error", async () => {
    arrangeFresh();
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });

    await expect(initiateCheckout("s1")).rejects.toBeInstanceOf(ConflictError);
    expect(logger.warn).toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const prismaMock = vi.hoisted(() => ({
  // No preview purchase: the credit lookups find nothing.
  paidPreview: { findMany: vi.fn().mockResolvedValue([]) },
  order: { findUnique: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() },
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  country: { findUnique: vi.fn() },
  pricingRule: { findUnique: vi.fn() },
  coupon: { findUnique: vi.fn() },
  couponRedemption: { count: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
}));
const razorpayMock = vi.hoisted(() => ({
  orders: { create: vi.fn(), fetchPayments: vi.fn() },
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
// The new billing is off in these tests: the credit lookups do not look at its switch.
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: async () => false,
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { razorpay: { razorpayKeyId: "key" } },
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/utils/attemptLimiter.js", () => ({
  isCouponAttemptLimited: vi.fn(),
  recordFailedCouponAttempt: vi.fn(),
}));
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

import { changeCoverOfUnpaidOrder } from "../../src/services/couponCheckout.service.js";

const readAt = new Date("2026-12-20T10:00:00.000Z");
const session = {
  id: "s1",
  comicId: "c1",
  userId: "u1",
  status: "AWAITING_PAYMENT",
  coverType: "SOFTCOVER",
  updatedAt: readAt,
};
const order = {
  id: "o1",
  status: "CREATED",
  razorpayOrderId: "rzp_old",
  supersededRazorpayOrderIds: [] as string[],
  coverType: "SOFTCOVER",
  countryCode: "IN",
  couponCode: null as string | null,
  shippingPhone: null,
};

function arrange(orderChanges: Partial<typeof order> = {}) {
  prismaMock.orderSession.findUnique.mockResolvedValue(session);
  prismaMock.order.findUnique.mockResolvedValue({ ...order, ...orderChanges });
  prismaMock.country.findUnique.mockResolvedValue({
    id: "k1",
    code: "IN",
    name: "India",
    isActive: true,
    currencyCode: "INR",
  });
  prismaMock.pricingRule.findUnique.mockResolvedValue({
    price: new Prisma.Decimal("999.50"),
  });
  razorpayMock.orders.fetchPayments.mockResolvedValue({ items: [] });
  razorpayMock.orders.create.mockResolvedValue({ id: "rzp_new" });
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.orderSession.findUniqueOrThrow.mockResolvedValue({
    ...session,
    coverType: "HARDCOVER",
  });
  prismaMock.$transaction.mockImplementation((work) => work(prismaMock));
}

const nothingWritten = () => {
  expect(prismaMock.order.updateMany).not.toHaveBeenCalled();
  expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
};

describe("changeCoverOfUnpaidOrder", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prismaMock.paidPreview.findMany.mockResolvedValue([]);
  });

  it("swaps to a new payment order at the new price and keeps the old id", async () => {
    arrange();
    const result = await changeCoverOfUnpaidOrder("s1", "HARDCOVER");

    expect(razorpayMock.orders.create.mock.calls[0]?.[0]).toMatchObject({
      amount: 99950,
      currency: "INR",
    });
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
      where: { id: "o1", status: "CREATED", razorpayOrderId: "rzp_old" },
      data: {
        razorpayOrderId: "rzp_new",
        supersededRazorpayOrderIds: { push: "rzp_old" },
        coverType: "HARDCOVER",
        currency: "INR",
        amount: new Prisma.Decimal("999.50"),
        listAmount: null,
        discountAmount: 0,
        couponCode: null,
      },
    });
    expect(prismaMock.orderSession.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", status: "AWAITING_PAYMENT", updatedAt: readAt },
      data: { coverType: "HARDCOVER" },
    });
    expect(result).toMatchObject({ coverType: "HARDCOVER", couponRemoved: null });
  });

  it("does nothing for the cover the order already has", async () => {
    arrange();
    await changeCoverOfUnpaidOrder("s1", "SOFTCOVER");
    expect(razorpayMock.orders.create).not.toHaveBeenCalled();
    nothingWritten();
  });

  it("removes a coupon that no longer applies and says which", async () => {
    arrange({ couponCode: "SAVE10" });
    prismaMock.coupon.findUnique.mockResolvedValue(null);
    prismaMock.couponRedemption.updateMany.mockResolvedValue({ count: 1 });

    const result = await changeCoverOfUnpaidOrder("s1", "HARDCOVER");

    expect(result.couponRemoved).toBe("SAVE10");
    expect(prismaMock.order.updateMany.mock.calls[0]?.[0].data).toMatchObject({
      couponCode: null,
      discountAmount: 0,
    });
    expect(prismaMock.couponRedemption.updateMany).toHaveBeenCalled();
  });

  it.each(["PAID", "CANCELLED", "CONFIRMED"])("refuses a %s order", async (status) => {
    arrange({ status });
    await expect(changeCoverOfUnpaidOrder("s1", "HARDCOVER")).rejects.toThrow(/cover/);
    expect(razorpayMock.orders.create).not.toHaveBeenCalled();
    nothingWritten();
  });

  it.each(["captured", "authorized"])(
    "refuses while a %s payment sits on the current payment order",
    async (status) => {
      arrange();
      razorpayMock.orders.fetchPayments.mockResolvedValue({ items: [{ status }] });
      await expect(changeCoverOfUnpaidOrder("s1", "HARDCOVER")).rejects.toThrow(
        /being processed/
      );
      expect(razorpayMock.orders.create).not.toHaveBeenCalled();
      nothingWritten();
    }
  );

  it("changes nothing when the payment provider fails", async () => {
    arrange();
    razorpayMock.orders.create.mockRejectedValue(new Error("down"));
    await expect(changeCoverOfUnpaidOrder("s1", "HARDCOVER")).rejects.toThrow(
      /temporarily unavailable/
    );
    nothingWritten();
  });

  it("leaves the session alone when a payment landed during the swap", async () => {
    arrange();
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 });
    await expect(changeCoverOfUnpaidOrder("s1", "HARDCOVER")).rejects.toThrow(
      /changed while the cover/
    );
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("makes one payment order for a double click", async () => {
    arrange();
    let saved = false;
    prismaMock.order.findUnique.mockImplementation(async () =>
      saved ? { ...order, coverType: "HARDCOVER" } : order
    );
    prismaMock.orderSession.findUnique.mockImplementation(async () =>
      saved ? { ...session, coverType: "HARDCOVER" } : session
    );
    prismaMock.order.updateMany.mockImplementation(async () => {
      saved = true;
      return { count: 1 };
    });

    await Promise.all([
      changeCoverOfUnpaidOrder("s1", "HARDCOVER"),
      changeCoverOfUnpaidOrder("s1", "HARDCOVER"),
    ]);
    expect(razorpayMock.orders.create).toHaveBeenCalledTimes(1);
  });
});

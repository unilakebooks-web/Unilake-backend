import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const prismaMock = vi.hoisted(() => ({
  // No preview purchase: the credit lookups find nothing.
  paidPreview: { findMany: vi.fn().mockResolvedValue([]) },
  order: { updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  orderSession: { findUnique: vi.fn() },
  country: { findUnique: vi.fn() },
  pricingRule: { findUnique: vi.fn() },
  $transaction: vi.fn(),
  couponRedemption: { updateMany: vi.fn() },
  $queryRaw: vi.fn(),
}));
const razorpayMock = vi.hoisted(() => ({ orders: { create: vi.fn() } }));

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

import { repriceUnpaidOrder } from "../../src/services/couponCheckout.service.js";
import { ConflictError } from "../../src/utils/errors.js";

const readAt = new Date("2026-12-17T10:00:00.000Z");

const order = {
  id: "o1",
  status: "CREATED",
  razorpayOrderId: "rzp_old",
  amount: new Prisma.Decimal("500"),
  currency: "INR",
  couponCode: "SAVE10",
  notificationEmail: "a@example.com",
} as never;

const session = {
  id: "s1",
  comicId: "c1",
  userId: "u1",
  coverType: "HARDCOVER",
  shippingCountry: "IN",
  updatedAt: readAt,
} as never;

function arrange(lockedUpdatedAt: Date) {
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
  razorpayMock.orders.create.mockResolvedValue({ id: "rzp_new" });
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.orderSession.findUnique.mockResolvedValue({
    filesDeletedAt: null,
    photoDeletedAt: null,
  });
  prismaMock.$queryRaw.mockResolvedValue([{ updatedAt: lockedUpdatedAt }]);
  prismaMock.order.findUniqueOrThrow.mockResolvedValue({
    id: "o1",
    currency: "INR",
    couponCode: null,
    notificationEmail: "a@example.com",
    amount: new Prisma.Decimal("999"),
    listAmount: null,
    discountAmount: new Prisma.Decimal("0"),
  });
  prismaMock.couponRedemption.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.$transaction.mockImplementation(
    async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock)
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("coupon removal while the session is edited", () => {
  it("re-prices when the session is unchanged", async () => {
    arrange(new Date(readAt.getTime()));

    const out = await repriceUnpaidOrder({
      order,
      session,
      couponCode: null,
      callerUserId: "u1",
    });

    expect(out?.razorpayOrderId).toBe("rzp_new");
  });

  it("refuses with a conflict when the session changed after it was read", async () => {
    arrange(new Date(readAt.getTime() + 5));

    await expect(
      repriceUnpaidOrder({
        order,
        session,
        couponCode: null,
        callerUserId: "u1",
      })
    ).rejects.toBeInstanceOf(ConflictError);
    // the order swap ran inside the transaction that threw, so it rolls back
    expect(prismaMock.order.findUniqueOrThrow).not.toHaveBeenCalled();
  });
});

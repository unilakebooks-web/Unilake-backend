// The admin's order page gets the refunds of payments made in replaced payment windows.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const db = vi.hoisted(() => ({
  order: { findUnique: vi.fn() },
  extraPaymentRefund: { findMany: vi.fn() },
  paidPreview: { findUnique: vi.fn() },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/lib/email.js", () => ({}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/jobs/queues.js", () => ({}));
vi.mock("../../src/config/env.js", () => ({
  config: {
    frontendUrl: "http://localhost:3000",
    razorpay: {},
    r2: {},
    shiprocket: {},
  },
}));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: {},
  currencyExponent: () => 2,
  toSmallestUnit: (n: number) => Math.round(n * 100),
}));

import { getAdminOrderDetail } from "../../src/services/order.service.js";

const order = (superseded: string[]) => ({
  id: "o1",
  status: "CREATED",
  amount: new Prisma.Decimal("999"),
  refundedAmount: new Prisma.Decimal("0"),
  discountAmount: new Prisma.Decimal("0"),
  currency: "INR",
  supersededRazorpayOrderIds: superseded,
  webhookEvents: [],
  refunds: [],
  addressChanges: [],
  orderSession: {
    id: "s1",
    status: "AWAITING_PAYMENT",
    user: null,
    comic: { id: "c1", title: "T", coverThumbnailUrls: [] },
    pageVersions: [],
  },
});

beforeEach(() => vi.clearAllMocks());

describe("the admin order detail", () => {
  it("lists each replaced payment's refund with its amount and state", async () => {
    db.order.findUnique.mockResolvedValue(order(["order_old"]));
    db.extraPaymentRefund.findMany.mockResolvedValue([
      {
        id: "x1",
        razorpayPaymentId: "pay_old",
        amount: 79900,
        currency: "INR",
        status: "FAILED",
      },
    ]);
    const out = await getAdminOrderDetail("o1");
    expect(out.replacedPaymentRefunds).toEqual([
      {
        id: "x1",
        closedAt: null,
        razorpayPaymentId: "pay_old",
        amount: "799.00",
        currency: "INR",
        status: "FAILED",
      },
    ]);
  });

  it("does not look for any on an order whose payment window never changed", async () => {
    db.order.findUnique.mockResolvedValue(order([]));
    const out = await getAdminOrderDetail("o1");
    expect(out.replacedPaymentRefunds).toEqual([]);
    expect(db.extraPaymentRefund.findMany).not.toHaveBeenCalled();
  });
});

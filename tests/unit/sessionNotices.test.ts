// What the session tells the customer's screen about a cancelled order or a refunded extra payment.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const db = vi.hoisted(() => ({
  orderSession: { findUnique: vi.fn() },
  sessionPage: { findMany: vi.fn(async () => []) },
  pageVersion: { findMany: vi.fn(async () => []) },
  extraPaymentRefund: { findMany: vi.fn() },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/lib/email.js", () => ({}));
vi.mock("../../src/jobs/queues.js", () => ({}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/lib/systemConfig.js", () => ({}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "http://localhost:3000", razorpay: {}, r2: {} },
}));

import { getOrderSessionId } from "../../src/services/session.service.js";

const order = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  status: "PAID",
  couponCode: null,
  amount: new Prisma.Decimal("999"),
  refundedAmount: new Prisma.Decimal("0"),
  discountAmount: new Prisma.Decimal("0"),
  listAmount: null,
  currency: "INR",
  supersededRazorpayOrderIds: [],
  ...over,
});

const read = async (row: unknown) => {
  db.orderSession.findUnique.mockResolvedValue({
    id: "s1",
    status: "PAID",
    expiresAt: new Date(Date.now() + 1000),
    order: row,
  });
  return getOrderSessionId("s1");
};

beforeEach(() => {
  vi.clearAllMocks();
  db.extraPaymentRefund.findMany.mockResolvedValue([]);
});

describe("the session's cancellation and refund notices", () => {
  it("says nothing for an order that was not cancelled, without reading refunds", async () => {
    expect(await read(order())).toMatchObject({
      cancellation: null,
      refundedPaymentIds: [],
    });
    expect(await read(null)).toMatchObject({ cancellation: null });
    expect(db.extraPaymentRefund.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["999", true],
    ["0", false],
    ["500", false],
  ])(
    "says whether a cancelled order's money is all on its way (%s refunded)",
    async (refunded, expected) => {
      const out = await read(
        order({
          status: "CANCELLED",
          refundedAmount: new Prisma.Decimal(refunded),
        })
      );
      expect(out.cancellation).toEqual({ refunded: expected });
    }
  );

  it("lists the payments of replaced windows that are being sent back", async () => {
    db.extraPaymentRefund.findMany.mockResolvedValue([
      { razorpayPaymentId: "pay_old" },
    ]);
    const out = await read(
      order({ status: "CREATED", supersededRazorpayOrderIds: ["order_old"] })
    );
    expect(out.refundedPaymentIds).toEqual(["pay_old"]);
  });
});

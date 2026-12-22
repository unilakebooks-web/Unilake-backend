// What the session tells the customer's screen about a cancelled order or a refunded extra payment.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const db = vi.hoisted(() => ({
  orderSession: { findUnique: vi.fn() },
  sessionPage: { findMany: vi.fn(async () => []) },
  pageVersion: { findMany: vi.fn(async () => []) },
  extraPaymentRefund: { findMany: vi.fn() },
  paidPreview: { findMany: vi.fn(async () => []) },
}));
vi.mock("../../src/services/couponCheckout.service.js", () => ({}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/lib/email.js", () => ({}));
vi.mock("../../src/lib/auth.js", () => ({}));
vi.mock("../../src/jobs/queues.js", () => ({}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/lib/systemConfig.js", () => ({}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "http://localhost:3000", razorpay: {}, r2: {} },
}));

import { getOrderSessionId } from "../../src/services/session.service.js";
import { redactSessionDetails } from "../../src/utils/sessionViewer.js";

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
    sessionPages: [],
    pageVersions: [],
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

  const row = (over: Record<string, unknown>) => ({
    status: "REQUESTED",
    failureReason: null,
    closedAt: null,
    closedById: null,
    ...over,
  });

  it.each([
    ["all of it accepted", "999", [row({ status: "PROCESSED" })], "sent"],
    ["a refund recorded and not yet answered", "0", [row({})], "sending"],
    ["no clear answer", "0", [row({ failureReason: "timeout" })], "delayed"],
    ["a refused refund", "0", [row({ status: "FAILED" })], "delayed"],
    ["no refund row for money owed", "0", [], "delayed"],
    [
      "a failed refund the team closed",
      "0",
      [row({ status: "FAILED", closedAt: new Date(), closedById: "a1" })],
      "settled",
    ],
    [
      "less than a rupee left",
      "998.50",
      [row({ status: "PROCESSED" })],
      "sent",
    ],
  ])("cancelled with %s", async (_name, refunded, refunds, expected) => {
    const out = await read(
      order({
        status: "CANCELLED",
        refundedAmount: new Prisma.Decimal(refunded),
        refunds,
      })
    );
    expect(out.cancellation).toEqual({ refund: expected });
  });

  it("tells someone else only that it was cancelled, and nothing about payments", () => {
    const session = {
      userId: "u1",
      cancellation: { refund: "sent" },
      refundedPaymentIds: ["pay_old"],
    };
    const owner = { userId: "u1", isStaff: false };
    expect(redactSessionDetails(session, owner)).toBe(session);
    for (const viewer of [
      { userId: "u2", isStaff: false },
      { userId: null, isStaff: false },
    ]) {
      expect(redactSessionDetails(session, viewer)).toMatchObject({
        cancellation: {},
        refundedPaymentIds: [],
      });
    }
  });

  it("adds no cancellation for someone else when there is none", () => {
    const out = redactSessionDetails(
      { userId: "u1", cancellation: null },
      { userId: null, isStaff: false }
    );
    expect(out.cancellation).toBeNull();
  });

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

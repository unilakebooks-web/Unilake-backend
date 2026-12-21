// What the rest of the system shows and does around cancellations and refunds: the coupon
// release, a courier booking taken back late, the attention list, revenue and customer totals,
// the cancellation mail and the request bodies. Database, courier and mail are all pretend.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  paidPreview: {
    findUnique: vi.fn(async () => null),
    groupBy: vi.fn(async () => []),
    aggregate: vi.fn(async () => ({ _sum: { fee: null } })),
  },
  order: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    fields: { amount: "amount-column" },
  },
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  orderRefund: { groupBy: vi.fn() },
  feedback: { count: vi.fn() },
  contactEnquiry: { count: vi.fn() },
  couponRedemption: { updateMany: vi.fn() },
  extraPaymentRefund: { findMany: vi.fn(async (): Promise<{ orderId: string }[]> => []) },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
}));
const courierMock = vi.hoisted(() => ({
  createOrder: vi.fn(),
  cancelOrder: vi.fn(),
}));
const mailMock = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ messageId: "m1" })),
  emailDomain: () => "example.test",
}));

vi.mock("../../src/config/env.js", () => ({
  config: {
    frontendUrl: "https://shop.example.test",
    razorpay: {
      razorpayKeyId: "rzp_test_x",
      razorpayKeySecret: "s",
      razorpayWebhookSecret: "w",
    },
    r2: { publicUrlBase: "https://media.example.test" },
  },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/shiprocket.js", () => courierMock);
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/lib/email.js", () => mailMock);
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: {},
  pdfCompilationQueue: {},
  shiprocketQueue: {},
}));

import { Prisma } from "../../src/generated/prisma/client.js";
import { releasePaidCouponInTx } from "../../src/services/couponCheckout.service.js";
import { createShipmentForSession } from "../../src/services/shiprocket.service.js";
import {
  countRefundAttention,
  listRefundAttention,
  refundAttentionWhere } from "../../src/services/refundAttention.service.js";
import { getStatsSummary, getStatsTimeseries } from "../../src/services/stats.service.js";
import { buildCustomerList } from "../../src/services/customer.service.js";
import { notifyOrderCancelled } from "../../src/services/notification.service.js";
import {
  courierOutcomeForAdmin,
  keepsStoredOutcome,
} from "../../src/utils/courierOutcome.js";
import {
  cancelOrderBodySchema,
  closeRefundBodySchema,
  refundOrderBodySchema,
} from "../../src/validators/order.schema.js";

const D = (n: number) => new Prisma.Decimal(n);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("giving back the coupon of a cancelled order", () => {
  it("releases a redeemed or reserved use only", async () => {
    prismaMock.couponRedemption.updateMany.mockResolvedValue({ count: 1 });
    await releasePaidCouponInTx(prismaMock as never, "o1");
    expect(prismaMock.couponRedemption.updateMany).toHaveBeenCalledWith({
      where: { orderId: "o1", status: { in: ["REDEEMED", "RESERVED"] } },
      data: {
        status: "RELEASED",
        releasedAt: expect.any(Date),
        releaseReason: "order_cancelled",
      },
    });
  });
});

describe("an order cancelled while the courier was booking it", () => {
  const session = {
    id: "s1",
    notificationEmail: null,
    childName: "A",
    comic: { id: "c1", title: "T" },
    order: {
      id: "o1",
      status: "CONFIRMED",
      amount: D(10),
      coverType: "HARDCOVER",
      shippingName: "N K",
      shippingLine1: "1",
      shippingCity: "C",
      shippingState: "S",
      shippingZip: "1",
      shippingCountry: "IN",
      shippingPhone: "9",
    },
  };
  beforeEach(() => {
    prismaMock.orderSession.findUnique.mockResolvedValue(session);
    prismaMock.$transaction.mockImplementation(
      async (work: (t: unknown) => unknown) => work(prismaMock)
    );
    prismaMock.order.findUnique.mockResolvedValue({ status: "CANCELLED" });
    courierMock.createOrder.mockResolvedValue({
      shiprocketOrderId: "77",
      shipmentId: "88",
    });
  });

  it("takes the booking back", async () => {
    courierMock.cancelOrder.mockResolvedValue({});
    await createShipmentForSession("s1");
    expect(courierMock.cancelOrder).toHaveBeenCalledWith({
      shiprocketOrderIds: ["77"],
    });
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
  });

  it("a booking the courier says is already cancelled needs nothing", async () => {
    courierMock.cancelOrder.mockRejectedValue(
      new Error("HTTP 400: Order already cancelled")
    );
    await createShipmentForSession("s1");
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
  });

  it("marks the order for the attention list when that fails, without failing the job", async () => {
    courierMock.cancelOrder.mockRejectedValue(new Error("down"));
    await expect(createShipmentForSession("s1")).resolves.toMatchObject({
      shipmentId: "88",
    });
    expect(prismaMock.$executeRaw.mock.calls[0]![0].join("")).toContain(
      "courierCancelFailedAt"
    );
  });
});

describe("the refund attention list", () => {
  const now = new Date("2027-01-10T10:00:00Z");

  it("lists failed refunds until they are settled or closed", () => {
    expect(refundAttentionWhere("refundMissing", now)).toMatchObject({
      refundedAmount: { lt: "amount-column" },
      refunds: { none: { status: { in: ["REQUESTED", "PENDING"] } } },
      OR: [
        {
          status: "CANCELLED",
          NOT: { refunds: { some: { closedById: { not: null } } } },
        },
        { refunds: { some: { status: "FAILED", closedAt: null } } },
      ],
    });
    expect(refundAttentionWhere("courierBookingLive", now)).toEqual({
      status: "CANCELLED",
      courierCancelFailedAt: { gt: new Date("2026-12-11T10:00:00Z") },
    });
  });

  it("leaves out a cancelled order whose rest is too small to refund", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: "small" }]);
    prismaMock.order.count.mockResolvedValue(0);
    await countRefundAttention(now);
    expect(prismaMock.order.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: { notIn: ["small"] } }),
    });
  });

  it("counts and lists every category with money as text", async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.order.count.mockResolvedValue(1);
    prismaMock.order.findMany.mockResolvedValue([
      {
        id: "o1",
        status: "CANCELLED",
        amount: D(10),
        refundedAmount: D(4),
        currency: "INR",
        createdAt: now,
        orderSession: { comic: { title: "T" } },
      },
    ]);
    expect(Object.keys(await countRefundAttention(now))).toHaveLength(6);
    const list = await listRefundAttention(now);
    expect(list[0]!.orders[0]).toMatchObject({
      amount: "10",
      refundedAmount: "4",
      comicTitle: "T",
    });
  });
});

describe("refunds of replaced payments on the attention list", () => {
  const now = new Date("2027-01-10T10:00:00Z");
  const wheres = async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.order.count.mockResolvedValue(0);
    await countRefundAttention(now);
    return prismaMock.order.count.mock.calls.map((c) => c[0].where);
  };
  const holding = (status: string, orderId: string) =>
    prismaMock.extraPaymentRefund.findMany.mockImplementation((async ({ where }: any) =>
      where.status === status ? [{ orderId }] : []) as never);

  it.each([
    ["FAILED", "refundMissing"],
    ["REQUESTED", "refundWaiting"],
  ])("lists the order of a %s one under %s", async (status, key) => {
    holding(status, "o-extra");
    const all = await wheres();
    const listed = all.filter((w) => JSON.stringify(w).includes("o-extra"));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ OR: [expect.anything(), { id: { in: ["o-extra"] } }] });
    // Under the right heading: the other half of the filter is that list's own.
    const own = JSON.stringify(listed[0]);
    expect(own).toContain(key === "refundMissing" ? "refundedAmount" : "REQUESTED");
  });

  it("leaves out a failed one an admin closed", async () => {
    await wheres();
    expect(prismaMock.extraPaymentRefund.findMany).toHaveBeenCalledWith({
      where: { status: "FAILED", closedById: null },
      select: { orderId: true },
    });
  });

  it("counts a waiting one only once it has waited", async () => {
    await wheres();
    expect(prismaMock.extraPaymentRefund.findMany).toHaveBeenCalledWith({
      where: { status: "REQUESTED", createdAt: { lt: new Date("2027-01-10T09:45:00Z") } },
      select: { orderId: true },
    });
  });
});

describe("money given back", () => {
  it("leaves revenue, and is reported beside it", async () => {
    prismaMock.order.groupBy.mockImplementation(async (args: any) => {
      if (args.by[0] !== "currency") return [];
      if (args.where.refundedAmount?.gt !== undefined) {
        return [
          { currency: "INR", _sum: { refundedAmount: D(300) }, _count: 2 },
        ];
      }
      return [
        {
          currency: "INR",
          _sum: { amount: D(1000), refundedAmount: D(100) },
          _count: 2,
        },
      ];
    });
    prismaMock.orderRefund.groupBy.mockResolvedValue([
      { currency: "INR", _sum: { amount: D(50) }, _count: 1 },
    ]);
    prismaMock.order.count.mockResolvedValue(0);
    prismaMock.order.findMany.mockResolvedValue([]);
    prismaMock.feedback.count.mockResolvedValue(0);
    prismaMock.contactEnquiry.count.mockResolvedValue(0);
    prismaMock.$queryRaw.mockResolvedValue([]);

    const summary = await getStatsSummary("all" as never);
    expect(summary.revenue[0]).toMatchObject({
      total: "900.00",
      averageOrderValue: "450.00",
    });
    expect(summary.lifetime[0]!.total).toBe("900.00");
    expect(summary.refunded).toEqual([
      { currency: "INR", total: "300.00", orderCount: 2 },
    ]);
    expect(summary.refundsNotCompleted).toEqual([
      { currency: "INR", total: "50.00", count: 1 },
    ]);
    // Fully refunded orders are left out of the counted ones.
    expect(
      prismaMock.order.groupBy.mock.calls[0]![0].where.refundedAmount
    ).toEqual({
      lt: "amount-column",
    });
  });

  it("leaves customer totals, and a fully refunded order is not a purchase", async () => {
    const order = (amount: number, refunded: number) => ({
      amount: D(amount),
      refundedAmount: D(refunded),
      currency: "INR",
      createdAt: new Date(),
      shippingName: "N",
      shippingPhone: null,
      orderSession: {
        user: { id: "u1", name: "N", email: "n@example.test" },
        comic: { title: "T" },
      },
    });
    prismaMock.order.findMany.mockResolvedValue([
      order(100, 30),
      order(50, 50),
    ]);
    const [customer] = await buildCustomerList();
    expect(customer).toMatchObject({ ordersCount: 1 });
    expect(customer!.totals).toEqual([{ currency: "INR", amount: "70.00" }]);
  });
});

describe("the cancellation mail", () => {
  beforeEach(() => {
    prismaMock.order.findUnique.mockResolvedValue({
      id: "abcdef12-0000",
      notificationEmail: "n@example.test",
      orderSession: { notificationEmail: null, childName: "<b>Ria</b>" },
    });
  });
  const sent = async (refund: Parameters<typeof notifyOrderCancelled>[1]) => {
    await notifyOrderCancelled("abcdef12-0000", refund);
    return (
      mailMock.sendEmail.mock.calls.at(-1) as unknown as [{ html: string }]
    )[0].html;
  };

  it("escapes the name and words the refund by its state", async () => {
    const started = await sent({ state: "started", amount: "INR 999.00" });
    expect(started).toContain("&lt;b&gt;Ria&lt;/b&gt;");
    expect(started).not.toContain("<b>Ria");
    expect(started).toContain("INR 999.00");
    expect(started).toContain("5 to 7 working days");

    const waiting = await sent({ state: "waiting" });
    expect(waiting).toContain("has not gone through yet");
    expect(waiting).not.toContain("working days");

    expect(await sent({ state: "refunded", amount: "INR 5.00" })).toContain(
      "already been refunded"
    );
    expect(await sent({ state: "none" })).not.toContain("refund");
  });
});

describe("courier news on a cancelled order", () => {
  it("is shown to the admin and not overwritten by a late scan", () => {
    const order = {
      status: "CANCELLED" as const,
      trackingStatus: "RTO INITIATED",
    };
    expect(courierOutcomeForAdmin(order)).toBe("RETURNING");
    expect(keepsStoredOutcome(order, "IN TRANSIT")).toBe(true);
  });
});

describe("request bodies", () => {
  it("cancel needs a reason", () => {
    expect(cancelOrderBodySchema.safeParse({ reason: "  " }).success).toBe(
      false
    );
    expect(
      cancelOrderBodySchema.safeParse({
        reason: "Asked",
        courierCancelled: true,
      }).success
    ).toBe(true);
    expect(
      cancelOrderBodySchema.safeParse({
        reason: "Asked",
        printerInformed: "yes",
      }).success
    ).toBe(false);
  });

  it("refund takes money as text with the total on screen", () => {
    const ok = { amount: "499.50", alreadyRefunded: "0.00", reason: "Damaged" };
    expect(refundOrderBodySchema.safeParse(ok).success).toBe(true);
    for (const bad of [
      { amount: 5 },
      { amount: "-1" },
      { amount: "1.234" },
      { alreadyRefunded: undefined },
    ]) {
      expect(refundOrderBodySchema.safeParse({ ...ok, ...bad }).success).toBe(
        false
      );
    }
    expect(closeRefundBodySchema.safeParse({}).success).toBe(false);
  });
});

describe("paid preview fees in the revenue", () => {
  it("reports the fee money counted in revenue, for the range and all time", async () => {
    prismaMock.order.groupBy.mockResolvedValue([]);
    prismaMock.orderRefund.groupBy.mockResolvedValue([]);
    prismaMock.order.count.mockResolvedValue(0);
    prismaMock.order.findMany.mockResolvedValue([]);
    prismaMock.feedback.count.mockResolvedValue(0);
    prismaMock.contactEnquiry.count.mockResolvedValue(0);
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.paidPreview.groupBy.mockResolvedValue([
      { status: "PAID", _count: 2, _sum: { fee: D(98) } },
      { status: "REFUNDED", _count: 1, _sum: { fee: D(49) } },
    ] as never);
    prismaMock.paidPreview.aggregate.mockResolvedValue({ _sum: { fee: D(147) }, _count: 0 } as never);

    const summary = await getStatsSummary("30d" as never);
    // A refunded fee is not counted; orders are not counted for fees.
    expect(summary.paidPreviews.revenue).toBe("98.00");
    expect(summary.paidPreviews.lifetimeRevenue).toBe("147.00");
    expect(summary.revenue).toEqual([
      { currency: "INR", total: "98.00", orderCount: 0, averageOrderValue: "0.00" },
    ]);
    expect(summary.lifetime[0]).toMatchObject({ total: "147.00", orderCount: 0 });
  });

  it("gives each day its fees apart from its orders", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { bucket: "2027-01-09", currency: "INR", orders: 1, revenue: D(549), previewFees: D(49) },
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T06:00:00Z"));
    const { points } = await getStatsTimeseries("30d" as never).finally(() => vi.useRealTimers());
    const day = points.find((point) => point.date === "2027-01-09");
    expect(day).toMatchObject({ orders: 1, revenue: "549.00", previewFees: "49.00" });
    expect(points.find((point) => point.date !== "2027-01-09")).toMatchObject({
      orders: 0,
      revenue: "0.00",
      previewFees: "0.00",
    });
  });
});

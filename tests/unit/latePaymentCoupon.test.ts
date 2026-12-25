// A payment that arrives after its coupon hold ran out, through the real webhook, coupon, refund
// and mail code. The database, Razorpay and the mail sender are pretend ones (refundFakes.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(
    async (_mail: { to: string; subject: string; html: string }) => ({
      messageId: "m1",
    })
  ),
  enqueue: vi.fn(async () => 3),
  assignBillNumber: vi.fn(),
  teamMail: vi.fn(async () => 0),
  switchOff: vi.fn(async () => undefined),
  fetchPayments: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", async () => ({
  prisma: (await import("./refundFakes.js")).prismaFake,
}));
vi.mock("../../src/config/env.js", () => ({
  config: {
    frontendUrl: "http://localhost:3000",
    razorpay: { razorpayKeyId: "rzp_test_fake", razorpayKeySecret: "fake" },
  },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/razorpay.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/razorpay.js")
  >("../../src/lib/razorpay.js");
  return {
    ...actual,
    verifyWebhookSignature: () => true,
    razorpay: { orders: { fetchPayments: mocks.fetchPayments } },
  };
});
vi.mock("../../src/lib/email.js", () => ({
  sendEmail: mocks.sendEmail,
  emailDomain: () => "example.com",
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/utils/attemptLimiter.js", () => ({}));
vi.mock("../../src/jobs/queues.js", () => ({}));
vi.mock("../../src/websocket/event.js", () => ({
  emitSessionPaidReady: vi.fn(),
}));
vi.mock("../../src/services/session.service.js", () => ({
  enqueuePaidGenerationJobs: mocks.enqueue,
  maybeMarkPaidReady: vi.fn(async () => "not-done"),
  assertNotExpired: vi.fn(),
  assertFilesNotDeleted: vi.fn(),
}));
vi.mock("../../src/services/shiprocket.service.js", () => ({}));
vi.mock("../../src/services/teamMail.service.js", () => ({
  notifyTeamNewOrder: mocks.teamMail,
}));
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: vi.fn(async () => false),
}));
vi.mock("../../src/services/billing/billOfSupplyDocument.service.js", () => ({
  issueBillOfSupplyInTx: vi.fn(async () => null),
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  finishBillingDocument: vi.fn(),
}));
vi.mock("../../src/services/billOfSupply.service.js", () => ({
  assignBillNumber: mocks.assignBillNumber,
}));
vi.mock("../../src/services/coupon.service.js", () => ({
  switchOffUsedUpCouponOfOrder: mocks.switchOff,
}));
vi.mock("../../src/services/erasedMessage.service.js", () => ({
  scrubIfOrderErased: vi.fn(),
  scrubIfPreviewErased: vi.fn(),
}));

import {
  db,
  prismaFake,
  razorpayFake,
  fetchFake,
  resetFakes,
  addOrder,
} from "./refundFakes.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { handleRazorpayWebhook } from "../../src/services/webhook.service.js";
import { confirmPaymentWithRazorpay } from "../../src/services/paymentConfirmation.service.js";
import {
  cancelAndOpenRefundInTx,
  sweepRefunds,
} from "../../src/services/refund.service.js";
import { cancellationRefund } from "../../src/utils/refundState.js";
import { RESERVATION_WINDOW_MINUTES } from "../../src/config/coupon.js";

const fake = prismaFake as any;
const coupon = {
  id: "c1",
  usageLimit: 1 as number | null,
  perCustomerLimit: null as number | null,
};
const session = {
  id: "sess-1",
  status: "AWAITING_PAYMENT",
  childName: "Aarav",
  notificationEmail: "parent@example.com",
  userId: "u1",
};

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const LAPSED = RESERVATION_WINDOW_MINUTES + 5;

fake.order.update = vi.fn(async ({ where, data }: any) => {
  const row = db.orders.find((o) => o.id === where.id)!;
  Object.assign(row, data);
  return { ...row };
});
const plainFind = fake.order.findUnique.getMockImplementation();
const withSession = (order: any) =>
  order && { ...order, orderSession: { ...session } };
fake.order.findUnique.mockImplementation(async (args: any) =>
  withSession(await plainFind(args))
);
const plainFindOrThrow = fake.order.findUniqueOrThrow.getMockImplementation();
fake.order.findUniqueOrThrow.mockImplementation(async (args: any) =>
  withSession(await plainFindOrThrow(args))
);
fake.coupon = { findUniqueOrThrow: vi.fn(async () => ({ ...coupon })) };
fake.couponRedemption.count = vi.fn(async ({ where }: any) => {
  const { rows } = await fake.couponRedemption.findMany({ where });
  return rows.length;
});
fake.orderSession = {
  updateMany: vi.fn(async ({ where, data }: any) => {
    if (where.status !== session.status) return { count: 0 };
    Object.assign(session, data);
    return { count: 1 };
  }),
  findUnique: vi.fn(async () => ({
    ...session,
    photoDeletedAt: null,
    filesDeletedAt: null,
    order: db.orders[0] ? { ...db.orders[0] } : null,
  })),
};

// The same filters the fake applies to its own tables, borrowed for the redemption counts.
fake.couponRedemption.findMany = async ({ where }: any) => {
  const before = db.orders;
  db.orders = db.redemptions;
  try {
    return { rows: await fake.order.findMany({ where }) };
  } finally {
    db.orders = before;
  }
};

function arrange(
  reservedMinutesAgo: number,
  over: Record<string, unknown> = {}
) {
  const order = addOrder({
    status: "CREATED",
    razorpayPaymentId: null,
    amount: new Prisma.Decimal("899"),
    couponCode: "ONCE",
    shippingPhone: null,
    ...over,
  });
  db.redemptions.push({
    couponId: "c1",
    orderId: order.id,
    userId: "u1",
    status: "RESERVED",
    createdAt: minutesAgo(reservedMinutesAgo),
  });
  return order;
}

const otherUse = (status: string, reservedMinutesAgo: number, userId = "u2") =>
  db.redemptions.push({
    couponId: "c1",
    orderId: `other-${db.redemptions.length}`,
    userId,
    status,
    createdAt: minutesAgo(reservedMinutesAgo),
  });

const secondsAt = (m: number) => Math.floor(minutesAgo(m).getTime() / 1000);

const capture = (eventId = "evt-1", paidMinutesAgo?: number) =>
  handleRazorpayWebhook(
    Buffer.from(
      JSON.stringify({
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_1",
              order_id: "order_1",
              amount: 89900,
              currency: "INR",
              status: "captured",
              ...(paidMinutesAgo !== undefined && {
                created_at: secondsAt(paidMinutesAgo),
              }),
            },
          },
        },
      })
    ),
    "sig",
    eventId
  );

const order = () => db.orders[0]!;
const use = () => db.redemptions[0]!;
const mails = () => mocks.sendEmail.mock.calls.map((c) => c[0]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function expectHonoured() {
  expect(order().status).toBe("PAID");
  expect(use().status).toBe("REDEEMED");
  expect(db.refunds).toHaveLength(0);
  expect(razorpayFake.posts).toHaveLength(0);
  expect(mocks.enqueue).toHaveBeenCalledWith("sess-1");
  expect(mocks.assignBillNumber).toHaveBeenCalledTimes(1);
}

function expectCancelled() {
  expect(order().status).toBe("CANCELLED");
  expect(order().razorpayPaymentId).toBe("pay_1");
  expect(order().cancelRequestedAt).toBeInstanceOf(Date);
  expect(use().status).toBe("RELEASED");
  expect(db.refunds).toHaveLength(1);
  expect(db.refunds[0]!.amount.toString()).toBe("899");
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(mocks.assignBillNumber).not.toHaveBeenCalled();
  expect(mocks.teamMail).not.toHaveBeenCalled();
}

beforeEach(() => {
  resetFakes();
  Object.assign(coupon, { usageLimit: 1, perCustomerLimit: null });
  session.status = "AWAITING_PAYMENT";
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchFake);
});
afterEach(() => vi.unstubAllGlobals());

describe("a payment within the hold", () => {
  it("is honoured even when the limit was lowered to nothing since", async () => {
    arrange(5);
    coupon.usageLimit = 1;
    otherUse("REDEEMED", 200);
    await capture();
    expectHonoured();
  });
});

describe("a payment judged by when it was made", () => {
  // Reserved long enough ago that the hold has ended by the time of processing.
  const lapsedWithTheUseTaken = () => {
    arrange(LAPSED);
    otherUse("REDEEMED", 1);
  };
  const onThePage = (paidMinutesAgo: number) =>
    mocks.fetchPayments.mockResolvedValue({
      items: [
        {
          id: "pay_1",
          order_id: "order_1",
          amount: 89900,
          currency: "INR",
          status: "captured",
          created_at: secondsAt(paidMinutesAgo),
        },
      ],
    });

  it("is honoured when paid within the hold and processed after it", async () => {
    lapsedWithTheUseTaken();
    await capture("evt-1", LAPSED - 5);
    expectHonoured();
  });

  it("is honoured the same way through the customer's own page", async () => {
    lapsedWithTheUseTaken();
    onThePage(LAPSED - 5);
    const result = await confirmPaymentWithRazorpay("sess-paid-in-time");
    expect(result.confirmed).toBe(true);
    expectHonoured();
  });

  it("is refunded when paid after the hold ended", async () => {
    lapsedWithTheUseTaken();
    await capture("evt-1", 1);
    await settle();
    expectCancelled();
  });

  it("is refunded through the customer's own page when paid after the hold ended", async () => {
    lapsedWithTheUseTaken();
    onThePage(1);
    await confirmPaymentWithRazorpay("sess-paid-too-late");
    await settle();
    expectCancelled();
  });

  it("is judged at the time of processing when Razorpay gives no payment time", async () => {
    lapsedWithTheUseTaken();
    await capture();
    await settle();
    expectCancelled();
  });
});

describe("a payment after the hold ran out", () => {
  it("is honoured while the coupon still has a use left", async () => {
    arrange(LAPSED);
    coupon.usageLimit = 2;
    otherUse("REDEEMED", 200);
    await capture();
    expectHonoured();
  });

  it("does not count other lapsed holds or released uses", async () => {
    arrange(LAPSED);
    otherUse("RESERVED", LAPSED);
    otherUse("RELEASED", 1);
    await capture();
    expectHonoured();
  });

  it("is honoured on a coupon with no limits", async () => {
    arrange(LAPSED);
    coupon.usageLimit = null;
    otherUse("REDEEMED", 200);
    await capture();
    expectHonoured();
  });

  it.each([
    ["another customer paid the last use", "REDEEMED", 200],
    ["another customer holds the last use", "RESERVED", 5],
  ])("is refunded in full when %s", async (_name, status, age) => {
    arrange(LAPSED);
    otherUse(status, age);
    await capture();
    await settle();

    expectCancelled();
    expect(razorpayFake.posts).toHaveLength(1);
    expect(razorpayFake.posts[0]!.body.amount).toBe(89900);
    expect(order().refundedAmount.toString()).toBe("899");
    expect(mails()).toHaveLength(1);
    expect(mails()[0]).toMatchObject({
      to: "parent@example.com",
      subject: "Your order is cancelled",
    });
    expect(mails()[0]!.html).toContain("INR 899.00");
    expect(mails()[0]!.html).toContain("no uses left");
  });

  it("is refunded when the same customer already used up their own allowance", async () => {
    arrange(LAPSED);
    Object.assign(coupon, { usageLimit: null, perCustomerLimit: 1 });
    otherUse("REDEEMED", 200, "u1");
    await capture();
    expectCancelled();
    expect(razorpayFake.posts).toHaveLength(1);
  });

  it("is not refused for other customers' uses of a per-customer coupon", async () => {
    arrange(LAPSED);
    Object.assign(coupon, { usageLimit: null, perCustomerLimit: 1 });
    otherUse("REDEEMED", 200, "u2");
    await capture();
    expectHonoured();
  });

  it("refunds once when Razorpay repeats the message, or sends it under a new id", async () => {
    arrange(LAPSED);
    otherUse("REDEEMED", 200);
    await capture();
    await capture();
    await capture("evt-2");
    await settle();
    expect(db.refunds).toHaveLength(1);
    expect(razorpayFake.posts).toHaveLength(1);
    expect(mails()).toHaveLength(1);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("makes no book when the customer's own page confirms at the same moment", async () => {
    arrange(LAPSED);
    otherUse("REDEEMED", 200);
    mocks.fetchPayments.mockResolvedValue({
      items: [
        {
          id: "pay_1",
          order_id: "order_1",
          amount: 89900,
          currency: "INR",
          status: "captured",
        },
      ],
    });
    const [, page] = await Promise.all([
      capture(),
      confirmPaymentWithRazorpay("sess-1"),
    ]);
    await settle();
    expect(page.confirmed).toBe(false);
    expectCancelled();
    expect(razorpayFake.posts).toHaveLength(1);
    expect(mails()).toHaveLength(1);
  });

  it("is refunded through the customer's own page when no message arrives", async () => {
    arrange(LAPSED);
    otherUse("REDEEMED", 200);
    mocks.fetchPayments.mockResolvedValue({
      items: [
        {
          id: "pay_1",
          order_id: "order_1",
          amount: 89900,
          currency: "INR",
          status: "captured",
        },
      ],
    });
    // A session of its own, so the repeat-call throttle of the test above does not apply.
    const result = await confirmPaymentWithRazorpay("sess-own-page");
    await settle();
    expect(result.confirmed).toBe(false);
    expectCancelled();
    expect(razorpayFake.posts).toHaveLength(1);
  });

  it("keeps the refund for the sweep when Razorpay does not answer, and tells the customer twice: now and on its way", async () => {
    arrange(LAPSED);
    otherUse("REDEEMED", 200);
    razorpayFake.next = ["timeout"];
    await capture();
    await settle();
    expectCancelled();
    expect(db.refunds[0]!.status).toBe("REQUESTED");
    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.html).toContain("Your refund has not gone through yet");
    expect(mails()[0]!.html).toContain("no uses left");

    await sweepRefunds(new Date(Date.now() + 3 * 60_000));
    await settle();
    expect(db.refunds[0]!.status).toBe("PROCESSED");
    expect(razorpayFake.refunds).toHaveLength(1);
    expect(mails()).toHaveLength(2);
    expect(mails()[1]!.subject).toBe(
      "Your order is cancelled and your refund is on its way"
    );
  });

  it("leaves a refused refund for the team and still tells the customer", async () => {
    arrange(LAPSED);
    otherUse("REDEEMED", 200);
    razorpayFake.next = ["400"];
    await expect(capture()).resolves.toBeUndefined();
    await settle();
    expectCancelled();
    expect(db.refunds[0]!.status).toBe("FAILED");
    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.html).toContain("Our team is looking after it");
  });

  it("tells a screen that asks before the refund is sent that it is being sent", async () => {
    arrange(LAPSED);
    otherUse("REDEEMED", 200);
    const seen: string[] = [];
    const look = () =>
      seen.push(
        cancellationRefund({ ...order(), refunds: db.refunds } as never)
      );
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      look();
      return fetchFake(url, init);
    });
    await capture();
    look();
    expect(seen[0]).toBe("sending");
    expect(seen.at(-1)).toBe("sent");
  });

  it("records the payment when less than a rupee is left to give back", async () => {
    const paid = arrange(LAPSED);
    otherUse("REDEEMED", 200);
    db.refunds.push({
      id: "r-dash",
      orderId: paid.id,
      amount: new Prisma.Decimal("898.50"),
      status: "PROCESSED",
      source: "RAZORPAY",
      createdAt: new Date(),
    });
    paid.refundedAmount = new Prisma.Decimal("898.50");
    await capture();
    await settle();
    expect(order().status).toBe("CANCELLED");
    expect(db.refunds).toHaveLength(1);
    expect(razorpayFake.posts).toHaveLength(0);
    expect(mails()[0]!.html).toContain("INR 898.50");
  });

  it("refunds everything paid in a currency without decimals", async () => {
    const paid = addOrder({
      status: "CANCELLED",
      currency: "JPY",
      amount: new Prisma.Decimal("999.50"),
    });
    const row = await prismaFake.$transaction(() =>
      cancelAndOpenRefundInTx(prismaFake as never, paid.id, "why")
    );
    expect((row as { amount: Prisma.Decimal }).amount.toString()).toBe("999.5");
  });

  it("keeps the payment when no refund may be opened, and says the refund is on the team", async () => {
    arrange(LAPSED, { disputeStatus: "open" });
    otherUse("REDEEMED", 200);
    await capture();
    await settle();
    expect(order().status).toBe("CANCELLED");
    expect(order().razorpayPaymentId).toBe("pay_1");
    expect(db.refunds).toHaveLength(0);
    expect(mails()[0]!.html).toContain("Our team is looking after it");
  });

  it("changes nothing and lets Razorpay retry when the refund cannot be recorded", async () => {
    arrange(LAPSED);
    otherUse("REDEEMED", 200);
    fake.orderRefund.create.mockRejectedValueOnce(new Error("db down"));
    await expect(capture()).rejects.toThrow("db down");
    expect(order().status).toBe("CREATED");
    expect(use().status).toBe("RESERVED");
    expect(db.events).toHaveLength(0);

    await capture();
    await settle();
    expectCancelled();
  });
});

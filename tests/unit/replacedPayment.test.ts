// A payment made on a Razorpay order that had been replaced, through the real webhook, customer
// page, refund and mail code. The database, Razorpay and the mail sender are pretend ones.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(
    async (_mail: { to: string; subject: string; html: string }) => ({
      messageId: "m1",
    })
  ),
  enqueue: vi.fn(async () => 3),
  fetchPayments: vi.fn(),
}));

// Redis is not part of this test: the shared throttles answer "unavailable", so the in-memory behaviour applies.
vi.mock("../../src/utils/sharedThrottle.js", () => ({
  claimShared: async () => null,
  countShared: async () => null,
  isHeldShared: async () => null,
  holdShared: () => {},
  releaseShared: () => {},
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
vi.mock("../../src/websocket/event.js", () => ({
  emitSessionPaidReady: vi.fn(),
}));
vi.mock("../../src/services/session.service.js", () => ({
  enqueuePaidGenerationJobs: mocks.enqueue,
  maybeMarkPaidReady: vi.fn(async () => "not-done"),
}));
vi.mock("../../src/services/shiprocket.service.js", () => ({}));
vi.mock("../../src/services/teamMail.service.js", () => ({
  notifyTeamNewOrder: vi.fn(async () => 0),
}));
vi.mock("../../src/services/billing/billOfSupplyDocument.service.js", () => ({
  issueBillOfSupplyInTx: vi.fn(async () => null),
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  finishBillingDocument: vi.fn(),
}));
vi.mock("../../src/services/billOfSupply.service.js", () => ({
  assignBillNumber: vi.fn(),
}));
vi.mock("../../src/services/coupon.service.js", () => ({
  switchOffUsedUpCouponOfOrder: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/erasedMessage.service.js", () => ({
  scrubIfOrderErased: vi.fn(),
  scrubIfPreviewErased: vi.fn(),
}));
vi.mock("../../src/services/couponCheckout.service.js", () => ({
  redeemCouponInTx: vi.fn(async () => undefined),
  findOrderBySupersededRazorpayOrderId: async (id: string) =>
    (await import("./refundFakes.js")).db.orders.find((o) =>
      o.supersededRazorpayOrderIds.includes(id)
    ) ?? null,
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
import {
  applyCapturedPayment,
  handleRazorpayWebhook,
} from "../../src/services/webhook.service.js";
import { confirmPaymentWithRazorpay } from "../../src/services/paymentConfirmation.service.js";
import {
  refundReplacedPayment,
  sweepExtraPaymentRefunds,
} from "../../src/services/extraPayment.service.js";
import { closeFailedRefund } from "../../src/services/refund.service.js";

const fake = prismaFake as any;
const session = {
  id: "sess-1",
  status: "AWAITING_PAYMENT",
  childName: "Aarav",
  notificationEmail: "parent@example.com",
};
const withSession = (order: any) =>
  order && { ...order, orderSession: { ...session } };
for (const name of ["findUnique", "findUniqueOrThrow"]) {
  const plain = fake.order[name].getMockImplementation();
  fake.order[name].mockImplementation(async (args: any) =>
    withSession(await plain(args))
  );
}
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

/** An unpaid order whose first payment window (order_old, 799) was replaced by order_1 (999). */
const arrange = (over: Record<string, unknown> = {}) =>
  addOrder({
    status: "CREATED",
    razorpayPaymentId: null,
    supersededRazorpayOrderIds: ["order_old"],
    ...over,
  });

const capture = (
  eventId: string,
  razorpayOrderId = "order_old",
  paymentId = "pay_old",
  amount = 79900
) =>
  handleRazorpayWebhook(
    Buffer.from(
      JSON.stringify({
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: razorpayOrderId,
              amount,
              currency: "INR",
              status: "captured",
            },
          },
        },
      })
    ),
    "sig",
    eventId
  );
const payCurrent = () => capture("evt-new", "order_1", "pay_new", 99900);
const refundEvent = (event: string, over: Record<string, unknown> = {}) =>
  handleRazorpayWebhook(
    Buffer.from(
      JSON.stringify({
        event,
        payload: {
          refund: {
            entity: {
              id: "rfnd_1",
              payment_id: "pay_old",
              amount: 79900,
              receipt: db.extras[0]?.id,
              status: "processed",
              ...over,
            },
          },
          payment: {
            entity: { id: "pay_old", order_id: "order_old", captured: true },
          },
        },
      })
    ),
    "sig",
    `evt-${event}-${Math.random()}`
  );

const paid = (id: string, paymentId: string, amount: number) => ({
  items: [
    {
      id: paymentId,
      order_id: id,
      amount,
      currency: "INR",
      status: "captured",
    },
  ],
});
/** What Razorpay holds per Razorpay order, for the customer's own page. */
const razorpayHolds = (old: boolean, current: boolean) =>
  mocks.fetchPayments.mockImplementation(async (id: string) => {
    if (id === "order_old" && old) return paid(id, "pay_old", 79900);
    if (id === "order_1" && current) return paid(id, "pay_new", 99900);
    return { items: [] };
  });

const order = () => db.orders[0]!;
const mails = () => mocks.sendEmail.mock.calls.map((c) => c[0]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const later = () => new Date(Date.now() + 3 * 60_000);
let page = 0;
/** A new session id each time, so the repeat-call limits of earlier tests do not apply. */
const confirm = () => confirmPaymentWithRazorpay(`sess-page-${++page}`);

function expectOldSentBackOnce(amount = 79900) {
  expect(razorpayFake.posts).toHaveLength(1);
  expect(razorpayFake.posts[0]!.url).toContain("/payments/pay_old/");
  expect(razorpayFake.posts[0]!.body.amount).toBe(amount);
  expect(db.extras).toHaveLength(1);
  expect(db.extras[0]).toMatchObject({
    razorpayPaymentId: "pay_old",
    status: "PROCESSED",
  });
  // The order's own money records are never touched.
  expect(db.refunds).toHaveLength(0);
  expect(order().refundedAmount.toString()).toBe("0");
}

beforeEach(() => {
  resetFakes();
  session.status = "AWAITING_PAYMENT";
  vi.clearAllMocks();
  razorpayHolds(false, false);
  vi.stubGlobal("fetch", fetchFake);
});
afterEach(() => vi.unstubAllGlobals());

describe("a payment in a replaced payment window", () => {
  it("is sent back in full with one email, and the order can still be paid", async () => {
    arrange();
    await capture("evt-old");
    await settle();
    expectOldSentBackOnce();
    expect(order().status).toBe("CREATED");
    expect(mails()).toHaveLength(1);
    expect(mails()[0]).toMatchObject({
      to: "parent@example.com",
      subject: "Your refund is on its way",
    });
    expect(mails()[0]!.html).toContain("INR 799.00");
    expect(mails()[0]!.html).toContain("Your order is not paid yet");

    await payCurrent();
    await settle();
    expect(order()).toMatchObject({
      status: "PAID",
      razorpayPaymentId: "pay_new",
    });
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
    expect(razorpayFake.posts).toHaveLength(1);
  });

  it("is sent back when it arrives after the current price was paid, leaving that payment alone", async () => {
    arrange();
    await payCurrent();
    await capture("evt-old");
    await settle();
    expectOldSentBackOnce();
    expect(order()).toMatchObject({
      status: "PAID",
      razorpayPaymentId: "pay_new",
    });
    expect(mails().at(-1)!.html).toContain("are not affected");
  });

  it("is sent back once when the message repeats, or comes again under another id", async () => {
    arrange();
    await capture("evt-old");
    await capture("evt-old");
    await capture("evt-old-2");
    await settle();
    expectOldSentBackOnce();
    expect(mails()).toHaveLength(1);
  });

  it("is sent back once when the message and the customer's page arrive together", async () => {
    arrange();
    razorpayHolds(true, false);
    await Promise.all([capture("evt-old"), confirm()]);
    await settle();
    expect(razorpayFake.refunds).toHaveLength(1);
    expect(db.extras).toHaveLength(1);
    expect(db.extras[0]!.status).toBe("PROCESSED");
    expect(mails()).toHaveLength(1);
  });

  it("is sent back by the customer's page when no message arrives", async () => {
    arrange();
    razorpayHolds(true, false);
    const result = await confirm();
    await settle();
    expect(result.confirmed).toBe(false);
    expectOldSentBackOnce();
    expect(order().status).toBe("CREATED");
  });

  it("is sent back by the page that also confirms the current payment", async () => {
    arrange();
    razorpayHolds(true, true);
    const result = await confirm();
    await settle();
    expect(result.confirmed).toBe(true);
    expect(order()).toMatchObject({
      status: "PAID",
      razorpayPaymentId: "pay_new",
    });
    expectOldSentBackOnce();
  });

  it("is sent back when the window was replaced between reading the order and marking it paid", async () => {
    arrange();
    // The order as read before the coupon change: still on order_old.
    const stale = {
      ...order(),
      razorpayOrderId: "order_old",
      amount: new Prisma.Decimal("799"),
      orderSession: { ...session },
    };
    await applyCapturedPayment(stale as never, "order_old", "pay_old", null);
    await settle();
    expectOldSentBackOnce();
    expect(order().status).toBe("CREATED");
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["the order's current Razorpay order", "order_1", "pay_x"],
    ["the payment the order holds", "order_old", "pay_new"],
    ["a Razorpay order the order never replaced", "order_other", "pay_x"],
  ])("never refunds %s", async (_name, razorpayOrderId, razorpayPaymentId) => {
    arrange({ status: "PAID", razorpayPaymentId: "pay_new" });
    await refundReplacedPayment({
      orderId: order().id,
      razorpayOrderId,
      razorpayPaymentId,
      amount: 99900,
      currency: "INR",
    });
    expect(db.extras).toHaveLength(0);
    expect(razorpayFake.posts).toHaveLength(0);
    expect(mails()).toHaveLength(0);
  });

  it("is not sent again when it was already refunded in the dashboard", async () => {
    arrange();
    razorpayFake.refunds.push({
      id: "rfnd_dash",
      payment_id: "pay_old",
      amount: 79900,
      status: "processed",
    });
    await capture("evt-old");
    await settle();
    expect(razorpayFake.posts).toHaveLength(0);
    expect(db.extras[0]).toMatchObject({ status: "PROCESSED" });
    expect(mails()).toHaveLength(1);
  });

  it("sends only the rest after a partial refund in the dashboard", async () => {
    arrange();
    razorpayFake.refunds.push({
      id: "rfnd_dash",
      payment_id: "pay_old",
      amount: 30000,
      status: "processed",
    });
    await capture("evt-old");
    await settle();
    expectOldSentBackOnce(49900);
  });

  it.each(["timeout", "400"] as const)(
    "keeps trying after a %s, says so once, and then says it is on its way",
    async (mode) => {
      arrange();
      razorpayFake.next = [mode, mode];
      await capture("evt-old");
      await settle();
      expect(db.extras[0]!.status).toBe("REQUESTED");
      // The customer and the team.
      expect(
        mails()
          .map((m) => m.to)
          .sort()
      ).toEqual(["parent@example.com", "support@unilakekids.com"]);
      const told = mails().find((m) => m.to === "parent@example.com")!;
      expect(told.html).toContain("has not gone through yet");

      await sweepExtraPaymentRefunds(later());
      await settle();
      expect(mails()).toHaveLength(2);

      await sweepExtraPaymentRefunds(later());
      await settle();
      expect(db.extras[0]!.status).toBe("PROCESSED");
      expect(razorpayFake.refunds).toHaveLength(1);
      expect(mails()).toHaveLength(3);
      expect(mails()[2]!.subject).toBe("Your refund is on its way");
    }
  );

  it("finds a refund whose answer was lost instead of sending a second one", async () => {
    arrange();
    razorpayFake.next = ["lost"];
    await capture("evt-old");
    await sweepExtraPaymentRefunds(later());
    await settle();
    expect(razorpayFake.posts).toHaveLength(1);
    expect(db.extras[0]!.status).toBe("PROCESSED");
  });

  it("sends a changed amount under a new key, with the same receipt", async () => {
    arrange();
    razorpayFake.next = ["timeout"];
    await capture("evt-old");
    razorpayFake.refunds.push({
      id: "rfnd_dash",
      payment_id: "pay_old",
      amount: 30000,
      status: "processed",
    });
    await sweepExtraPaymentRefunds(later());
    await settle();
    const [first, second] = razorpayFake.posts;
    expect(second!.body.amount).toBe(49900);
    expect(second!.body.receipt).toBe(first!.body.receipt);
    expect(second!.headers["X-Refund-Idempotency"]).not.toBe(
      first!.headers["X-Refund-Idempotency"]
    );
    expect(db.extras[0]!.status).toBe("PROCESSED");
  });

  it("keeps a failed one until the money is seen to be back", async () => {
    arrange();
    razorpayFake.next = ["pending"];
    await capture("evt-old");
    await refundEvent("refund.failed", { status: "failed" });
    razorpayFake.refunds[0]!.status = "failed";
    expect(db.extras[0]!.status).toBe("FAILED");
    const hourLater = () => new Date(Date.now() + 61 * 60_000);

    await sweepExtraPaymentRefunds(hourLater());
    expect(db.extras[0]!.status).toBe("FAILED");
    expect(razorpayFake.posts).toHaveLength(1);

    razorpayFake.refunds.push({
      id: "rfnd_hand",
      payment_id: "pay_old",
      amount: 79900,
      status: "processed",
    });
    await sweepExtraPaymentRefunds(hourLater());
    expect(db.extras[0]!.status).toBe("PROCESSED");
    expect(razorpayFake.posts).toHaveLength(1);
  });

  const hourLater = () => new Date(Date.now() + 61 * 60_000);
  const failedRow = async () => {
    arrange();
    razorpayFake.next = ["pending"];
    await capture("evt-old");
    razorpayFake.refunds[0]!.status = "failed";
    await refundEvent("refund.failed", { status: "failed" });
    expect(db.extras[0]!.status).toBe("FAILED");
  };
  const byHand = (status: string) =>
    razorpayFake.refunds.push({
      id: "rfnd_hand",
      payment_id: "pay_old",
      amount: 79900,
      status,
    });

  it("does not clear a failed one on a refund that is only pending", async () => {
    await failedRow();
    byHand("pending");
    await sweepExtraPaymentRefunds(hourLater());
    expect(db.extras[0]!.status).toBe("FAILED");
    razorpayFake.refunds[1]!.status = "processed";
    await sweepExtraPaymentRefunds(hourLater());
    expect(db.extras[0]!.status).toBe("PROCESSED");
  });

  it("watches a pending dashboard refund instead of calling it paid out", async () => {
    arrange();
    byHand("pending");
    await capture("evt-old");
    expect(db.extras[0]).toMatchObject({
      status: "PENDING",
      razorpayRefundId: "rfnd_hand",
    });
    expect(razorpayFake.posts).toHaveLength(0);
  });

  it("can be closed by an admin once failed, and then is left alone", async () => {
    await failedRow();
    const close = () =>
      closeFailedRefund(
        order().id,
        db.extras[0]!.id,
        "paid by bank transfer",
        "admin-1"
      );
    await close();
    expect(db.extras[0]).toMatchObject({
      status: "FAILED",
      closedById: "admin-1",
    });
    expect(db.extras[0]!.failureReason).toContain(
      "Closed: paid by bank transfer"
    );
    await expect(close()).rejects.toThrow("still open");
    const calls = fetchFake.mock.calls.length;
    expect(await sweepExtraPaymentRefunds(hourLater())).toBe(0);
    expect(fetchFake.mock.calls.length).toBe(calls);
  });

  it("keeps the reason already recorded on a failed one", async () => {
    await failedRow();
    db.extras[0]!.failureReason = "card account closed";
    await sweepExtraPaymentRefunds(hourLater());
    expect(db.extras[0]!.failureReason).toBe("card account closed");

    db.extras[0]!.failureReason = null;
    await sweepExtraPaymentRefunds(hourLater());
    expect(db.extras[0]!.failureReason).toBe(
      "Razorpay reported that the refund failed"
    );
  });

  it("drops the reason of an earlier try once the refund is accepted", async () => {
    arrange();
    razorpayFake.next = ["400"];
    await capture("evt-1");
    expect(db.extras[0]!.failureReason).toBeTruthy();

    razorpayFake.next = ["pending"];
    await sweepExtraPaymentRefunds(later());
    expect(db.extras[0]).toMatchObject({
      status: "PENDING",
      failureReason: null,
    });

    razorpayFake.refunds[0]!.status = "failed";
    await refundEvent("refund.failed", { status: "failed" });
    await sweepExtraPaymentRefunds(hourLater());
    expect(db.extras[0]!.failureReason).toBe(
      "Razorpay reported that the refund failed"
    );
  });

  it("keeps the closing note written while the sweep was looking at the row", async () => {
    await failedRow();
    // The admin closes it after the sweep has read it and before the sweep writes to it.
    const list = fetchFake.getMockImplementation()!;
    fetchFake.mockImplementationOnce(async (url, init) => {
      await closeFailedRefund(
        order().id,
        db.extras[0]!.id,
        "paid by bank transfer",
        "admin-1"
      );
      return list(url, init);
    });
    await sweepExtraPaymentRefunds(hourLater());
    expect(db.extras[0]!.failureReason).toContain(
      "Closed: paid by bank transfer"
    );
  });

  it("cannot be closed while it is still being sent, or through another order", async () => {
    arrange();
    razorpayFake.next = ["timeout"];
    await capture("evt-old");
    const id = db.extras[0]!.id;
    await expect(
      closeFailedRefund(order().id, id, "why", "admin-1")
    ).rejects.toThrow("still open");
    await expect(
      closeFailedRefund("other", id, "why", "admin-1")
    ).rejects.toThrow("Refund not found");
  });

  it("gives up after the same time as an order's refund and sends no more", async () => {
    arrange();
    razorpayFake.next = ["400", "400"];
    await capture("evt-old");
    db.extras[0]!.createdAt = new Date(Date.now() - 4 * 24 * 60 * 60_000);
    await sweepExtraPaymentRefunds(later());
    expect(db.extras[0]!.status).toBe("FAILED");
    await sweepExtraPaymentRefunds(hourLater());
    expect(razorpayFake.posts).toHaveLength(2);
  });

  it("starts nothing new once the sweep has used its time", async () => {
    arrange({ supersededRazorpayOrderIds: ["order_old"] });
    for (const id of ["pay_a", "pay_b"])
      await fake.extraPaymentRefund.create({
        data: {
          orderId: order().id,
          razorpayPaymentId: id,
          razorpayOrderId: "order_old",
          amount: 100,
          currency: "INR",
          updatedAt: new Date(0),
        },
      });
    let clock = Date.now();
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    fake.extraPaymentRefund.findUniqueOrThrow.mockImplementationOnce(
      async ({ where }: any) => {
        clock += 61_000;
        return { ...db.extras.find((r) => r.id === where.id)! };
      }
    );
    const count = await sweepExtraPaymentRefunds(new Date(clock + 3 * 60_000));
    spy.mockRestore();
    expect(count).toBe(1);
    expect(razorpayFake.posts).toHaveLength(1);
  });

  it.each([
    ["paid", "PAID"],
    ["cancelled", "CANCELLED"],
  ])(
    "is sent back when the order was repriced and then %s on the new window meanwhile",
    async (_name, status) => {
      arrange({
        status,
        razorpayPaymentId: "pay_new",
        cancelRequestedAt: status === "CANCELLED" ? new Date() : null,
      });
      const stale = {
        ...order(),
        status: "CREATED",
        cancelRequestedAt: null,
        razorpayPaymentId: null,
        razorpayOrderId: "order_old",
        amount: new Prisma.Decimal("799"),
        orderSession: { ...session },
      };
      await applyCapturedPayment(stale as never, "order_old", "pay_old", null);
      await settle();
      expectOldSentBackOnce();
      expect(mocks.enqueue).not.toHaveBeenCalled();
    }
  );

  it("follows Razorpay's refund messages without counting them against the order, never backwards", async () => {
    arrange();
    razorpayFake.next = ["pending"];
    await capture("evt-old");
    expect(db.extras[0]!.status).toBe("PENDING");
    await refundEvent("refund.processed");
    expect(db.extras[0]!.status).toBe("PROCESSED");
    await refundEvent("refund.created", { status: "pending" });
    await refundEvent("refund.failed");
    await settle();
    expect(db.extras[0]!.status).toBe("PROCESSED");
    expect(db.refunds).toHaveLength(0);
    expect(order().refundedAmount.toString()).toBe("0");
    expect(mails()).toHaveLength(1);
  });

  it("copes with a refund message that arrives before the payment's own", async () => {
    arrange();
    razorpayFake.refunds.push({
      id: "rfnd_1",
      payment_id: "pay_old",
      amount: 79900,
      status: "processed",
    });
    await refundEvent("refund.processed");
    expect(db.refunds).toHaveLength(0);
    await capture("evt-old");
    await settle();
    expect(razorpayFake.posts).toHaveLength(0);
    expect(db.extras[0]).toMatchObject({ status: "PROCESSED" });
  });

  it("lets Razorpay retry when the payment cannot be recorded", async () => {
    arrange();
    fake.extraPaymentRefund.create.mockRejectedValueOnce(new Error("db down"));
    await expect(capture("evt-old")).rejects.toThrow("db down");
    expect(db.events).toHaveLength(0);
    await capture("evt-old");
    await settle();
    expectOldSentBackOnce();
  });
});

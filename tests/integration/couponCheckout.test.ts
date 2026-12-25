// Integration tests for coupons at checkout: pricing a code, previewing it,
// reserving, redeeming and releasing a use. They run against the Neon TEST
// branch only: the setup import below refuses any other database.
import "../setup/env.js";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Prisma } from "../../src/generated/prisma/client.js";
import { PrismaNeon } from "@prisma/adapter-neon";
import { prisma } from "../../src/lib/prisma.js";
import { redisClient } from "../../src/lib/redis.js";
import {
  pdfCompilationQueue,
  sdGenerationQueue,
  shiprocketQueue,
} from "../../src/jobs/queues.js";
import {
  createCouponSchema,
  updateCouponSchema,
} from "../../src/validators/coupon.schema.js";
import {
  createCoupon,
  switchOffUsedUpCouponOfOrder,
  switchOffUsedUpCoupons,
  sweepExpiredCoupons,
  updateCoupon,
} from "../../src/services/coupon.service.js";
import {
  couponResponseFields,
  listCouponOffers,
  previewCoupon,
  priceCoupon,
  redeemCouponInTx,
  releaseCouponInTx,
  repriceUnpaidOrder,
  reserveCouponInTx,
  type PricedCoupon,
} from "../../src/services/couponCheckout.service.js";
import { cancelAndOpenRefundInTx } from "../../src/services/refund.service.js";
import { COUPON_LIMIT_CANCEL_REASON } from "../../src/config/refunds.js";
import {
  COUPON_TRANSACTION_OPTIONS,
  FAILED_COUPON_ATTEMPT_WINDOW_SECONDS,
} from "../../src/config/coupon.js";
import { recordFailedCouponAttempt } from "../../src/utils/attemptLimiter.js";
import { config } from "../../src/config/env.js";
import { handleRazorpayWebhook } from "../../src/services/webhook.service.js";
import { assignBillNumber } from "../../src/services/billOfSupply.service.js";
import { listAdminOrders } from "../../src/services/order.service.js";
import { acquireSlot } from "../../src/utils/keyedQueue.js";
import { AppError } from "../../src/utils/errors.js";
import { REVENUE_STATUSES } from "../../src/config/stats.js";
import type { OrderStatus } from "../../src/generated/prisma/client.js";

const MARK = "__vitest_checkout__";
const ADMIN = "vitest-admin";
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
let n = 0;
const code = () => `TCK-${RUN}-${++n}`;
const D = (value: string | number) => new Prisma.Decimal(value);

// Seeded data the tests rely on (the seed script's fixed ids).
const COMIC_ID = "00000000-0000-4000-8000-000000000100";
const OTHER_COMIC_ID = "00000000-0000-4000-8000-000000000200";

const make = (overrides: Record<string, unknown> = {}) =>
  createCouponSchema.parse({
    name: `${MARK} offer`,
    discountType: "PERCENT",
    percentOff: 20,
    code: code(),
    ...overrides,
  });

const userIds: string[] = [];
async function makeUser(label: string) {
  const id = `${MARK}-${RUN}-${label}-${userIds.length}`;
  await prisma.user.create({
    data: { id, name: "Vitest", email: `${id}@example.test` },
  });
  userIds.push(id);
  return id;
}

/** An unpaid session and order for a user, the way checkout leaves them. */
async function makeOrder(userId: string) {
  const session = await prisma.orderSession.create({
    data: {
      comicId: COMIC_ID,
      userId,
      status: "AWAITING_PAYMENT",
      coverType: "HARDCOVER",
      shippingName: "Test",
      shippingLine1: "1 Test St",
      shippingCity: "Mumbai",
      shippingState: "Maharashtra",
      shippingZip: "400001",
      shippingCountry: "IN",
      shippingPhone: "9999999999",
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });
  const order = await prisma.order.create({
    data: {
      orderSessionId: session.id,
      amount: 999,
      currency: "INR",
      countryCode: "IN",
      coverType: "HARDCOVER",
    },
  });
  return { sessionId: session.id, orderId: order.id };
}

/** An order in the given status for a user, on its own session. */
async function makeOrderWithStatus(userId: string, status: OrderStatus) {
  const { sessionId, orderId } = await makeOrder(userId);
  await prisma.order.update({ where: { id: orderId }, data: { status } });
  return { sessionId, orderId };
}

const price = (
  userId: string,
  rawCode: string,
  extra: Record<string, unknown> = {}
) =>
  priceCoupon({
    userId,
    rawCode,
    comicId: COMIC_ID,
    countryCode: "IN",
    coverType: "HARDCOVER",
    currency: "INR",
    listPrice: D("999.00"),
    ...extra,
  });

/** Reserve exactly as checkout does: in the coupon's queue, one transaction, explicit options. */
async function reserve(priced: PricedCoupon, orderId: string, userId: string) {
  const slot = await acquireSlot(`coupon:${priced.couponId}`);
  try {
    return await prisma.$transaction(
      (tx) => reserveCouponInTx(tx, { priced, orderId, userId }),
      COUPON_TRANSACTION_OPTIONS
    );
  } finally {
    slot();
  }
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
  return "NO_ERROR";
}

const redemption = (
  couponId: string,
  userId: string,
  orderId: string,
  status: "RESERVED" | "REDEEMED" | "RELEASED",
  createdAt?: Date
) =>
  prisma.couponRedemption.create({
    data: {
      couponId,
      orderId,
      userId,
      status,
      discountAmount: 10,
      ...(createdAt && { createdAt }),
    },
  });

describe("repriceUnpaidOrder, refreshing a lapsed reservation", () => {
  it("does not turn a redeemed use back into a reservation when the payment landed meanwhile", async () => {
    const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
    const u = await makeUser("refresh-race");
    const { sessionId, orderId } = await makeOrder(u);
    const priced = await price(u, c.code);
    await prisma.order.update({
      where: { id: orderId },
      data: {
        amount: priced.finalAmount,
        couponCode: priced.code,
        razorpayOrderId: `order_${MARK}_${orderId.slice(0, 8)}`,
      },
    });
    await redemption(
      c.id,
      u,
      orderId,
      "RESERVED",
      new Date(Date.now() - 3 * 60 * 60 * 1000)
    );
    // What checkout read: the order still unpaid, with a lapsed reservation.
    const staleOrder = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
    });
    const session = await prisma.orderSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    // Then the payment webhook lands first.
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "PAID" },
    });
    await prisma.couponRedemption.update({
      where: { orderId },
      data: { status: "REDEEMED" },
    });

    await expect(
      repriceUnpaidOrder({
        order: staleOrder,
        session,
        couponCode: c.code,
        callerUserId: u,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    const row = await prisma.couponRedemption.findUniqueOrThrow({
      where: { orderId },
    });
    expect(row.status).toBe("REDEEMED");
  });

  it("lets a customer who is rate-limited refresh the code already on their order", async () => {
    const c = await createCoupon(make({ usageLimit: 5 }), ADMIN);
    const u = await makeUser("refresh-limited");
    const { sessionId, orderId } = await makeOrder(u);
    const priced = await price(u, c.code);
    await prisma.order.update({
      where: { id: orderId },
      data: { amount: priced.finalAmount, couponCode: priced.code },
    });
    await redemption(
      c.id,
      u,
      orderId,
      "RESERVED",
      new Date(Date.now() - 3 * 60 * 60 * 1000)
    );
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
    });
    const session = await prisma.orderSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    for (let i = 0; i < 10; i++) await recordFailedCouponAttempt(u);

    // Typing a different code is still refused while limited...
    await expect(
      repriceUnpaidOrder({
        order,
        session,
        couponCode: "SOMETHING-ELSE",
        callerUserId: u,
      })
    ).rejects.toMatchObject({ code: "COUPON_TOO_MANY_ATTEMPTS" });
    // ...but the code the order already carries is not a guess.
    await expect(
      repriceUnpaidOrder({
        order,
        session,
        couponCode: c.code,
        callerUserId: u,
      })
    ).resolves.toBeNull();
    const row = await prisma.couponRedemption.findUniqueOrThrow({
      where: { orderId },
    });
    expect(row.status).toBe("RESERVED");
    expect(Date.now() - row.createdAt.getTime()).toBeLessThan(60_000);
  });
});

describe("payment safety around coupon changes", () => {
  /** An unpaid order carrying a coupon with a fresh or lapsed reservation. */
  async function orderWithCoupon(label: string, reservedAt: Date) {
    const c = await createCoupon(make({ usageLimit: 5 }), ADMIN);
    const u = await makeUser(label);
    const { sessionId, orderId } = await makeOrder(u);
    const priced = await price(u, c.code);
    await prisma.order.update({
      where: { id: orderId },
      data: {
        amount: priced.finalAmount,
        couponCode: priced.code,
        razorpayOrderId: `order_${MARK}_${orderId.slice(0, 8)}`,
      },
    });
    await redemption(c.id, u, orderId, "RESERVED", reservedAt);
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
    });
    const session = await prisma.orderSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    return { c, u, orderId, order, session };
  }

  it("lets a customer resume with the code already on the order without being logged in, but not change it", async () => {
    const { c, order, session } = await orderWithCoupon(
      "resume-anon",
      new Date()
    );
    await expect(
      repriceUnpaidOrder({
        order,
        session,
        couponCode: c.code,
        callerUserId: undefined,
      })
    ).resolves.toBeNull();
    await expect(
      repriceUnpaidOrder({
        order,
        session,
        couponCode: "OTHER-CODE",
        callerUserId: undefined,
      })
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("still resumes the order with its own code when the country was switched off since", async () => {
    const { c, u, order, session } = await orderWithCoupon(
      "resume-no-price",
      new Date(Date.now() - 3 * 60 * 60 * 1000)
    );
    const gone = { ...session, shippingCountry: "ZZ" };
    await expect(
      repriceUnpaidOrder({
        order,
        session: gone,
        couponCode: c.code,
        callerUserId: u,
      })
    ).resolves.toBeNull();
    // Removing the coupon needs a live price for the new full-price order, so it still fails.
    await expect(
      repriceUnpaidOrder({
        order,
        session: gone,
        couponCode: null,
        callerUserId: u,
      })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("refuses to refresh a reservation when the order moved to another Razorpay order meanwhile", async () => {
    const { c, u, orderId, order, session } = await orderWithCoupon(
      "refresh-swapped",
      new Date(Date.now() - 3 * 60 * 60 * 1000)
    );
    // Another tab changed the coupon after this request read the order.
    await prisma.order.update({
      where: { id: orderId },
      data: { razorpayOrderId: `order_${MARK}_swapped_${orderId.slice(0, 8)}` },
    });
    await expect(
      repriceUnpaidOrder({
        order,
        session,
        couponCode: c.code,
        callerUserId: u,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    const row = await prisma.couponRedemption.findUniqueOrThrow({
      where: { orderId },
    });
    expect(Date.now() - row.createdAt.getTime()).toBeGreaterThan(
      60 * 60 * 1000
    );
  });

  it("removes the stored webhook event when the payment transaction fails, so the retry is processed", async () => {
    const u = await makeUser("wh-fail");
    const { orderId } = await makeOrder(u);
    const rzp = `order_${MARK}_wh_${orderId.slice(0, 8)}`;
    await prisma.order.update({
      where: { id: orderId },
      data: { razorpayOrderId: rzp },
    });
    const body = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: `pay_${MARK}_1`,
            order_id: rzp,
            amount: 99900,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const signature = createHmac(
      "sha256",
      config.razorpay.razorpayWebhookSecret
    )
      .update(body)
      .digest("hex");
    const eventId = `evt_${MARK}_${orderId.slice(0, 8)}`;
    // Make the one payment transaction fail, then put the real method back.
    const client = prisma as unknown as { $transaction: unknown };
    const realTransaction = client.$transaction;
    client.$transaction = () => Promise.reject(new Error("database timeout"));
    try {
      await expect(
        handleRazorpayWebhook(Buffer.from(body), signature, eventId)
      ).rejects.toThrow("database timeout");
    } finally {
      client.$transaction = realTransaction;
    }
    expect(
      await prisma.webhookEvent.findUnique({ where: { eventId } })
    ).toBeNull();
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status
    ).toBe("CREATED");
  });

  it("flags an unpaid order that received a payment, and a paid order that received two", async () => {
    const u = await makeUser("flag");
    const unpaid = await makeOrder(u);
    const quiet = await makeOrder(u);
    const twice = await makeOrderWithStatus(u, "PAID");
    const event = (orderId: string, n: number) =>
      prisma.webhookEvent.create({
        data: {
          orderId,
          source: "razorpay",
          eventId: `evt_${MARK}_flag_${n}_${orderId.slice(0, 8)}`,
          eventType: "payment.captured",
          payloadJson: {},
        },
      });
    await event(unpaid.orderId, 1);
    await event(twice.orderId, 2);
    await event(twice.orderId, 3);
    const { orders } = await listAdminOrders({
      page: 1,
      pageSize: 50,
      sortBy: "createdAt",
      sortOrder: "desc",
      search: unpaid.orderId.slice(0, 8),
    } as never);
    const flag = async (orderId: string) => {
      const res = await listAdminOrders({
        page: 1,
        pageSize: 50,
        sortBy: "createdAt",
        sortOrder: "desc",
        search: orderId,
      } as never);
      return res.orders.find((o) => o.id === orderId)?.needsPaymentCheck;
    };
    expect(orders.length).toBeGreaterThan(0);
    expect(await flag(unpaid.orderId)).toBe(true);
    expect(await flag(twice.orderId)).toBe(true);
    expect(await flag(quiet.orderId)).toBe(false);
  });
});

async function cleanup() {
  const coupons = await prisma.coupon.findMany({
    where: { name: { startsWith: MARK } },
    select: { id: true },
  });
  const users = await prisma.user.findMany({
    where: { email: { startsWith: `${MARK}-` } },
    select: { id: true },
  });
  const couponIds = coupons.map((c) => c.id);
  const ids = users.map((u) => u.id);
  const sessions = await prisma.orderSession.findMany({
    where: { userId: { in: ids } },
    select: { id: true },
  });
  const sessionIds = sessions.map((s) => s.id);

  await prisma.couponRedemption.deleteMany({
    where: { OR: [{ couponId: { in: couponIds } }, { userId: { in: ids } }] },
  });
  await prisma.webhookEvent.deleteMany({
    where: {
      OR: [
        { eventId: { startsWith: `evt_${MARK}` } },
        { order: { orderSessionId: { in: sessionIds } } },
      ],
    },
  });
  await prisma.order.deleteMany({
    where: { orderSessionId: { in: sessionIds } },
  });
  await prisma.orderSession.deleteMany({ where: { id: { in: sessionIds } } });
  await prisma.coupon.deleteMany({ where: { id: { in: couponIds } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  for (const id of ids) await redisClient.del(`coupon:failed-attempts:${id}`);
}

let customer: string;

beforeAll(async () => {
  await cleanup();
  customer = await makeUser("customer");
  const rule = await prisma.pricingRule.findFirst({
    where: {
      comicId: COMIC_ID,
      coverType: "HARDCOVER",
      country: { code: "IN" },
    },
  });
  if (!rule || !rule.price.equals(999)) {
    throw new Error(
      "The test database needs the seeded comic with an INR hardcover price of 999 (run the seed script)."
    );
  }
});

// Every refused code counts as a failed attempt (that is the brute-force
// limiter working), so give each test a clean slate. The limiter test below
// uses its own user and checks the real limit.
beforeEach(async () => {
  for (const id of userIds)
    await redisClient.del(`coupon:failed-attempts:${id}`);
});

afterAll(async () => {
  await cleanup();
  await Promise.all([
    sdGenerationQueue.close(),
    pdfCompilationQueue.close(),
    shiprocketQueue.close(),
  ]);
  await redisClient.quit();
  await prisma.$disconnect();
});

describe("priceCoupon", () => {
  it("prices a valid code and remembers the coupon's version", async () => {
    const c = await createCoupon(make(), ADMIN);
    const priced = await price(customer, c.code.toLowerCase());
    expect(priced.discountAmount.toFixed(2)).toBe("199.80");
    expect(priced.finalAmount.toFixed(2)).toBe("799.20");
    expect(priced.listAmount.toFixed(2)).toBe("999.00");
    expect(priced.couponId).toBe(c.id);
    expect(priced.version).toBe(c.updatedAt.getTime());
  });

  it("refuses an unknown or badly formed code as INVALID", async () => {
    expect(await refusal(price(customer, "NO-SUCH-CODE"))).toBe(
      "COUPON_INVALID"
    );
    expect(await refusal(price(customer, "x"))).toBe("COUPON_INVALID");
    expect(await refusal(price(customer, "   "))).toBe("COUPON_INVALID");
    expect(await refusal(price(customer, "<script>"))).toBe("COUPON_INVALID");
  });

  it("answers each reason with its own code", async () => {
    const day = 24 * 60 * 60 * 1000;
    const inactive = await createCoupon(make({ isActive: false }), ADMIN);
    // The service refuses dates in the past, so move the dates back after creating it.
    const expired = await createCoupon(make(), ADMIN);
    await prisma.coupon.update({
      where: { id: expired.id },
      data: {
        startsAt: new Date("2020-01-01T00:00:00.000+05:30"),
        endsAt: new Date("2020-01-31T23:59:59.999+05:30"),
      },
    });
    const future = await createCoupon(make({ startsAt: "2099-01-01" }), ADMIN);
    const otherComic = await createCoupon(
      make({ allComics: false, comicIds: [OTHER_COMIC_ID] }),
      ADMIN
    );
    const usd = await createCoupon(
      make({ percentOff: 10, maxDiscount: 100, currency: "USD" }),
      ADMIN
    );
    const someoneElse = await makeUser("someone-else");
    const restricted = await createCoupon(
      make({ restrictedToUserId: someoneElse }),
      ADMIN
    );
    void day;

    expect(await refusal(price(customer, inactive.code))).toBe(
      "COUPON_INVALID"
    );
    expect(await refusal(price(customer, expired.code))).toBe("COUPON_EXPIRED");
    expect(await refusal(price(customer, future.code))).toBe(
      "COUPON_NOT_STARTED"
    );
    expect(await refusal(price(customer, otherComic.code))).toBe(
      "COUPON_NOT_APPLICABLE"
    );
    expect(await refusal(price(customer, usd.code))).toBe(
      "COUPON_WRONG_CURRENCY"
    );
    expect(await refusal(price(customer, restricted.code))).toBe(
      "COUPON_INVALID"
    );
    // the customer it is reserved for can use it
    expect((await price(someoneElse, restricted.code)).couponId).toBe(
      restricted.id
    );
  });

  it("uses the same message for unknown, inactive and wrong-customer codes", async () => {
    const someoneElse = await makeUser("owner");
    const restricted = await createCoupon(
      make({ restrictedToUserId: someoneElse }),
      ADMIN
    );
    const messages = new Set<string>();
    for (const raw of ["NO-SUCH-CODE-2", restricted.code]) {
      try {
        await price(customer, raw);
      } catch (error) {
        messages.add((error as Error).message);
      }
    }
    expect(messages.size).toBe(1);
  });

  describe("usage limits", () => {
    it("is USED_UP when redeemed or freshly reserved uses reach the limit", async () => {
      const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
      const buyer = await makeUser("buyer");
      const { orderId } = await makeOrder(buyer);
      await redemption(c.id, buyer, orderId, "REDEEMED");
      expect(await refusal(price(customer, c.code))).toBe("COUPON_USED_UP");
    });

    it("counts a reservation for 60 minutes and then stops counting it, with no job", async () => {
      const second = 1000;
      const c1 = await createCoupon(make({ usageLimit: 1 }), ADMIN);
      const c2 = await createCoupon(make({ usageLimit: 1 }), ADMIN);
      const buyer = await makeUser("window");
      const a = await makeOrder(buyer);
      const b = await makeOrder(buyer);
      await redemption(
        c1.id,
        buyer,
        a.orderId,
        "RESERVED",
        new Date(Date.now() - (60 * 60 - 1) * second)
      ); // 59:59 ago
      await redemption(
        c2.id,
        buyer,
        b.orderId,
        "RESERVED",
        new Date(Date.now() - (60 * 60 + 1) * second)
      ); // 60:01 ago
      expect(await refusal(price(customer, c1.code))).toBe("COUPON_USED_UP");
      expect((await price(customer, c2.code)).couponId).toBe(c2.id);
    });

    it("does not count released reservations", async () => {
      const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
      const buyer = await makeUser("released");
      const { orderId } = await makeOrder(buyer);
      await redemption(c.id, buyer, orderId, "RELEASED");
      expect((await price(customer, c.code)).couponId).toBe(c.id);
    });

    it("is ALREADY_USED when this customer reached their own limit, while others can still use it", async () => {
      const c = await createCoupon(make({ perCustomerLimit: 1 }), ADMIN);
      const { orderId } = await makeOrder(customer);
      await redemption(c.id, customer, orderId, "REDEEMED");
      expect(await refusal(price(customer, c.code))).toBe(
        "COUPON_ALREADY_USED"
      );
      const other = await makeUser("another");
      expect((await price(other, c.code)).couponId).toBe(c.id);
    });

    it("does not count the order's own reservation against itself when re-checking it", async () => {
      const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
      const buyer = await makeUser("self");
      const { orderId } = await makeOrder(buyer);
      await redemption(c.id, buyer, orderId, "RESERVED");
      expect(await refusal(price(buyer, c.code))).toBe("COUPON_USED_UP");
      expect(
        (await price(buyer, c.code, { excludeOrderId: orderId })).couponId
      ).toBe(c.id);
    });
  });

  it("refuses further attempts after too many failed ones, per customer", async () => {
    const guesser = await makeUser("guesser");
    for (let i = 0; i < 10; i++) {
      expect(await refusal(price(guesser, `WRONG-${i}-GUESS`))).toBe(
        "COUPON_INVALID"
      );
    }
    const valid = await createCoupon(make(), ADMIN);
    expect(await refusal(price(guesser, "WRONG-11-GUESS"))).toBe(
      "COUPON_TOO_MANY_ATTEMPTS"
    );
    expect(await refusal(price(guesser, valid.code))).toBe(
      "COUPON_TOO_MANY_ATTEMPTS"
    );
    // another customer is not affected
    expect((await price(customer, valid.code)).couponId).toBe(valid.id);
  });

  it("tells the customer how long to wait", async () => {
    const guesser = await makeUser("waiter");
    for (let i = 0; i < 10; i++) {
      await refusal(price(guesser, `WRONG-${i}-WAIT`));
    }
    await expect(price(guesser, "WRONG-11-WAIT")).rejects.toThrow(
      "Too many attempts. Please try again in about 10 minutes."
    );
  });

  it("starts the counter and its expiry together, and does not restart the window on later failures", async () => {
    const guesser = await makeUser("window");
    const key = `coupon:failed-attempts:${guesser}`;
    await recordFailedCouponAttempt(guesser);
    expect(await redisClient.get(key)).toBe("1");
    const ttl = await redisClient.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(FAILED_COUPON_ATTEMPT_WINDOW_SECONDS);

    // 100 s left; another failure counts but must not extend the window
    await redisClient.expire(key, 100);
    await recordFailedCouponAttempt(guesser);
    expect(await redisClient.get(key)).toBe("2");
    expect(await redisClient.ttl(key)).toBeLessThanOrEqual(100);
  });

  it("counts every failure when many arrive at once", async () => {
    const guesser = await makeUser("burst");
    await Promise.all(
      Array.from({ length: 5 }, () => recordFailedCouponAttempt(guesser))
    );
    expect(await redisClient.get(`coupon:failed-attempts:${guesser}`)).toBe(
      "5"
    );
    expect(
      await redisClient.ttl(`coupon:failed-attempts:${guesser}`)
    ).toBeGreaterThan(0);
  });
});

describe("reserveCouponInTx", () => {
  it("reserves a use and records the discount", async () => {
    const c = await createCoupon(make(), ADMIN);
    const buyer = await makeUser("reserve");
    const { orderId } = await makeOrder(buyer);
    await reserve(await price(buyer, c.code), orderId, buyer);
    const row = await prisma.couponRedemption.findUniqueOrThrow({
      where: { orderId },
    });
    expect(row.status).toBe("RESERVED");
    expect(row.couponId).toBe(c.id);
    expect(row.discountAmount.toFixed(2)).toBe("199.80");
  });

  it("moves the order's reservation to another coupon in place", async () => {
    const a = await createCoupon(make(), ADMIN);
    const b = await createCoupon(make({ percentOff: 50 }), ADMIN);
    const buyer = await makeUser("swap");
    const { orderId } = await makeOrder(buyer);
    await reserve(await price(buyer, a.code), orderId, buyer);
    await reserve(
      await price(buyer, b.code, { excludeOrderId: orderId }),
      orderId,
      buyer
    );
    const rows = await prisma.couponRedemption.findMany({ where: { orderId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.couponId).toBe(b.id);
    expect(rows[0]!.discountAmount.toFixed(2)).toBe("499.50");
  });

  it("refuses with a retry message, and leaves nothing behind, when the coupon was edited after it was priced", async () => {
    const c = await createCoupon(make(), ADMIN);
    const buyer = await makeUser("edited");
    const { orderId } = await makeOrder(buyer);
    const priced = await price(buyer, c.code);
    await updateCoupon(
      c.id,
      updateCouponSchema.parse({ percentOff: 5 }),
      ADMIN
    );
    expect(await refusal(reserve(priced, orderId, buyer))).toBe(
      "COUPON_CHANGED_RETRY"
    );
    expect(await prisma.couponRedemption.count({ where: { orderId } })).toBe(0);
    // priced again against the new version, it works
    await reserve(await price(buyer, c.code), orderId, buyer);
    expect(
      (
        await prisma.couponRedemption.findUniqueOrThrow({ where: { orderId } })
      ).discountAmount.toFixed(2)
    ).toBe("49.95");
  });

  it("refuses a coupon deactivated after it was priced", async () => {
    const c = await createCoupon(make(), ADMIN);
    const buyer = await makeUser("deactivated");
    const { orderId } = await makeOrder(buyer);
    const priced = await price(buyer, c.code);
    await updateCoupon(
      c.id,
      updateCouponSchema.parse({ isActive: false }),
      ADMIN
    );
    expect(await refusal(reserve(priced, orderId, buyer))).toBe(
      "COUPON_CHANGED_RETRY"
    );
  });

  it("never exceeds the total limit under a 12-way burst, and other requests stay fast", async () => {
    const c = await createCoupon(make({ usageLimit: 5 }), ADMIN);
    const buyers = await Promise.all(
      Array.from({ length: 12 }, (_, i) => makeUser(`burst${i}`))
    );
    const orders = await Promise.all(buyers.map((u) => makeOrder(u)));
    const priced = await Promise.all(buyers.map((u) => price(u, c.code)));

    const started = Date.now();
    const burst = Promise.all(
      buyers.map((u, i) => refusal(reserve(priced[i]!, orders[i]!.orderId, u)))
    );
    // an unrelated request in the middle of the burst must not wait for it
    await new Promise((resolve) => setTimeout(resolve, 300));
    const probeStart = Date.now();
    await prisma.$queryRaw`SELECT 1`;
    const probeMs = Date.now() - probeStart;

    const results = await burst;
    const counts = results.reduce<Record<string, number>>(
      (a, r) => ((a[r] = (a[r] ?? 0) + 1), a),
      {}
    );
    expect(counts).toEqual({ NO_ERROR: 5, COUPON_USED_UP: 7 });
    expect(
      await prisma.couponRedemption.count({
        where: { couponId: c.id, status: "RESERVED" },
      })
    ).toBe(5);
    expect(probeMs).toBeLessThan(3000);
    void started;
  });

  it("allows only one use per customer even when the customer checks out in parallel", async () => {
    const c = await createCoupon(make({ perCustomerLimit: 1 }), ADMIN);
    const buyer = await makeUser("parallel");
    const orders = await Promise.all([
      makeOrder(buyer),
      makeOrder(buyer),
      makeOrder(buyer),
    ]);
    const priced = await Promise.all(orders.map(() => price(buyer, c.code)));
    const results = await Promise.all(
      orders.map((o, i) => refusal(reserve(priced[i]!, o.orderId, buyer)))
    );
    expect(results.filter((r) => r === "NO_ERROR")).toHaveLength(1);
    expect(results.filter((r) => r === "COUPON_ALREADY_USED")).toHaveLength(2);
  });
});

describe("redeemCouponInTx and releaseCouponInTx", () => {
  const status = async (orderId: string) =>
    (await prisma.couponRedemption.findUniqueOrThrow({ where: { orderId } }))
      .status;

  it("turns a reservation into a redemption", async () => {
    const c = await createCoupon(make(), ADMIN);
    const buyer = await makeUser("redeem");
    const { orderId } = await makeOrder(buyer);
    await redemption(c.id, buyer, orderId, "RESERVED");
    await prisma.$transaction((tx) => redeemCouponInTx(tx, orderId));
    expect(await status(orderId)).toBe("REDEEMED");
    expect(
      (await prisma.couponRedemption.findUniqueOrThrow({ where: { orderId } }))
        .redeemedAt
    ).not.toBeNull();
  });

  it("redeems a lapsed reservation (the customer already paid) but never a released one (the customer removed the coupon and paid full price)", async () => {
    const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
    const a = await makeUser("lapsed");
    const b = await makeUser("released-then-paid");
    const oa = await makeOrder(a);
    const ob = await makeOrder(b);
    await redemption(
      c.id,
      a,
      oa.orderId,
      "RESERVED",
      new Date(Date.now() - 3 * 60 * 60 * 1000)
    );
    await redemption(c.id, b, ob.orderId, "RELEASED");
    await prisma.$transaction((tx) => redeemCouponInTx(tx, oa.orderId));
    await prisma.$transaction((tx) => redeemCouponInTx(tx, ob.orderId));
    expect(await status(oa.orderId)).toBe("REDEEMED");
    expect(await status(ob.orderId)).toBe("RELEASED");
  });

  it("refuses a lapsed reservation when the last use is gone, and the order can be cancelled with a refund recorded", async () => {
    const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
    const late = await makeUser("late-over");
    const first = await makeUser("late-first");
    const { orderId } = await makeOrder(late);
    const other = await makeOrder(first);
    await redemption(c.id, first, other.orderId, "REDEEMED");
    await redemption(
      c.id,
      late,
      orderId,
      "RESERVED",
      new Date(Date.now() - 3 * 60 * 60 * 1000)
    );
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "PAID", razorpayPaymentId: `pay_${MARK}_late` },
    });

    const refund = await prisma.$transaction(async (tx) => {
      expect(await redeemCouponInTx(tx, orderId)).toBe("over_limit");
      return cancelAndOpenRefundInTx(tx, orderId, COUPON_LIMIT_CANCEL_REASON);
    }, COUPON_TRANSACTION_OPTIONS);

    expect(await status(orderId)).toBe("RELEASED");
    expect(refund).toMatchObject({ status: "REQUESTED", source: "ADMIN" });
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
    });
    expect(order.status).toBe("CANCELLED");
    expect(refund!.amount.toString()).toBe(order.amount.toString());
    await prisma.orderRefund.deleteMany({ where: { orderId } });
  });

  it("does nothing for an order without a coupon, and is safe to repeat", async () => {
    const buyer = await makeUser("nocoupon");
    const { orderId } = await makeOrder(buyer);
    await prisma.$transaction((tx) => redeemCouponInTx(tx, orderId));
    expect(await prisma.couponRedemption.count({ where: { orderId } })).toBe(0);

    const c = await createCoupon(make(), ADMIN);
    const other = await makeUser("twice");
    const o2 = await makeOrder(other);
    await redemption(c.id, other, o2.orderId, "RESERVED");
    await prisma.$transaction((tx) => redeemCouponInTx(tx, o2.orderId));
    const first = (
      await prisma.couponRedemption.findUniqueOrThrow({
        where: { orderId: o2.orderId },
      })
    ).redeemedAt;
    await prisma.$transaction((tx) => redeemCouponInTx(tx, o2.orderId));
    expect(
      (
        await prisma.couponRedemption.findUniqueOrThrow({
          where: { orderId: o2.orderId },
        })
      ).redeemedAt
    ).toEqual(first);
  });

  it("releases only a reservation, never a redemption", async () => {
    const c = await createCoupon(make(), ADMIN);
    const a = await makeUser("rel-a");
    const b = await makeUser("rel-b");
    const oa = await makeOrder(a);
    const ob = await makeOrder(b);
    await redemption(c.id, a, oa.orderId, "RESERVED");
    await redemption(c.id, b, ob.orderId, "REDEEMED");
    await prisma.$transaction((tx) =>
      releaseCouponInTx(tx, oa.orderId, "test")
    );
    await prisma.$transaction((tx) =>
      releaseCouponInTx(tx, ob.orderId, "test")
    );
    expect(await status(oa.orderId)).toBe("RELEASED");
    expect(await status(ob.orderId)).toBe("REDEEMED");
  });
});

describe("previewCoupon", () => {
  async function sessionFor(
    userId: string,
    overrides: Record<string, unknown> = {}
  ) {
    return prisma.orderSession.create({
      data: {
        comicId: COMIC_ID,
        userId,
        status: "PREVIEW_READY",
        coverType: "HARDCOVER",
        shippingCountry: "IN",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        ...overrides,
      },
    });
  }

  it("shows the discount and the final amount without creating anything", async () => {
    const c = await createCoupon(make({ percentOff: 10 }), ADMIN);
    const owner = await makeUser("preview");
    const session = await sessionFor(owner);
    const result = await previewCoupon(session.id, owner, c.code);
    expect(result).toEqual({
      code: c.code,
      name: c.name,
      listAmount: "999",
      discountAmount: "99.9",
      finalAmount: "899.1",
      previewAdvance: "0",
      previewDiscount: "0",
      currency: "INR",
    });
    expect(
      await prisma.couponRedemption.count({ where: { couponId: c.id } })
    ).toBe(0);
    expect(
      await prisma.order.count({ where: { orderSessionId: session.id } })
    ).toBe(0);
  });

  it("is for the session's owner only, and needs a login", async () => {
    const c = await createCoupon(make(), ADMIN);
    const owner = await makeUser("owner2");
    const stranger = await makeUser("stranger");
    const session = await sessionFor(owner);
    await expect(
      previewCoupon(session.id, stranger, c.code)
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      previewCoupon(session.id, undefined, c.code)
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("answers for a session that cannot be priced yet or is the wrong state", async () => {
    const c = await createCoupon(make(), ADMIN);
    const owner = await makeUser("states");
    await expect(
      previewCoupon("00000000-0000-4000-8000-0000000000aa", owner, c.code)
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const noCover = await sessionFor(owner, { coverType: null });
    await expect(
      previewCoupon(noCover.id, owner, c.code)
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const noCountry = await sessionFor(owner, { shippingCountry: null });
    await expect(
      previewCoupon(noCountry.id, owner, c.code)
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const paid = await sessionFor(owner, { status: "PAID" });
    await expect(previewCoupon(paid.id, owner, c.code)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const expired = await sessionFor(owner, {
      expiresAt: new Date(Date.now() - 1000),
    });
    await expect(
      previewCoupon(expired.id, owner, c.code)
    ).rejects.toBeInstanceOf(Error);
  });

  it("applies the coupon's own rules (a different comic is not eligible)", async () => {
    const c = await createCoupon(
      make({ allComics: false, comicIds: [OTHER_COMIC_ID] }),
      ADMIN
    );
    const owner = await makeUser("scope");
    const session = await sessionFor(owner);
    await expect(
      previewCoupon(session.id, owner, c.code)
    ).rejects.toMatchObject({ code: "COUPON_NOT_APPLICABLE" });
  });
});

describe("first-order-only coupons", () => {
  const firstOrderCoupon = () =>
    createCoupon(make({ firstOrderOnly: true }), ADMIN);

  it("can be priced by a customer with no orders", async () => {
    const c = await firstOrderCoupon();
    const user = await makeUser("first-none");
    const priced = await price(user, c.code);
    expect(priced.discountAmount.toFixed(2)).toBe("199.80");
  });

  it.each(["CREATED", "CANCELLED"] as const)(
    "can be priced by a customer whose only order is %s",
    async (status) => {
      const c = await firstOrderCoupon();
      const user = await makeUser(`first-${status}`);
      await makeOrderWithStatus(user, status);
      expect((await price(user, c.code)).code).toBe(c.code);
    }
  );

  it("is refused with COUPON_FIRST_ORDER_ONLY for a customer with a paid order", async () => {
    const c = await firstOrderCoupon();
    const user = await makeUser("first-paid");
    await makeOrderWithStatus(user, "PAID");
    expect(await refusal(price(user, c.code))).toBe("COUPON_FIRST_ORDER_ONLY");
  });

  it("is refused for every status that counts as revenue", async () => {
    const c = await firstOrderCoupon();
    for (const status of REVENUE_STATUSES) {
      const user = await makeUser(`first-${status}`);
      await makeOrderWithStatus(user, status);
      expect(await refusal(price(user, c.code))).toBe(
        "COUPON_FIRST_ORDER_ONLY"
      );
    }
  });

  it("does not stop a returning customer using a normal coupon", async () => {
    const c = await createCoupon(make(), ADMIN);
    const user = await makeUser("first-normal");
    await makeOrderWithStatus(user, "PAID");
    expect((await price(user, c.code)).code).toBe(c.code);
  });

  it("is checked again inside the reserve transaction", async () => {
    const c = await firstOrderCoupon();
    const user = await makeUser("first-fresh");
    const { orderId } = await makeOrder(user);
    const priced = await price(user, c.code, { excludeOrderId: orderId });
    await makeOrderWithStatus(user, "PAID");
    expect(await refusal(reserve(priced, orderId, user))).toBe(
      "COUPON_FIRST_ORDER_ONLY"
    );
    expect(
      await prisma.couponRedemption.count({ where: { couponId: c.id } })
    ).toBe(0);
  });

  it("is reserved for a customer who still has no paid order", async () => {
    const c = await firstOrderCoupon();
    const user = await makeUser("first-reserve");
    const { orderId } = await makeOrder(user);
    const priced = await price(user, c.code, { excludeOrderId: orderId });
    await reserve(priced, orderId, user);
    expect(
      await prisma.couponRedemption.count({ where: { couponId: c.id } })
    ).toBe(1);
  });
});

describe("couponResponseFields", () => {
  it("returns strings, and null when there is no coupon", () => {
    expect(
      couponResponseFields({
        listAmount: null,
        discountAmount: D(0),
        couponCode: null,
      })
    ).toEqual({
      listAmount: null,
      discountAmount: "0",
      couponCode: null,
      previewAdvance: "0",
      previewDiscount: "0",
    });
    expect(
      couponResponseFields({
        listAmount: D("999.00"),
        discountAmount: D("199.80"),
        couponCode: "X",
      })
    ).toEqual({
      listAmount: "999",
      discountAmount: "199.8",
      couponCode: "X",
      previewAdvance: "0",
      previewDiscount: "0",
    });
  });
});

describe("listCouponOffers", () => {
  const day = 24 * 60 * 60 * 1000;

  async function sessionFor(
    userId: string,
    overrides: Record<string, unknown> = {}
  ) {
    return prisma.orderSession.create({
      data: {
        comicId: COMIC_ID,
        userId,
        status: "PREVIEW_READY",
        coverType: "HARDCOVER",
        shippingCountry: "IN",
        expiresAt: new Date(Date.now() + day),
        ...overrides,
      },
    });
  }

  const shown = (overrides: Record<string, unknown> = {}) =>
    createCoupon(make({ showAtCheckout: true, ...overrides }), ADMIN);

  const codesOf = async (sessionId: string, userId: string) =>
    (await listCouponOffers(sessionId, userId)).offers.map((o) => o.code);

  // Offers from earlier tests would crowd this one's list (and its cap of 10),
  // so every test starts with all earlier test coupons hidden.
  beforeEach(async () => {
    await prisma.coupon.updateMany({
      where: { name: { startsWith: MARK } },
      data: { showAtCheckout: false },
    });
  });

  it("lists a shown public coupon with the right amounts and only the specified fields", async () => {
    const c = await shown({
      percentOff: 10,
      description: "Ten off",
      endsAt: "2099-12-31",
    });
    const owner = await makeUser("offers-fields");
    const session = await sessionFor(owner);
    const { offers } = await listCouponOffers(session.id, owner);
    expect(offers).toEqual([
      {
        code: c.code,
        name: c.name,
        description: "Ten off",
        forYou: false,
        firstOrderOnly: false,
        endsAt: c.endsAt!.toISOString(),
        listAmount: "999",
        discountAmount: "99.9",
        finalAmount: "899.1",
        previewAdvance: "0",
        previewDiscount: "0",
        currency: "INR",
      },
    ]);
    // Matches what a preview of the same code says.
    const preview = await previewCoupon(session.id, owner, c.code);
    expect(offers[0]!.finalAmount).toBe(preview.finalAmount);
  });

  it("has a null end date and description when the coupon has none", async () => {
    await shown();
    const owner = await makeUser("offers-nulls");
    const session = await sessionFor(owner);
    const { offers } = await listCouponOffers(session.id, owner);
    expect(offers[0]).toMatchObject({ description: null, endsAt: null });
  });

  it("does not list a hidden public coupon", async () => {
    const c = await createCoupon(make(), ADMIN);
    const owner = await makeUser("offers-hidden");
    const session = await sessionFor(owner);
    expect(await codesOf(session.id, owner)).not.toContain(c.code);
  });

  it("lists a coupon reserved for the caller, as forYou, without the flag", async () => {
    const owner = await makeUser("offers-mine");
    const c = await createCoupon(make({ restrictedToUserId: owner }), ADMIN);
    const session = await sessionFor(owner);
    const { offers } = await listCouponOffers(session.id, owner);
    expect(offers.find((o) => o.code === c.code)?.forYou).toBe(true);
  });

  it("lists a single-use code only for the customer it is reserved for", async () => {
    const owner = await makeUser("offers-single");
    const other = await makeUser("offers-single-other");
    const mine = await createCoupon(
      make({ kind: "SINGLE_USE", restrictedToUserId: owner }),
      ADMIN
    );
    const loose = await createCoupon(make({ kind: "SINGLE_USE" }), ADMIN);
    const session = await sessionFor(owner);
    const codes = await codesOf(session.id, owner);
    expect(codes).toContain(mine.code);
    expect(codes).not.toContain(loose.code);
    const otherSession = await sessionFor(other);
    const otherCodes = await codesOf(otherSession.id, other);
    expect(otherCodes).not.toContain(mine.code);
    expect(otherCodes).not.toContain(loose.code);
  });

  it("never lists a coupon reserved for another customer", async () => {
    const owner = await makeUser("offers-not-mine");
    const other = await makeUser("offers-theirs");
    const theirs = await createCoupon(
      make({ restrictedToUserId: other }),
      ADMIN
    );
    // Not creatable through the admin API with the flag; set it directly.
    await prisma.coupon.update({
      where: { id: theirs.id },
      data: { showAtCheckout: true },
    });
    const session = await sessionFor(owner);
    expect(await codesOf(session.id, owner)).not.toContain(theirs.code);
  });

  it("leaves out coupons that would not work right now", async () => {
    const owner = await makeUser("offers-unfit");
    const session = await sessionFor(owner);
    const good = await shown();
    const inactive = await shown({ isActive: false });
    const future = await shown({ startsAt: "2099-01-01" });
    const expired = await shown();
    await prisma.coupon.update({
      where: { id: expired.id },
      data: {
        startsAt: new Date("2020-01-01T00:00:00.000+05:30"),
        endsAt: new Date("2020-01-31T23:59:59.999+05:30"),
      },
    });
    const usd = await shown({
      discountType: "FIXED",
      percentOff: undefined,
      amountOff: 5,
      currency: "USD",
    });
    const otherComic = await shown({
      allComics: false,
      comicIds: [OTHER_COMIC_ID],
    });
    const otherCountry = await shown({ countryCodes: ["US"] });
    const otherCover = await shown({ coverTypes: ["SOFTCOVER"] });

    const usedUp = await shown({ usageLimit: 1 });
    const buyer = await makeUser("offers-buyer");
    const buyerOrder = await makeOrder(buyer);
    await redemption(usedUp.id, buyer, buyerOrder.orderId, "REDEEMED");

    const perCustomer = await shown({ perCustomerLimit: 1 });
    const earlier = await makeOrder(owner);
    await redemption(perCustomer.id, owner, earlier.orderId, "REDEEMED");

    const codes = await codesOf(session.id, owner);
    expect(codes).toContain(good.code);
    for (const c of [
      inactive,
      future,
      expired,
      usd,
      otherComic,
      otherCountry,
      otherCover,
      usedUp,
      perCustomer,
    ]) {
      expect(codes).not.toContain(c.code);
    }
  });

  it("counts a fresh reservation by someone else but not a lapsed one", async () => {
    const owner = await makeUser("offers-window");
    const session = await sessionFor(owner);
    const fresh = await shown({ usageLimit: 1 });
    const lapsed = await shown({ usageLimit: 1 });
    const buyer = await makeUser("offers-window-buyer");
    const a = await makeOrder(buyer);
    const b = await makeOrder(buyer);
    await redemption(fresh.id, buyer, a.orderId, "RESERVED");
    await redemption(
      lapsed.id,
      buyer,
      b.orderId,
      "RESERVED",
      new Date(Date.now() - 2 * 60 * 60 * 1000)
    );
    const codes = await codesOf(session.id, owner);
    expect(codes).not.toContain(fresh.code);
    expect(codes).toContain(lapsed.code);
  });

  it("does not hide a coupon the caller already reserved on their own unpaid order", async () => {
    const owner = await makeUser("offers-own");
    const c = await shown({ usageLimit: 1, perCustomerLimit: 1 });
    const { sessionId, orderId } = await makeOrder(owner);
    await prisma.orderSession.update({
      where: { id: sessionId },
      data: { status: "AWAITING_PAYMENT" },
    });
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "CREATED" },
    });
    await redemption(c.id, owner, orderId, "RESERVED");
    expect(await codesOf(sessionId, owner)).toContain(c.code);

    // Another customer's session does see it as taken.
    const other = await makeUser("offers-own-other");
    const otherSession = await sessionFor(other);
    expect(await codesOf(otherSession.id, other)).not.toContain(c.code);
  });

  it("orders the caller's own first, then the bigger saving, then the code", async () => {
    const owner = await makeUser("offers-order");
    const mine = await createCoupon(
      make({ percentOff: 5, restrictedToUserId: owner }),
      ADMIN
    );
    const big = await shown({ percentOff: 30 });
    const bCode = await shown({ percentOff: 20, code: `TCK-${RUN}-ZB` });
    const aCode = await shown({ percentOff: 20, code: `TCK-${RUN}-ZA` });
    const session = await sessionFor(owner);
    expect(await codesOf(session.id, owner)).toEqual([
      mine.code,
      big.code,
      aCode.code,
      bCode.code,
    ]);
  });

  it("returns at most 10 offers", async () => {
    const owner = await makeUser("offers-cap");
    for (let i = 0; i < 12; i++) await shown({ percentOff: 10 + i });
    const session = await sessionFor(owner);
    const { offers } = await listCouponOffers(session.id, owner);
    expect(offers).toHaveLength(10);
    // The 10 biggest savings of the 12 (21%, 20%, ... 12%).
    expect(offers[0]!.discountAmount).toBe("209.79");
  });

  it("is for the session's owner only, and needs a login", async () => {
    const owner = await makeUser("offers-auth");
    const stranger = await makeUser("offers-stranger");
    const session = await sessionFor(owner);
    await expect(listCouponOffers(session.id, stranger)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(listCouponOffers(session.id, undefined)).rejects.toMatchObject(
      { code: "UNAUTHORIZED" }
    );
    await expect(
      listCouponOffers("00000000-0000-4000-8000-0000000000aa", owner)
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("answers with no offers, not an error, for a session that cannot be priced or is in the wrong state", async () => {
    await shown();
    const owner = await makeUser("offers-states");
    for (const overrides of [
      { coverType: null },
      { shippingCountry: null },
      { shippingCountry: "ZZ" },
      { status: "PAID" },
      { expiresAt: new Date(Date.now() - 1000) },
    ]) {
      const session = await sessionFor(owner, overrides);
      expect(await listCouponOffers(session.id, owner)).toEqual({
        offers: [],
      });
    }
  });

  it("never counts toward the failed-attempt limit", async () => {
    const c = await shown();
    const owner = await makeUser("offers-limiter");
    const session = await sessionFor(owner);
    for (let i = 0; i < 15; i++) await listCouponOffers(session.id, owner);
    const preview = await previewCoupon(session.id, owner, c.code);
    expect(preview.code).toBe(c.code);
  });

  it("lists a first-order coupon for a new customer and not for a returning one", async () => {
    const c = await shown({ firstOrderOnly: true });
    const fresh = await makeUser("offers-first-new");
    const freshSession = await sessionFor(fresh);
    const { offers } = await listCouponOffers(freshSession.id, fresh);
    expect(offers.find((o) => o.code === c.code)?.firstOrderOnly).toBe(true);

    const returning = await makeUser("offers-first-returning");
    await makeOrderWithStatus(returning, "DELIVERED");
    const returningSession = await sessionFor(returning);
    expect(await codesOf(returningSession.id, returning)).not.toContain(c.code);

    // Unpaid and cancelled orders do not make a customer a returning one.
    const abandoned = await makeUser("offers-first-abandoned");
    await makeOrderWithStatus(abandoned, "CANCELLED");
    const abandonedSession = await sessionFor(abandoned);
    expect(await codesOf(abandonedSession.id, abandoned)).toContain(c.code);
  });

  it("stays at a fixed number of queries however many coupons exist", async () => {
    // Counts the statements that reach the database driver (the adapter's
    // queryRaw/executeRaw), whatever the Prisma call that issued them.
    const adapter = await new PrismaNeon({
      connectionString: process.env.DATABASE_URL!,
    }).connect();
    let proto = Object.getPrototypeOf(adapter);
    while (proto && !Object.hasOwn(proto, "queryRaw")) {
      proto = Object.getPrototypeOf(proto);
    }
    await adapter.dispose();
    const spy = vi.spyOn(proto, "queryRaw");
    const queriesFor = async (sessionId: string, userId: string) => {
      spy.mockClear();
      await listCouponOffers(sessionId, userId);
      return spy.mock.calls.length;
    };

    try {
      const owner = await makeUser("offers-queries");
      const session = await sessionFor(owner);
      for (let i = 0; i < 2; i++) await shown({ percentOff: 5 + i });
      const few = await queriesFor(session.id, owner);

      // 28 more, so 30 candidates; the answer is capped and the cost is the same.
      for (let i = 0; i < 28; i++) await shown({ percentOff: 1 + i });
      const many = await queriesFor(session.id, owner);
      const { offers } = await listCouponOffers(session.id, owner);
      expect(offers).toHaveLength(10);
      expect(many).toBe(few);
      // The session, the country, the price, any preview credit, the candidates and
      // two grouped counts; never one query per coupon.
      expect(many).toBe(7);

      // A first-order candidate adds one lookup for the caller, not one per coupon.
      await shown({ firstOrderOnly: true });
      await shown({ firstOrderOnly: true });
      expect(await queriesFor(session.id, owner)).toBe(8);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("used-up coupons are switched off", () => {
  const isActive = async (id: string) =>
    (await prisma.coupon.findUniqueOrThrow({ where: { id } })).isActive;

  it("switches off a single-use coupon once its paid use is redeemed", async () => {
    const c = await createCoupon(make({ kind: "SINGLE_USE" }), ADMIN);
    const buyer = await makeUser("used-up");
    const { orderId } = await makeOrder(buyer);
    await redemption(c.id, buyer, orderId, "RESERVED");

    // Reserved, not paid: still on.
    await switchOffUsedUpCouponOfOrder(orderId);
    expect(await isActive(c.id)).toBe(true);

    await prisma.$transaction((tx) => redeemCouponInTx(tx, orderId));
    await switchOffUsedUpCouponOfOrder(orderId);
    expect(await isActive(c.id)).toBe(false);
  });

  it("keeps a coupon on until its total limit is reached, and never switches off one with no total limit", async () => {
    const two = await createCoupon(make({ usageLimit: 2 }), ADMIN);
    const unlimited = await createCoupon(make(), ADMIN);
    const a = await makeUser("limit-a");
    const b = await makeUser("limit-b");
    const oa = await makeOrder(a);
    const ob = await makeOrder(b);
    await redemption(two.id, a, oa.orderId, "REDEEMED");
    await redemption(unlimited.id, b, ob.orderId, "REDEEMED");

    await switchOffUsedUpCouponOfOrder(oa.orderId);
    await switchOffUsedUpCouponOfOrder(ob.orderId);
    expect(await isActive(two.id)).toBe(true); // 1 of 2
    expect(await isActive(unlimited.id)).toBe(true); // no total limit

    const c2 = await makeUser("limit-c");
    const oc = await makeOrder(c2);
    await redemption(two.id, c2, oc.orderId, "REDEEMED");
    await switchOffUsedUpCouponOfOrder(oc.orderId);
    expect(await isActive(two.id)).toBe(false); // 2 of 2
  });

  it("does not count an unpaid hold or a released use", async () => {
    const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
    const a = await makeUser("hold-a");
    const b = await makeUser("hold-b");
    const oa = await makeOrder(a);
    const ob = await makeOrder(b);
    await redemption(c.id, a, oa.orderId, "RESERVED");
    await redemption(c.id, b, ob.orderId, "RELEASED");
    expect(await switchOffUsedUpCoupons([c.id])).toBe(0);
    expect(await isActive(c.id)).toBe(true);
  });

  it("does nothing for an order that was paid without a coupon", async () => {
    const buyer = await makeUser("no-coupon");
    const { orderId } = await makeOrder(buyer);
    await expect(switchOffUsedUpCouponOfOrder(orderId)).resolves.toBeUndefined();
  });

  it("switches off a coupon whose paid uses went past the limit (a late payment)", async () => {
    const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
    const a = await makeUser("over-a");
    const b = await makeUser("over-b");
    const oa = await makeOrder(a);
    const ob = await makeOrder(b);
    await redemption(c.id, a, oa.orderId, "REDEEMED");
    await redemption(c.id, b, ob.orderId, "REDEEMED");
    await switchOffUsedUpCouponOfOrder(ob.orderId);
    expect(await isActive(c.id)).toBe(false);
  });

  it("the sweep retires a coupon that was used up earlier, leaves the rest, and does it only once", async () => {
    const used = await createCoupon(make({ usageLimit: 1 }), ADMIN);
    const fresh = await createCoupon(make({ usageLimit: 1 }), ADMIN);
    const off = await createCoupon(make({ usageLimit: 1, isActive: false }), ADMIN);
    const buyer = await makeUser("sweep");
    const { orderId } = await makeOrder(buyer);
    await redemption(used.id, buyer, orderId, "REDEEMED");

    expect(await sweepExpiredCoupons()).toBeGreaterThanOrEqual(1);
    expect(await isActive(used.id)).toBe(false);
    expect(await isActive(fresh.id)).toBe(true);
    expect(await isActive(off.id)).toBe(false);
    expect(await switchOffUsedUpCoupons([used.id])).toBe(0);
  });

  it("leaves a coupon on when the admin has raised its limit", async () => {
    const c = await createCoupon(make({ usageLimit: 1 }), ADMIN);
    const buyer = await makeUser("raised");
    const { orderId } = await makeOrder(buyer);
    await redemption(c.id, buyer, orderId, "REDEEMED");
    await prisma.coupon.update({ where: { id: c.id }, data: { usageLimit: 5 } });
    expect(await switchOffUsedUpCoupons([c.id])).toBe(0);
    expect(await isActive(c.id)).toBe(true);
  });

  it("an empty list of coupons switches nothing off and does not fail", async () => {
    await expect(switchOffUsedUpCoupons([])).resolves.toBe(0);
  });

  it("a payment still goes through when the switch-off fails afterwards", async () => {
    const buyer = await makeUser("wh-switch-fails");
    const { orderId } = await makeOrder(buyer);
    const rzp = `order_${MARK}_swf_${orderId.slice(0, 8)}`;
    await prisma.order.update({
      where: { id: orderId },
      data: { razorpayOrderId: rzp },
    });
    const c = await createCoupon(make({ kind: "SINGLE_USE" }), ADMIN);
    await redemption(c.id, buyer, orderId, "RESERVED");
    const body = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: `pay_${MARK}_swf_${RUN}`,
            order_id: rzp,
            amount: 99900,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const signature = createHmac("sha256", config.razorpay.razorpayWebhookSecret)
      .update(body)
      .digest("hex");

    // Only the switch-off uses a raw "execute" in this flow (apart from the savepoint of the new billing, which
    // is let through); make it fail.
    const client = prisma as unknown as {
      $executeRaw: (...args: unknown[]) => Promise<unknown>;
    };
    const realExecute = client.$executeRaw;
    client.$executeRaw = function (
      this: unknown,
      strings: TemplateStringsArray,
      ...rest: unknown[]
    ) {
      return /SAVEPOINT/.test(strings.join(""))
        ? realExecute.call(this, strings, ...rest)
        : Promise.reject(new Error("database timeout"));
    } as never;
    try {
      await expect(
        handleRazorpayWebhook(
          Buffer.from(body),
          signature,
          `evt_${MARK}_swf_${orderId.slice(0, 8)}`
        )
      ).resolves.toBeUndefined();
    } finally {
      client.$executeRaw = realExecute;
    }

    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status
    ).toBe("PAID");
    expect(
      (await prisma.couponRedemption.findUniqueOrThrow({ where: { orderId } })).status
    ).toBe("REDEEMED");
    expect(await isActive(c.id)).toBe(true); // not switched off; the sweep does it later
    expect(await sweepExpiredCoupons()).toBeGreaterThanOrEqual(1);
    expect(await isActive(c.id)).toBe(false);
  });

  it("a paid last use switches the coupon off through the payment webhook, and the bill keeps the book title", async () => {
    const buyer = await makeUser("wh-switch");
    const { orderId } = await makeOrder(buyer);
    const rzp = `order_${MARK}_sw_${orderId.slice(0, 8)}`;
    await prisma.order.update({
      where: { id: orderId },
      data: { razorpayOrderId: rzp },
    });
    const c = await createCoupon(make({ kind: "SINGLE_USE" }), ADMIN);
    await redemption(c.id, buyer, orderId, "RESERVED");
    const body = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: `pay_${MARK}_sw_${RUN}`,
            order_id: rzp,
            amount: 99900,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const signature = createHmac("sha256", config.razorpay.razorpayWebhookSecret)
      .update(body)
      .digest("hex");

    await handleRazorpayWebhook(
      Buffer.from(body),
      signature,
      `evt_${MARK}_sw_${orderId.slice(0, 8)}`
    );

    const order = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        status: true,
        billNumber: true,
        billBookTitle: true,
        orderSession: { select: { comic: { select: { title: true } } } },
      },
    });
    expect(order.status).toBe("PAID");
    expect(order.billNumber).not.toBeNull();
    expect(order.billBookTitle).toBe(order.orderSession.comic.title);
    expect(
      (await prisma.couponRedemption.findUniqueOrThrow({ where: { orderId } })).status
    ).toBe("REDEEMED");
    expect(await isActive(c.id)).toBe(false);

    // The same payment delivered again changes nothing: one bill number, same title.
    await handleRazorpayWebhook(
      Buffer.from(body),
      signature,
      `evt_${MARK}_sw_again_${orderId.slice(0, 8)}`
    );
    const again = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { billNumber: true, billBookTitle: true },
    });
    expect(again).toEqual({
      billNumber: order.billNumber,
      billBookTitle: order.billBookTitle,
    });
  });
});

describe("the bill keeps the book title it was issued with", () => {
  it("saves the title with the bill number, and a later rename does not change it", async () => {
    const buyer = await makeUser("bill-title");
    const { orderId } = await makeOrder(buyer);
    const before = await prisma.comic.findUniqueOrThrow({
      where: { id: COMIC_ID },
      select: { title: true },
    });

    await prisma.$transaction((tx) => assignBillNumber(tx, orderId, new Date()));
    try {
      await prisma.comic.update({
        where: { id: COMIC_ID },
        data: { title: `${before.title} (renamed)` },
      });
      const order = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { billBookTitle: true },
      });
      expect(order.billBookTitle).toBe(before.title);
    } finally {
      await prisma.comic.update({
        where: { id: COMIC_ID },
        data: { title: before.title },
      });
    }
  });

  it("the migration's backfill fills only billed orders that have no title, and is safe to run again", async () => {
    const dir = readdirSync(join(process.cwd(), "prisma/migrations")).find((d) =>
      d.endsWith("_add_bill_book_title")
    );
    if (!dir) throw new Error("migration directory not found");
    const sql = readFileSync(
      join(process.cwd(), "prisma/migrations", dir, "migration.sql"),
      "utf8"
    );
    const start = sql.indexOf('UPDATE "orders"');
    if (start < 0) throw new Error("backfill statement not found");
    const backfill = sql.slice(start);

    const u = await makeUser("backfill");
    const billed = await makeOrder(u);
    const unbilled = await makeOrder(await makeUser("backfill-2"));
    const frozen = await makeOrder(await makeUser("backfill-3"));
    await prisma.order.update({
      where: { id: billed.orderId },
      data: { billNumber: `BOS-VT-${RUN}-1`, billIssuedAt: new Date() },
    });
    await prisma.order.update({
      where: { id: frozen.orderId },
      data: {
        billNumber: `BOS-VT-${RUN}-2`,
        billIssuedAt: new Date(),
        billBookTitle: "Title at billing",
      },
    });

    await prisma.$executeRawUnsafe(backfill);
    await prisma.$executeRawUnsafe(backfill);

    const comic = await prisma.comic.findUniqueOrThrow({
      where: { id: COMIC_ID },
      select: { title: true },
    });
    const title = async (id: string) =>
      (await prisma.order.findUniqueOrThrow({ where: { id } })).billBookTitle;
    expect(await title(billed.orderId)).toBe(comic.title);
    expect(await title(unbilled.orderId)).toBeNull();
    expect(await title(frozen.orderId)).toBe("Title at billing");
  });
});

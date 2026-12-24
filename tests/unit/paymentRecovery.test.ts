// The payment recovery sweep with pretend Razorpay, Redis, queue and database. The payment code it calls
// (applyCapturedPayment) is covered by its own tests; here it is a spy that moves the pretend order on.
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  fetchPayments: vi.fn(),
  apply: vi.fn(),
  applyPreview: vi.fn(),
  readyCheck: vi.fn(),
  notifyReady: vi.fn(async () => undefined),
  emitReady: vi.fn(),
  getJob: vi.fn(),
  addJob: vi.fn(),
  redisSet: vi.fn(),
  redisDel: vi.fn(),
  orderFindMany: vi.fn(),
  orderFindUnique: vi.fn(),
  sessionFindMany: vi.fn(),
  sessionFindUnique: vi.fn(),
  previewFindMany: vi.fn(),
  previewFindUnique: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    order: { findMany: m.orderFindMany, findUnique: m.orderFindUnique },
    orderSession: { findMany: m.sessionFindMany, findUnique: m.sessionFindUnique },
    paidPreview: { findMany: m.previewFindMany, findUnique: m.previewFindUnique },
  },
}));
vi.mock("../../src/lib/razorpay.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/razorpay.js")>("../../src/lib/razorpay.js");
  return { ...actual, razorpay: { orders: { fetchPayments: m.fetchPayments } } };
});
vi.mock("../../src/config/env.js", () => ({
  config: { razorpay: { razorpayKeyId: "rzp_test_fake", razorpayKeySecret: "fake" } },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: { set: m.redisSet, del: m.redisDel } }));
vi.mock("../../src/jobs/queues.js", () => ({
  pdfCompilationQueue: { getJob: m.getJob, add: m.addJob },
}));
vi.mock("../../src/websocket/event.js", () => ({ emitSessionPaidReady: m.emitReady }));
vi.mock("../../src/services/notification.service.js", () => ({ notifyBookReady: m.notifyReady }));
vi.mock("../../src/services/session.service.js", () => ({ maybeMarkPaidReady: m.readyCheck }));
vi.mock("../../src/services/webhook.service.js", () => ({ applyCapturedPayment: m.apply }));
vi.mock("../../src/services/paidPreview.service.js", () => ({ applyCapturedAtRazorpay: m.applyPreview }));

import { logger } from "../../src/lib/logger.js";
import { sweepPaymentRecovery } from "../../src/services/paymentRecovery.service.js";

const NOW = new Date("2026-12-22T12:00:00Z");
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);
const amount = { toNumber: () => 499 };

const unpaid = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  orderSessionId: "s1",
  razorpayOrderId: "order_1",
  amount,
  currency: "INR",
  status: "CREATED",
  createdAt: minutesAgo(60),
  orderSession: { id: "s1", status: "AWAITING_PAYMENT" },
  ...over,
});
const captured = (over: Record<string, unknown> = {}) => ({
  id: "pay_1",
  status: "captured",
  order_id: "order_1",
  amount: 49900,
  currency: "INR",
  amount_refunded: 0,
  created_at: 1_790_000_000,
  ...over,
});

// A pretend Redis: SET NX with the keys remembered for the test.
let keys: Set<string>;
let orderStatus: string;

beforeEach(() => {
  vi.clearAllMocks();
  keys = new Set();
  orderStatus = "CREATED";
  m.redisSet.mockImplementation(async (key: string) => {
    if (keys.has(key)) return null;
    keys.add(key);
    return "OK";
  });
  m.redisDel.mockImplementation(async (key: string) => (keys.delete(key) ? 1 : 0));
  m.orderFindMany.mockReset().mockResolvedValue([]);
  m.sessionFindMany.mockReset().mockResolvedValue([]);
  m.previewFindMany.mockReset().mockResolvedValue([]);
  m.orderFindUnique.mockImplementation(async () => ({ status: orderStatus }));
  m.sessionFindUnique.mockResolvedValue({ status: "GENERATING_PAID" });
  m.previewFindUnique.mockResolvedValue({ status: "PAID" });
  m.apply.mockImplementation(async () => {
    orderStatus = "PAID";
  });
  m.getJob.mockResolvedValue(undefined);
  m.addJob.mockResolvedValue(undefined);
  m.readyCheck.mockResolvedValue("not-done");
});

/** Only the unpaid-order query returns rows for the first call (the unpaid step); other order queries are empty. */
function unpaidOrders(rows: unknown[]) {
  m.orderFindMany.mockImplementation(async (q: { where: { status: string } }) =>
    q.where.status === "CREATED" ? rows : []
  );
}

describe("unpaid orders", () => {
  it("applies a captured payment once, with the payment id and Razorpay's time", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockResolvedValue({ items: [captured()] });
    expect(await sweepPaymentRecovery(NOW)).toBe(1);
    expect(m.fetchPayments).toHaveBeenCalledWith("order_1");
    expect(m.apply).toHaveBeenCalledTimes(1);
    const args = m.apply.mock.calls[0]!;
    expect(args[1]).toBe("order_1");
    expect(args[2]).toBe("pay_1");
    expect(args[3]).toBeNull();
    expect(args[4]).toEqual(new Date(1_790_000_000 * 1000));
  });

  it("a second run right after asks nobody and changes nothing", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockResolvedValue({ items: [captured()] });
    await sweepPaymentRecovery(NOW);
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.fetchPayments).toHaveBeenCalledTimes(1);
    expect(m.apply).toHaveBeenCalledTimes(1);
  });

  it("two runs at once apply the payment through one claim", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockResolvedValue({ items: [captured()] });
    await Promise.all([sweepPaymentRecovery(NOW), sweepPaymentRecovery(NOW)]);
    expect(m.apply).toHaveBeenCalledTimes(1);
  });

  it("when the webhook got there first the sweep leaves the order as it is", async () => {
    // The row was read as unpaid, but the webhook paid it before the sweep applied: the guarded
    // update inside applyCapturedPayment finds it paid and does nothing more (covered by its own tests).
    unpaidOrders([unpaid()]);
    orderStatus = "PAID";
    m.fetchPayments.mockResolvedValue({ items: [captured()] });
    m.apply.mockResolvedValue(undefined);
    await sweepPaymentRecovery(NOW);
    expect(m.apply).toHaveBeenCalledTimes(1);
  });

  it("leaves an order with no captured payment untouched", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockResolvedValue({ items: [captured({ status: "failed" }), captured({ status: "authorized" })] });
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.apply).not.toHaveBeenCalled();
  });

  it("never applies a payment of another amount, currency or one that was refunded", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockResolvedValue({
      items: [captured({ amount: 100 }), captured({ id: "p2", currency: "USD" }), captured({ id: "p3", amount_refunded: 100 })],
    });
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.apply).not.toHaveBeenCalled();
  });

  it("ignores a payment that belongs to another Razorpay order", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockResolvedValue({ items: [captured({ order_id: "order_other" })] });
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.apply).not.toHaveBeenCalled();
  });

  it("an error from Razorpay changes nothing and the sweep still finishes", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockRejectedValue(new Error("Razorpay is down"));
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.apply).not.toHaveBeenCalled();
  });

  it("stops asking Razorpay after three failures in a row", async () => {
    unpaidOrders([1, 2, 3, 4, 5].map((n) => unpaid({ id: `o${n}`, razorpayOrderId: `order_${n}` })));
    m.fetchPayments.mockRejectedValue(new Error("Razorpay is down"));
    await sweepPaymentRecovery(NOW);
    expect(m.fetchPayments).toHaveBeenCalledTimes(3);
    expect(m.apply).not.toHaveBeenCalled();
  });

  it("asks about 20 orders at most in one run", async () => {
    unpaidOrders(Array.from({ length: 30 }, (_, n) => unpaid({ id: `o${n}`, razorpayOrderId: `order_${n}` })));
    m.fetchPayments.mockResolvedValue({ items: [] });
    await sweepPaymentRecovery(NOW);
    expect(m.fetchPayments).toHaveBeenCalledTimes(20);
  });

  it("asks the database only for orders between 15 minutes and 7 days old, unpaid, not cancelled, not samples", async () => {
    unpaidOrders([]);
    await sweepPaymentRecovery(NOW);
    const where = m.orderFindMany.mock.calls.find((c) => c[0].where.status === "CREATED")![0].where;
    expect(where.createdAt.lt).toEqual(minutesAgo(15));
    expect(where.createdAt.gt).toEqual(new Date(NOW.getTime() - 7 * 24 * 3_600_000));
    expect(where.cancelRequestedAt).toBeNull();
    expect(where.razorpayOrderId).toEqual({ not: null });
    expect(where.orderSession).toEqual({ isSample: false });
  });

  it("does nothing at Razorpay when Redis cannot be reached, and the other steps still run", async () => {
    unpaidOrders([unpaid()]);
    m.redisSet.mockRejectedValue(new Error("Redis did not answer in time"));
    m.fetchPayments.mockResolvedValue({ items: [captured()] });
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.fetchPayments).not.toHaveBeenCalled();
    expect(m.sessionFindMany).toHaveBeenCalled();
  });

  it("asks about a young order again sooner than an old one", async () => {
    unpaidOrders([unpaid({ createdAt: minutesAgo(60) }), unpaid({ id: "o2", razorpayOrderId: "order_2", createdAt: minutesAgo(3 * 24 * 60) })]);
    m.fetchPayments.mockResolvedValue({ items: [] });
    await sweepPaymentRecovery(NOW);
    const ttls = m.redisSet.mock.calls.map((c) => c[3]);
    expect(ttls).toEqual([10 * 60_000, 6 * 3_600_000]);
  });
});

describe("log, claim and retry rules", () => {
  it("warns once per mismatched order with internal ids only", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockResolvedValue({ items: [captured({ amount: 100 })] });
    await sweepPaymentRecovery(NOW);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0]![0]).toEqual({ orderId: "o1", razorpayPaymentId: "pay_1" });
  });

  it("a Redis failure on one order skips only that order and the preview loop still runs", async () => {
    unpaidOrders([unpaid(), unpaid({ id: "o2", razorpayOrderId: "order_2" })]);
    m.previewFindMany.mockResolvedValue([{ id: "pp1", createdAt: minutesAgo(60) }]);
    m.redisSet.mockRejectedValueOnce(new Error("Redis did not answer in time")).mockImplementation(async (key: string) => {
      keys.add(key);
      return "OK";
    });
    m.fetchPayments.mockResolvedValue({ items: [captured({ order_id: "order_2" })] });
    m.applyPreview.mockResolvedValue(true);
    await sweepPaymentRecovery(NOW);
    expect(m.fetchPayments).toHaveBeenCalledTimes(1);
    expect(m.fetchPayments).toHaveBeenCalledWith("order_2");
    expect(m.applyPreview).toHaveBeenCalledTimes(1);
  });

  it("a failed Razorpay lookup gives its claim back, so the next run asks again", async () => {
    unpaidOrders([unpaid()]);
    m.fetchPayments.mockRejectedValueOnce(new Error("timeout")).mockResolvedValue({ items: [captured()] });
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.redisDel).toHaveBeenCalledTimes(1);
    expect(await sweepPaymentRecovery(NOW)).toBe(1);
  });

  it("a failed repair gives its claim back, and a skipped (already claimed) item is not released", async () => {
    m.sessionFindMany.mockImplementation(async (q: { where: { status: string } }) =>
      q.where.status === "CONFIRMED" ? [{ id: "s7" }] : []
    );
    m.addJob.mockRejectedValueOnce(new Error("queue down"));
    await sweepPaymentRecovery(NOW);
    expect(m.redisDel).toHaveBeenCalledTimes(1);
    expect(await sweepPaymentRecovery(NOW)).toBe(1);
    m.redisDel.mockClear();
    await sweepPaymentRecovery(NOW);
    expect(m.redisDel).not.toHaveBeenCalled();
  });
});

describe("preview purchases", () => {
  it("confirms a pending purchase that was paid", async () => {
    m.previewFindMany.mockResolvedValue([{ id: "pp1", createdAt: minutesAgo(60) }]);
    m.applyPreview.mockResolvedValue(true);
    expect(await sweepPaymentRecovery(NOW)).toBe(1);
    expect(m.applyPreview).toHaveBeenCalledTimes(1);
    expect(m.previewFindMany.mock.calls[0]![0].where.status).toBe("PENDING");
  });

  it("leaves a purchase that is still unpaid, and one when Razorpay errors", async () => {
    m.previewFindMany.mockResolvedValue([
      { id: "pp1", createdAt: minutesAgo(60) },
      { id: "pp2", createdAt: minutesAgo(61) },
    ]);
    m.previewFindUnique.mockResolvedValue({ status: "PENDING" });
    m.applyPreview.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("gateway"));
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
  });
});

describe("paid orders whose book was never queued", () => {
  const paid = { id: "o9", orderSessionId: "s9", razorpayOrderId: "order_9", razorpayPaymentId: "pay_9", orderSession: { id: "s9", status: "PAID" } };
  const paidOrders = () =>
    m.orderFindMany.mockImplementation(async (q: { where: { status: string } }) => (q.where.status === "PAID" ? [paid] : []));

  it("runs the paid steps again with the recorded payment and no webhook row", async () => {
    paidOrders();
    m.sessionFindUnique.mockResolvedValue({ status: "GENERATING_PAID" });
    expect(await sweepPaymentRecovery(NOW)).toBe(1);
    expect(m.apply).toHaveBeenCalledWith(paid, "order_9", "pay_9", null);
    expect(m.fetchPayments).not.toHaveBeenCalled();
  });

  it("is not counted when the session is still not started, and an error is swallowed", async () => {
    paidOrders();
    m.sessionFindUnique.mockResolvedValue({ status: "PAID" });
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    keys.clear();
    m.apply.mockRejectedValue(new Error("queue down"));
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
  });

  it("looks only at paid, uncancelled orders with their payment recorded, not yet in generation, older than 15 minutes, not after a deletion", async () => {
    paidOrders();
    await sweepPaymentRecovery(NOW);
    const where = m.orderFindMany.mock.calls.find((c) => c[0].where.status === "PAID")![0].where;
    expect(where.updatedAt.lt).toEqual(minutesAgo(15));
    expect(where.cancelRequestedAt).toBeNull();
    expect(where.paidAfterDeletionAt).toBeNull();
    expect(where.razorpayPaymentId).toEqual({ not: null });
    expect(where.orderSession.status).toEqual({ in: ["PAID", "AWAITING_PAYMENT"] });
  });

  it("does not run the same order again within the half hour", async () => {
    paidOrders();
    await sweepPaymentRecovery(NOW);
    await sweepPaymentRecovery(NOW);
    expect(m.apply).toHaveBeenCalledTimes(1);
  });
});

describe("books whose pages all finished", () => {
  it("marks the book ready and tells the customer once", async () => {
    m.sessionFindMany.mockImplementation(async (q: { where: { status: string } }) =>
      q.where.status === "GENERATING_PAID" ? [{ id: "s5" }] : []
    );
    m.readyCheck.mockResolvedValue("ready");
    expect(await sweepPaymentRecovery(NOW)).toBe(1);
    expect(m.emitReady).toHaveBeenCalledWith("s5");
    expect(m.notifyReady).toHaveBeenCalledTimes(1);
  });

  it("also looks at a book made again after a photo change, whose order stays GENERATED, and only then", async () => {
    let asked: { where: Record<string, unknown> } | undefined;
    m.sessionFindMany.mockImplementation(async (q: { where: { status: string } }) => {
      if (q.where.status === "GENERATING_PAID") asked = q as unknown as typeof asked;
      return [];
    });
    await sweepPaymentRecovery(NOW);
    expect(asked?.where.OR).toEqual([
      { order: { is: { status: "PAID", cancelRequestedAt: null } } },
      { photoChangesUsed: { gt: 0 }, order: { is: { status: "GENERATED", cancelRequestedAt: null } } },
    ]);
    // The old single condition is gone from the top level: the two lines above are the whole rule.
    expect(asked?.where.order).toBeUndefined();
  });

  it("does nothing while a page is still being made", async () => {
    m.sessionFindMany.mockImplementation(async (q: { where: { status: string } }) =>
      q.where.status === "GENERATING_PAID" ? [{ id: "s5" }] : []
    );
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.emitReady).not.toHaveBeenCalled();
    expect(m.notifyReady).not.toHaveBeenCalled();
  });
});

describe("orders sent to print without a print job", () => {
  const confirmed = () =>
    m.sessionFindMany.mockImplementation(async (q: { where: { status: string } }) =>
      q.where.status === "CONFIRMED" ? [{ id: "s7" }] : []
    );

  it("queues the print file under the session id when no job exists", async () => {
    confirmed();
    expect(await sweepPaymentRecovery(NOW)).toBe(1);
    expect(m.addJob).toHaveBeenCalledWith("compile-pdf", { orderSessionId: "s7" }, { jobId: "s7" });
  });

  it("leaves a session whose job exists in any state (waiting, running, done or failed)", async () => {
    confirmed();
    m.getJob.mockResolvedValue({ id: "s7" });
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
    expect(m.addJob).not.toHaveBeenCalled();
  });

  it("does not count a queue failure", async () => {
    confirmed();
    m.addJob.mockRejectedValue(new Error("Redis did not answer in time"));
    expect(await sweepPaymentRecovery(NOW)).toBe(0);
  });

  it("only looks at sessions older than 30 minutes with files still there", async () => {
    confirmed();
    await sweepPaymentRecovery(NOW);
    const where = m.sessionFindMany.mock.calls.find((c) => c[0].where.status === "CONFIRMED")![0].where;
    expect(where.updatedAt.lt).toEqual(minutesAgo(30));
    expect(where.filesDeletedAt).toBeNull();
    expect(where.order).toEqual({ is: { status: "CONFIRMED", cancelRequestedAt: null } });
  });
});

describe("a failing step", () => {
  it("does not stop the later steps", async () => {
    m.orderFindMany.mockRejectedValue(new Error("database"));
    m.sessionFindMany.mockImplementation(async (q: { where: { status: string } }) =>
      q.where.status === "CONFIRMED" ? [{ id: "s7" }] : []
    );
    expect(await sweepPaymentRecovery(NOW)).toBe(1);
  });
});

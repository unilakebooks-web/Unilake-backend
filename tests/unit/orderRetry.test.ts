// Retry of a failed print file (the old failed job has to be removed or the queue ignores
// the new one) and running a paid order's missed steps again, with the database, queue and
// payment function mocked.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  order: { findUnique: vi.fn() },
  orderSession: { updateMany: vi.fn() },
}));
const queueMock = vi.hoisted(() => ({ getJob: vi.fn(), add: vi.fn() }));
const paymentMock = vi.hoisted(() => ({ applyCapturedPayment: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/jobs/queues.js", () => ({
  pdfCompilationQueue: queueMock,
}));
vi.mock("../../src/services/webhook.service.js", () => paymentMock);
const readyMock = vi.hoisted(() => ({
  maybeMarkPaidReady: vi.fn(),
  notifyBookReady: vi.fn(async () => undefined),
  emitSessionPaidReady: vi.fn(),
}));
vi.mock("../../src/services/session.service.js", () => readyMock);
vi.mock("../../src/services/notification.service.js", () => readyMock);
vi.mock("../../src/websocket/event.js", () => readyMock);

import {
  rerunPaidStepsForOrder,
  retryPdfForOrder,
} from "../../src/services/orderRetry.service.js";
import { canRetryPdf } from "../../src/utils/canRetryPdf.js";
import { ConflictError, NotFoundError } from "../../src/utils/errors.js";

const failed = {
  id: "o1",
  status: "CONFIRMED",
  orderSessionId: "s1",
  orderSession: {
    status: "PDF_FAILED",
    filesDeletedAt: null,
    updatedAt: new Date("2026-05-01T10:00:00Z"),
  },
};

/** A session in another state, last written `minutes` ago. */
const stale = (status: string, minutes = 60) => ({
  ...failed,
  orderSession: {
    status,
    filesDeletedAt: null,
    updatedAt: new Date(Date.now() - minutes * 60_000),
  },
});

const job = (state: string, remove = vi.fn(async () => undefined)) => ({
  getState: vi.fn(async () => state),
  remove,
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.order.findUnique.mockResolvedValue(failed);
  prismaMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
  queueMock.getJob.mockResolvedValue(undefined);
  queueMock.add.mockResolvedValue({});
});

describe("canRetryPdf", () => {
  it("needs a failed print file, existing pages and an order that is not cancelled", () => {
    expect(canRetryPdf(failed)).toBe(true);
    expect(canRetryPdf({ ...failed, status: "CANCELLED" })).toBe(false);
    expect(canRetryPdf(stale("SHIPMENT_FAILED"))).toBe(false);
    expect(canRetryPdf(stale("SHIPMENT_QUEUED"))).toBe(false);
    expect(
      canRetryPdf({
        ...failed,
        orderSession: { ...failed.orderSession, filesDeletedAt: new Date() },
      })
    ).toBe(false);
  });

  it.each(["CONFIRMED", "COMPILING_PDF"])(
    "allows a print stalled at %s only after half an hour",
    (status) => {
      expect(canRetryPdf(stale(status))).toBe(true);
      expect(canRetryPdf(stale(status, 5))).toBe(false);
    }
  );
});

describe("retryPdfForOrder", () => {
  it("removes the kept failed job first, then queues it under the same id", async () => {
    const calls: string[] = [];
    queueMock.getJob.mockResolvedValue(
      job(
        "failed",
        vi.fn(async () => void calls.push("remove"))
      )
    );
    queueMock.add.mockImplementation(async () => calls.push("add"));

    await expect(retryPdfForOrder("o1")).resolves.toEqual({ orderId: "o1" });
    expect(calls).toEqual(["remove", "add"]);
    expect(prismaMock.orderSession.updateMany).toHaveBeenCalledWith({
      where: {
        id: "s1",
        status: "PDF_FAILED",
        updatedAt: failed.orderSession.updatedAt,
      },
      data: { status: "CONFIRMED" },
    });
    expect(queueMock.add).toHaveBeenCalledWith(
      "compile-pdf",
      { orderSessionId: "s1" },
      { jobId: "s1" }
    );
  });

  it("queues it when no old job is left", async () => {
    await retryPdfForOrder("o1");
    expect(queueMock.add).toHaveBeenCalledTimes(1);
  });

  it("queues nothing when another click got there first", async () => {
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
    await expect(retryPdfForOrder("o1")).rejects.toBeInstanceOf(ConflictError);
    expect(queueMock.add).not.toHaveBeenCalled();
  });

  it("retries a stalled print whose kept job had failed", async () => {
    prismaMock.order.findUnique.mockResolvedValue(stale("COMPILING_PDF"));
    const kept = job("failed");
    queueMock.getJob.mockResolvedValue(kept);
    await retryPdfForOrder("o1");
    expect(kept.remove).toHaveBeenCalled();
    expect(queueMock.add).toHaveBeenCalledTimes(1);
  });

  it.each(["active", "waiting", "delayed"])(
    "leaves a job that is still %s alone",
    async (state) => {
      prismaMock.order.findUnique.mockResolvedValue(stale("CONFIRMED"));
      const kept = job(state);
      queueMock.getJob.mockResolvedValue(kept);
      await expect(retryPdfForOrder("o1")).rejects.toBeInstanceOf(
        ConflictError
      );
      expect(kept.remove).not.toHaveBeenCalled();
      expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    }
  );

  it("changes nothing when the queue does not answer the first question", async () => {
    vi.useFakeTimers();
    queueMock.getJob.mockReturnValue(new Promise(() => {}));
    const result = expect(retryPdfForOrder("o1")).rejects.toThrow(
      /not reachable/
    );
    await vi.advanceTimersByTimeAsync(6000);
    await result;
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("puts the failed state back when the add hangs", async () => {
    vi.useFakeTimers();
    queueMock.add.mockReturnValue(new Promise(() => {}));
    const result = expect(retryPdfForOrder("o1")).rejects.toMatchObject({
      statusCode: 503,
      code: "QUEUE_UNAVAILABLE",
    });
    await vi.advanceTimersByTimeAsync(6000);
    await result;
    expect(prismaMock.orderSession.updateMany).toHaveBeenLastCalledWith({
      where: { id: "s1", status: "CONFIRMED" },
      data: { status: "PDF_FAILED" },
    });
    vi.useRealTimers();
  });

  it("refuses any other state and an unknown order", async () => {
    prismaMock.order.findUnique.mockResolvedValue({
      ...failed,
      orderSession: { ...failed.orderSession, status: "COMPLETED" },
    });
    await expect(retryPdfForOrder("o1")).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();

    prismaMock.order.findUnique.mockResolvedValue(null);
    await expect(retryPdfForOrder("o1")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("puts the failed state back when the queue cannot be reached", async () => {
    queueMock.add.mockRejectedValue(new Error("redis down"));
    await expect(retryPdfForOrder("o1")).rejects.toThrow("redis down");
    expect(prismaMock.orderSession.updateMany).toHaveBeenLastCalledWith({
      where: { id: "s1", status: "CONFIRMED" },
      data: { status: "PDF_FAILED" },
    });
  });
});

describe("rerunPaidStepsForOrder", () => {
  const paid = {
    id: "o1",
    status: "PAID",
    paidAfterDeletionAt: null,
    razorpayOrderId: "order_1",
    razorpayPaymentId: "pay_1",
    orderSessionId: "s1",
    orderSession: { id: "s1", status: "PAID" },
  };

  it.each(["PAID", "AWAITING_PAYMENT"])(
    "calls the payment function with the stored ids and no webhook row (session %s)",
    async (status) => {
      const order = { ...paid, orderSession: { id: "s1", status } };
      prismaMock.order.findUnique.mockResolvedValue(order);
      await rerunPaidStepsForOrder("o1");
      expect(paymentMock.applyCapturedPayment).toHaveBeenCalledWith(
        order,
        "order_1",
        "pay_1",
        null
      );
    }
  );

  it.each([
    ["ready", 1],
    ["not-done", 0],
  ])(
    "finishes a book that had nothing left to queue (%s)",
    async (result, emails) => {
      prismaMock.order.findUnique.mockResolvedValue(paid);
      readyMock.maybeMarkPaidReady.mockResolvedValue(result);
      await rerunPaidStepsForOrder("o1");
      expect(readyMock.maybeMarkPaidReady).toHaveBeenCalledWith("s1");
      expect(readyMock.notifyBookReady).toHaveBeenCalledTimes(emails);
      expect(readyMock.emitSessionPaidReady).toHaveBeenCalledTimes(emails);
    }
  );

  it.each([
    ["unpaid", { status: "CREATED" }],
    ["cancelled", { status: "CANCELLED" }],
    ["paid after deletion", { paidAfterDeletionAt: new Date() }],
    ["already generating", { orderSession: { status: "GENERATING_PAID" } }],
    ["no payment id", { razorpayPaymentId: null }],
  ])("refuses an order that is %s", async (_name, over) => {
    prismaMock.order.findUnique.mockResolvedValue({ ...paid, ...over });
    await expect(rerunPaidStepsForOrder("o1")).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(paymentMock.applyCapturedPayment).not.toHaveBeenCalled();
  });
});

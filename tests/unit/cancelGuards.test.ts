// Late jobs, repeated payment messages and customer actions must do nothing for an order that
// is cancelled or being cancelled; and the webhook's handling of refund messages.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  order: { findUnique: vi.fn() },
  webhookEvent: {
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(async () => undefined),
  },
  $transaction: vi.fn(),
}));
const queueMock = vi.hoisted(() => ({
  add: vi.fn(),
  addBulk: vi.fn(),
  getJob: vi.fn(),
}));
const courierMock = vi.hoisted(() => ({
  createOrder: vi.fn(),
  cancelOrder: vi.fn(),
}));
const eventsMock = vi.hoisted(() => ({
  handleRefundEvent: vi.fn(async () => undefined),
  handleDisputeEvent: vi.fn(async () => undefined),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: queueMock,
  pdfCompilationQueue: queueMock,
  shiprocketQueue: queueMock,
}));
vi.mock("../../src/lib/shiprocket.js", () => courierMock);
vi.mock("../../src/lib/razorpay.js", () => ({
  verifyWebhookSignature: () => true,
  toSmallestUnit: (n: number) => n * 100,
  currencyExponent: () => 2,
  razorpay: {},
}));
vi.mock("../../src/services/refundEvents.service.js", () => eventsMock);

import { createShipmentForSession } from "../../src/services/shiprocket.service.js";
import {
  compilePdfForSession,
  regeneratePage,
  sendToPrint,
} from "../../src/services/session.service.js";
import {
  applyCapturedPayment,
  handleRazorpayWebhook,
} from "../../src/services/webhook.service.js";

const claimed = {
  id: "o1",
  status: "CONFIRMED",
  cancelRequestedAt: new Date(),
};
const cancelled = {
  id: "o1",
  status: "CANCELLED",
  cancelRequestedAt: new Date(),
};

const session = (order: object, status = "SHIPMENT_QUEUED") => ({
  id: "s1",
  userId: "u1",
  status,
  order,
  comic: { id: "c1", title: "T" },
  _count: { sessionPages: 1 },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe.each([
  ["being cancelled", claimed],
  ["cancelled", cancelled],
])("an order that is %s", (_name, order) => {
  beforeEach(() => {
    prismaMock.orderSession.findUnique.mockResolvedValue(session(order));
  });

  it("gets no courier booking", async () => {
    await expect(createShipmentForSession("s1")).resolves.toEqual({
      skipped: true,
    });
    expect(courierMock.createOrder).not.toHaveBeenCalled();
  });

  it("gets no print file", async () => {
    await compilePdfForSession("s1");
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    expect(queueMock.add).not.toHaveBeenCalled();
  });

  it("cannot be sent to print or have pages remade", async () => {
    await expect(sendToPrint("s1", "u1", { selections: [] })).rejects.toThrow(
      "cancelled"
    );
    await expect(regeneratePage("s1", 1)).rejects.toThrow("cancelled");
    expect(queueMock.add).not.toHaveBeenCalled();
  });

  it("gets no paid pages from a repeated payment", async () => {
    const tx = {
      order: {
        updateMany: vi.fn(async () => ({ count: 0 })),
        findUnique: vi.fn(async () => order),
      },
      orderSession: {
        updateMany: vi.fn(),
        findUnique: vi.fn(async () => null),
      },
    };
    prismaMock.$transaction.mockImplementation(
      async (work: (t: unknown) => unknown) => work(tx)
    );
    await applyCapturedPayment(
      {
        ...order,
        orderSessionId: "s1",
        orderSession: { status: "PAID" },
      } as never,
      "order_1",
      "pay_1",
      null
    );
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    expect(queueMock.addBulk).not.toHaveBeenCalled();
  });
});

describe("refund messages from Razorpay", () => {
  const body = (event: string, key: string, id: string) =>
    Buffer.from(
      JSON.stringify({
        event,
        payload: {
          [key]: { entity: { id, payment_id: "pay_1" } },
          payment: { entity: { id: "pay_1" } },
        },
      })
    );

  it("two refunds of one payment are two events even without an event header", async () => {
    await handleRazorpayWebhook(
      body("refund.created", "refund", "rfnd_1"),
      "sig",
      undefined
    );
    await handleRazorpayWebhook(
      body("refund.created", "refund", "rfnd_2"),
      "sig",
      undefined
    );
    const ids = prismaMock.webhookEvent.create.mock.calls.map(
      (c) => c[0].data.eventId
    );
    expect(ids).toEqual(["refund.created:rfnd_1", "refund.created:rfnd_2"]);
    expect(eventsMock.handleRefundEvent).toHaveBeenCalledTimes(2);
  });

  it("dispute events reach the dispute handler", async () => {
    await handleRazorpayWebhook(
      body("payment.dispute.lost", "dispute", "disp_1"),
      "sig",
      "e1"
    );
    expect(eventsMock.handleDisputeEvent).toHaveBeenCalledTimes(1);
  });

  it("a failed handling removes the event row, so the retry is processed", async () => {
    eventsMock.handleRefundEvent.mockRejectedValueOnce(
      new Error("database away")
    );
    await expect(
      handleRazorpayWebhook(
        body("refund.processed", "refund", "rfnd_1"),
        "sig",
        "e2"
      )
    ).rejects.toThrow("database away");
    expect(prismaMock.webhookEvent.delete).toHaveBeenCalledWith({
      where: { eventId: "e2" },
    });
  });
});

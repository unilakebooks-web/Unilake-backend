// The courier-failure paths of the shipping service and the overview count, with the
// database and the courier client mocked: Retry Shiprocket refuses a parcel the courier
// cancelled or returned (and still works for a booking that failed), Refresh tracking
// catches a return whose webhook never arrived, and the overview splits the failed count.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  paidPreview: {
    groupBy: vi.fn(async () => []),
    aggregate: vi.fn(async () => ({ _sum: { fee: null }, _min: { expiresAt: null } })),
    findMany: vi.fn(async () => []),
  },
  order: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
    fields: { amount: "amount" },
  },
  orderRefund: { groupBy: vi.fn(async () => []) },
  orderSession: { update: vi.fn() },
  feedback: { count: vi.fn() },
  contactEnquiry: { count: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
}));
const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
const courierMock = vi.hoisted(() => ({
  trackByAwb: vi.fn(),
  createOrder: vi.fn(),
  updateOrder: vi.fn(),
  assignAwb: vi.fn(),
  generatePickup: vi.fn(),
  generateLabel: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({ logger: loggerMock }));
vi.mock("../../src/lib/shiprocket.js", () => courierMock);
// The stuck-order counts have their own test.
vi.mock("../../src/services/orderAttention.service.js", () => ({
  countOrdersNeedingAttention: vi.fn(async () => ({ pdfFailed: 1 })),
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyAwbGenerated: vi.fn(),
  notifyOrderDelivered: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/orderAddress.service.js", () => ({
  assertAddressSyncedForAwb: vi.fn(),
  assertNoAddressChangeSince: vi.fn(),
  closeAddressChangesAfterAwb: vi.fn(),
  getLatestAddressSeq: vi.fn(),
}));

import {
  processShiprocketStatusUpdate,
  refreshTrackingForOrder,
  retryPhaseAForFailedOrder,
} from "../../src/services/shiprocket.service.js";
import { getStatsSummary } from "../../src/services/stats.service.js";
import { ConflictError } from "../../src/utils/errors.js";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";

function failedOrder(over: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    status: "SHIPROCKET_FAILED",
    shiprocketOrderId: "SR-1",
    shiprocketShipmentId: "SH-1",
    orderSessionId: "22222222-2222-4222-8222-222222222222",
    trackingStatus: null,
    awbNumber: null,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: unknown) => unknown)(prismaMock)
      : arg
  );
  // Writes are guarded and report how many rows they matched.
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 });
});

describe("Retry Shiprocket guard", () => {
  it.each([
    "CANCELED",
    "CANCELLED",
    "RTO",
    "RTO INITIATED",
    "RTO DELIVERED",
    "LOST",
    "RTO IN TRANSIT",
  ])(
    "refuses a parcel the courier ended (%s) and changes nothing",
    async (word) => {
      prismaMock.order.findUnique.mockResolvedValue(
        failedOrder({ trackingStatus: word, awbNumber: "AWB1" })
      );
      await expect(retryPhaseAForFailedOrder(ORDER_ID)).rejects.toBeInstanceOf(
        ConflictError
      );
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.order.update).not.toHaveBeenCalled();
      expect(courierMock.createOrder).not.toHaveBeenCalled();
    }
  );

  it("also refuses when an AWB exists but the latest scan text is not one we know", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      failedOrder({ trackingStatus: "UNDELIVERED", awbNumber: "AWB1" })
    );
    await expect(retryPhaseAForFailedOrder(ORDER_ID)).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(prismaMock.order.update).not.toHaveBeenCalled();
  });

  it("still reconciles a booking that failed after Shiprocket accepted it (recovery path unchanged)", async () => {
    prismaMock.order.findUnique.mockResolvedValue(failedOrder());
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 });
    const result = await retryPhaseAForFailedOrder(ORDER_ID);
    expect(result).toMatchObject({ status: "READY_TO_SHIP", recovered: true });
    // Guarded, so a cancellation started meanwhile is not undone.
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER_ID, status: "SHIPROCKET_FAILED", cancelRequestedAt: null },
      data: { status: "READY_TO_SHIP" },
    });
    expect(prismaMock.orderSession.update).toHaveBeenCalledWith({
      where: { id: "22222222-2222-4222-8222-222222222222" },
      data: { status: "COMPLETED" },
    });
  });

  it("still refuses an order that is not failed, as before", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      failedOrder({ status: "SHIPPED" })
    );
    await expect(retryPhaseAForFailedOrder(ORDER_ID)).rejects.toThrow(
      /retry is only allowed/
    );
  });
});

describe("Refresh tracking", () => {
  function tracked(status: string) {
    return {
      state: "tracked",
      currentStatus: status,
      courierName: "Courier",
      trackUrl: "https://example.test/t",
      pickupDate: null,
      deliveredDate: null,
    };
  }

  it.each(["SHIPPED", "READY_TO_SHIP"])(
    "flips a %s order to failed when Shiprocket reports a return",
    async (from) => {
      prismaMock.order.findUnique.mockResolvedValue({
        id: ORDER_ID,
        status: from,
        awbNumber: "AWB1",
        shippedAt: new Date(),
        deliveredAt: null,
      });
      courierMock.trackByAwb.mockResolvedValue(tracked("RTO INITIATED"));
      prismaMock.order.updateMany.mockResolvedValue({ count: 1 });

      const result = await refreshTrackingForOrder(ORDER_ID);
      expect(result.updated.orderStatus).toBe("SHIPROCKET_FAILED");
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
        where: {
          id: ORDER_ID,
          awbNumber: "AWB1",
          status: { in: ["READY_TO_SHIP", "SHIPPED"] },
        },
        data: { status: "SHIPROCKET_FAILED" },
      });
    }
  );

  it("a booking cancelled before it left is not marked shipped by its planned pickup date", async () => {
    prismaMock.order.findUnique.mockResolvedValue({
      id: ORDER_ID,
      status: "READY_TO_SHIP",
      awbNumber: "AWB1",
      shippedAt: null,
      deliveredAt: null,
    });
    courierMock.trackByAwb.mockResolvedValue({
      ...tracked("CANCELED"),
      pickupDate: new Date("2027-01-01T00:00:00Z"),
    });
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 });

    const result = await refreshTrackingForOrder(ORDER_ID);
    expect(result.updated.shippedAt).toBeNull();
  });

  it("does not move an order that is already failed, and never touches a delivered one", async () => {
    for (const status of [
      "SHIPROCKET_FAILED",
      "DELIVERED",
      "CANCELLED",
      "CONFIRMED",
    ]) {
      prismaMock.order.updateMany.mockClear();
      prismaMock.order.findUnique.mockResolvedValue({
        id: ORDER_ID,
        status,
        awbNumber: "AWB1",
        shippedAt: new Date(),
        deliveredAt: null,
      });
      courierMock.trackByAwb.mockResolvedValue(tracked("CANCELED"));
      const result = await refreshTrackingForOrder(ORDER_ID);
      expect(result.updated.orderStatus).toBeNull();
      expect(prismaMock.order.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: expect.anything() } })
      );
    }
  });
});

describe("Shiprocket webhook for a returned parcel", () => {
  it("moves a shipped order to failed on the return word, keeps the raw text, and never overwrites delivered", async () => {
    prismaMock.order.findFirst.mockResolvedValue({
      id: ORDER_ID,
      status: "SHIPPED",
      shippedAt: new Date(),
      deliveredAt: null,
    });
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 });
    const r = await processShiprocketStatusUpdate({
      awb: "AWB1",
      current_status: "RTO INITIATED",
    });
    expect(r).toEqual({ orderId: ORDER_ID, statusFlipped: true });
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER_ID, awbNumber: "AWB1" },
      data: expect.objectContaining({ trackingStatus: "RTO INITIATED" }),
    });
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        awbNumber: "AWB1",
        status: { in: ["READY_TO_SHIP", "SHIPPED"] },
      },
      data: { status: "SHIPROCKET_FAILED" },
    });

    // A delivered order does not match the guarded status update, so nothing flips.
    prismaMock.order.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });
    const late = await processShiprocketStatusUpdate({
      awb: "AWB1",
      current_status: "CANCELED",
    });
    expect(late).toEqual({ orderId: ORDER_ID, statusFlipped: false });
  });
});

describe("Shiprocket webhook delivery time", () => {
  it("stores the courier's India time as the delivery time", async () => {
    prismaMock.order.findFirst.mockResolvedValue({
      id: ORDER_ID,
      status: "SHIPPED",
      shippedAt: new Date(),
      deliveredAt: null,
    });
    await processShiprocketStatusUpdate({
      awb: "AWB1",
      current_status: "DELIVERED",
      current_timestamp: "05 11 2026 14:32:10",
    });
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        awbNumber: "AWB1",
        status: { in: ["READY_TO_SHIP", "SHIPPED"] },
      },
      data: {
        status: "DELIVERED",
        deliveredAt: new Date("2026-11-05T09:02:10Z"),
      },
    });
  });
});

describe("late scans on a parcel the courier ended", () => {
  it.each([
    ["IN TRANSIT", "CANCELED"],
    ["DELIVERED", "DELIVERED"],
  ])("webhook %s leaves the stored text as %s", async (scan, stored) => {
    prismaMock.order.findFirst.mockResolvedValue(
      failedOrder({ trackingStatus: "CANCELED", awbNumber: "AWB1" })
    );
    await processShiprocketStatusUpdate({ awb: "AWB1", current_status: scan });
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER_ID, awbNumber: "AWB1" },
      data: expect.objectContaining({ trackingStatus: stored }),
    });
  });

  it.each([
    ["IN TRANSIT", "DELIVERED"],
    ["SOMETHING NEW", "DELIVERED"],
    ["RTO INITIATED", "RTO INITIATED"],
  ])(
    "webhook %s on a failed order already delivered leaves %s",
    async (scan, stored) => {
      prismaMock.order.findFirst.mockResolvedValue(
        failedOrder({ trackingStatus: "DELIVERED", awbNumber: "AWB1" })
      );
      await processShiprocketStatusUpdate({
        awb: "AWB1",
        current_status: scan,
      });
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
        where: { id: ORDER_ID, awbNumber: "AWB1" },
        data: expect.objectContaining({ trackingStatus: stored }),
      });
    }
  );

  it("refresh does not move a returned parcel back to on its way", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      failedOrder({ trackingStatus: "RTO DELIVERED", awbNumber: "AWB1" })
    );
    courierMock.trackByAwb.mockResolvedValue({
      state: "tracked",
      currentStatus: "RTO ACKNOWLEDGED",
      courierName: "Courier",
      trackUrl: null,
    });
    const result = await refreshTrackingForOrder(ORDER_ID);
    expect(result.updated.trackingStatus).toBe("RTO DELIVERED");
  });
});

describe("Overview needs-attention count", () => {
  it("counts courier problems as part of the failed count, not on top of it", async () => {
    prismaMock.order.groupBy.mockImplementation(
      async (args: { by: string[] }) =>
        args.by[0] === "status"
          ? [{ status: "SHIPROCKET_FAILED", _count: 4 }]
          : []
    );
    prismaMock.order.count.mockResolvedValue(0);
    prismaMock.feedback.count.mockResolvedValue(0);
    prismaMock.contactEnquiry.count.mockResolvedValue(0);
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.order.findMany.mockImplementation(
      async (args: { where?: { status?: string } }) =>
        args?.where?.status === "SHIPROCKET_FAILED"
          ? [
              { status: "SHIPROCKET_FAILED", trackingStatus: "RTO DELIVERED" },
              { status: "SHIPROCKET_FAILED", trackingStatus: "CANCELED" },
              { status: "SHIPROCKET_FAILED", trackingStatus: null },
              {
                status: "SHIPROCKET_FAILED",
                trackingStatus: "UNDELIVERED",
                awbNumber: "A1",
              },
            ]
          : []
    );

    const summary = await getStatsSummary("30d" as never);
    expect(summary.needsAttention.shiprocketFailed).toBe(4);
    expect(summary.needsAttention.courierProblem).toBe(3);
    // The stuck-order counts are added beside the existing keys.
    expect(summary.needsAttention).toMatchObject({ pdfFailed: 1 });
  });

  it("still answers when a stuck-order query fails, and says so", async () => {
    prismaMock.order.groupBy.mockResolvedValue([]);
    prismaMock.order.count.mockResolvedValue(0);
    prismaMock.feedback.count.mockResolvedValue(0);
    prismaMock.contactEnquiry.count.mockResolvedValue(0);
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.order.findMany.mockImplementation(
      async (args: { where?: { status?: string } }) => {
        if (args?.where?.status === "SHIPROCKET_FAILED") throw new Error("no");
        return [];
      }
    );

    const summary = await getStatsSummary("30d" as never);
    expect(summary.needsAttention).toMatchObject({
      stuckOrdersUnavailable: true,
      pdfFailed: 1,
    });
    expect(summary.needsAttention.courierProblem).toBeUndefined();
  });
});

describe("separator spellings", () => {
  it.each(["RTO_INITIATED", "RTO-DELIVERED"])(
    "flips a shipped order on %s, keeping the raw text",
    async (word) => {
      prismaMock.order.findFirst.mockResolvedValue(
        failedOrder({ status: "SHIPPED", awbNumber: "AWB1" })
      );
      prismaMock.order.updateMany.mockResolvedValue({ count: 1 });
      const result = await processShiprocketStatusUpdate({
        awb: "AWB1",
        current_status: word,
      });
      expect(result).toMatchObject({ statusFlipped: true });
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ trackingStatus: word }),
        })
      );
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: "SHIPROCKET_FAILED" } })
      );
    }
  );
});

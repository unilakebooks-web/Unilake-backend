// The courier is changed for an order in Shiprocket: the order gets a new AWB. The webhook and
// Refresh tracking follow it, and nothing else may move the order. Database and courier are mocked.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  order: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  $transaction: vi.fn(),
}));
const courierMock = vi.hoisted(() => ({
  trackByAwb: vi.fn(),
  getShipmentAwb: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/shiprocket.js", () => courierMock);
vi.mock("../../src/services/notification.service.js", () => ({
  notifyAwbGenerated: vi.fn(),
  notifyOrderDelivered: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/orderAddress.service.js", () => ({}));

import {
  processShiprocketStatusUpdate,
  refreshTrackingForOrder,
} from "../../src/services/shiprocket.service.js";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";

type Row = Record<string, any>;
let row: Row;

function order(over: Row = {}): Row {
  return {
    id: ORDER_ID,
    status: "READY_TO_SHIP",
    awbNumber: "OLD",
    shiprocketOrderId: "900",
    shiprocketShipmentId: "700",
    courierName: "Old Courier",
    trackingStatus: null,
    shippedAt: null,
    deliveredAt: null,
    cancelRequestedAt: null,
    replacedAwbNumbers: [],
    ...over,
  };
}

/** One stored order, matched and updated the way the queries ask. */
function matches(where: Row): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (want && typeof want === "object" && "has" in want)
      return row[key].includes(want.has);
    if (want && typeof want === "object" && "in" in want)
      return want.in.includes(row[key]);
    return row[key] === want;
  });
}
function write(data: Row) {
  for (const [key, value] of Object.entries(data)) {
    row[key] = value;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  row = order();
  prismaMock.order.findFirst.mockImplementation(async ({ where }) =>
    matches(where) ? { ...row } : null
  );
  prismaMock.order.findUnique.mockImplementation(async () => ({ ...row }));
  prismaMock.order.update.mockImplementation(async ({ data }) => write(data));
  prismaMock.order.updateMany.mockImplementation(async ({ where, data }) => {
    if (!matches(where)) return { count: 0 };
    write(data);
    return { count: 1 };
  });
  prismaMock.$transaction.mockImplementation(async (fn) => fn(prismaMock));
});

const event = (over: Row = {}) => ({
  awb: "NEW",
  sr_order_id: 900,
  order_id: ORDER_ID,
  courier_name: "New Courier",
  current_status: "IN TRANSIT",
  ...over,
});

describe("webhook after a courier change", () => {
  it("moves the order to the new AWB, courier and link, then applies the status", async () => {
    const result = await processShiprocketStatusUpdate(event());
    expect(result).toEqual({ orderId: ORDER_ID, statusFlipped: true });
    expect(row).toMatchObject({
      awbNumber: "NEW",
      courierName: "New Courier",
      status: "SHIPPED",
      replacedAwbNumbers: ["OLD"],
    });
    expect(row.trackingUrl).toContain("NEW");
  });

  it("accepts a suffixed channel order id", async () => {
    await processShiprocketStatusUpdate(event({ order_id: `${ORDER_ID}_15` }));
    expect(row.awbNumber).toBe("NEW");
  });

  it.each([
    ["no Shiprocket order id", { sr_order_id: undefined }],
    ["another Shiprocket order id", { sr_order_id: 901 }],
    ["another order's channel id", { order_id: "someone-else" }],
    ["a return pickup", { is_return: 1 }],
    ["a cancelled booking", { current_status: "CANCELED" }],
  ])("changes nothing for %s", async (_name, over) => {
    const result = await processShiprocketStatusUpdate(event(over));
    expect(result).toEqual({ orderId: null, reason: "no_order" });
    expect(row).toEqual(order());
  });

  it.each([
    ["a cancellation in progress", { cancelRequestedAt: new Date() }],
    ["a cancelled order", { status: "CANCELLED" }],
    ["a delivered order", { status: "DELIVERED" }],
    [
      "a returning parcel",
      { status: "SHIPROCKET_FAILED", trackingStatus: "RTO INITIATED" },
    ],
  ])("does not move %s to another AWB", async (_name, over) => {
    row = order(over);
    await processShiprocketStatusUpdate(event());
    expect(row).toEqual(order(over));
  });

  it("ignores a late scan of the replaced AWB", async () => {
    row = order({ awbNumber: "NEW", replacedAwbNumbers: ["OLD"] });
    const result = await processShiprocketStatusUpdate(
      event({ awb: "OLD", current_status: "CANCELED" })
    );
    expect(result).toEqual({ orderId: ORDER_ID, statusFlipped: false });
    expect(row.status).toBe("READY_TO_SHIP");
    expect(prismaMock.order.update).not.toHaveBeenCalled();
  });

  it("brings back an order that failed because the old booking was cancelled", async () => {
    row = order({ status: "SHIPROCKET_FAILED", trackingStatus: "CANCELED" });
    await processShiprocketStatusUpdate(
      event({ current_status: "PICKUP SCHEDULED" })
    );
    expect(row).toMatchObject({
      status: "READY_TO_SHIP",
      awbNumber: "NEW",
      trackingStatus: "PICKUP SCHEDULED",
    });
  });
});

describe("an order with no AWB yet", () => {
  // Either our own "assign AWB" has not saved its answer yet, or it was assigned by hand.
  it("is not treated as a courier change", async () => {
    row = order({ awbNumber: null });
    const result = await processShiprocketStatusUpdate(event());
    expect(result).toEqual({ orderId: null, reason: "no_order" });
    expect(row).toEqual(order({ awbNumber: null }));
  });

  it("applies the event when our own assignment saved the AWB meanwhile", async () => {
    row = order({ awbNumber: null });
    prismaMock.order.findFirst.mockImplementation(async ({ where }) => {
      const found = matches(where) ? { ...row } : null;
      // The assignment lands right after the order is matched by Shiprocket's id.
      if (where.shiprocketOrderId) row.awbNumber = "NEW";
      return found;
    });
    const result = await processShiprocketStatusUpdate(event());
    expect(result).toEqual({ orderId: ORDER_ID, statusFlipped: true });
    expect(row.replacedAwbNumbers).toEqual([]);
  });
});

describe("a request that still holds the old AWB", () => {
  /** The courier changes right after the order is read. */
  const changeCourier = () => {
    row.awbNumber = "NEW";
    row.replacedAwbNumbers = ["OLD"];
  };

  it("cannot fail the order from a webhook", async () => {
    prismaMock.order.findFirst.mockImplementationOnce(async () => {
      const read = { ...row };
      changeCourier();
      return read;
    });
    const result = await processShiprocketStatusUpdate(
      event({ awb: "OLD", current_status: "CANCELED" })
    );
    expect(result).toEqual({ orderId: ORDER_ID, statusFlipped: false });
    expect(row).toMatchObject({
      status: "READY_TO_SHIP",
      trackingStatus: null,
    });
  });

  it("cannot fail the order from Refresh tracking", async () => {
    courierMock.getShipmentAwb.mockResolvedValue(null);
    courierMock.trackByAwb.mockImplementation(async () => {
      changeCourier();
      return {
        state: "tracked",
        currentStatus: "CANCELED",
        pickupDate: null,
        deliveredDate: null,
      };
    });
    await expect(refreshTrackingForOrder(ORDER_ID)).rejects.toThrow("changed");
    expect(row).toMatchObject({
      status: "READY_TO_SHIP",
      trackingStatus: null,
    });
  });

  it("is read again when the shipment lookup changed nothing", async () => {
    courierMock.getShipmentAwb.mockImplementation(async () => {
      changeCourier();
      return null;
    });
    courierMock.trackByAwb.mockResolvedValue({ state: "pending" });
    await refreshTrackingForOrder(ORDER_ID);
    expect(courierMock.trackByAwb).toHaveBeenCalledWith({ awbCode: "NEW" });
  });
});

describe("late scans after two courier changes", () => {
  it("ignores an unknown AWB assigned before the stored one", async () => {
    const over = {
      awbNumber: "C",
      awbGeneratedAt: new Date("2026-12-10T10:00:00Z"),
    };
    row = order(over);
    await processShiprocketStatusUpdate(
      event({ awb: "B", awb_assigned_date: "2026-12-09 10:00:00" })
    );
    expect(row).toEqual(order(over));
  });

  it("stores the assignment time of a newer AWB", async () => {
    row = order({ awbGeneratedAt: new Date("2026-12-10T10:00:00Z") });
    await processShiprocketStatusUpdate(
      event({ awb_assigned_date: "2026-12-11 10:00:00" })
    );
    expect(row.awbNumber).toBe("NEW");
    // Shiprocket's times are India time.
    expect(row.awbGeneratedAt).toEqual(new Date("2026-12-11T10:00:00+05:30"));
  });

  it("lets Refresh return to an AWB marked as replaced", async () => {
    row = order({ awbNumber: "B", replacedAwbNumbers: ["A", "C"] });
    courierMock.getShipmentAwb.mockResolvedValue({
      awbCode: "C",
      courierName: "Courier C",
      currentStatus: "",
    });
    courierMock.trackByAwb.mockResolvedValue({ state: "pending" });
    await refreshTrackingForOrder(ORDER_ID);
    expect(row).toMatchObject({
      awbNumber: "C",
      replacedAwbNumbers: ["A", "B"],
    });
  });
});

describe("refresh tracking after a courier change", () => {
  const tracked = {
    state: "tracked",
    currentStatus: "IN TRANSIT",
    courierName: "New Courier",
    trackUrl: "https://track.example/NEW",
    pickupDate: null,
    deliveredDate: null,
  };

  it("finds the new AWB on the shipment and tracks that", async () => {
    courierMock.getShipmentAwb.mockResolvedValue({
      awbCode: "NEW",
      courierName: "New Courier",
      currentStatus: "",
    });
    courierMock.trackByAwb.mockResolvedValue(tracked);
    await refreshTrackingForOrder(ORDER_ID);
    expect(courierMock.trackByAwb).toHaveBeenCalledWith({ awbCode: "NEW" });
    expect(row).toMatchObject({ awbNumber: "NEW", status: "SHIPPED" });
  });

  it("keeps the stored AWB when the shipment cannot be read", async () => {
    courierMock.getShipmentAwb.mockRejectedValue(new Error("down"));
    courierMock.trackByAwb.mockResolvedValue(tracked);
    await refreshTrackingForOrder(ORDER_ID);
    expect(courierMock.trackByAwb).toHaveBeenCalledWith({ awbCode: "OLD" });
    expect(row.awbNumber).toBe("OLD");
  });
});

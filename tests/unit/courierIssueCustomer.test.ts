// The customer's order list and order page: a parcel the courier cancelled, returned or lost
// gets an extra "shipmentIssue" line, the public status code stays as it was, and every other
// order has no such line.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  order: { findMany: vi.fn(), findUnique: vi.fn() },
  pageVersion: { findMany: vi.fn() },
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Pulls in the courier client and its environment; neither is used here.
vi.mock("../../src/services/orderAddress.service.js", () => ({
  ADDRESS_HISTORY_SELECT: {},
  getAddressEditState: vi.fn(),
}));

import {
  getUserOrder,
  listUserOrders,
} from "../../src/services/order.service.js";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";

function row(status: string, trackingStatus: string | null) {
  return {
    id: ORDER_ID,
    status,
    amount: { toString: () => "499.00" },
    discountAmount: { toString: () => "0.00" },
    listAmount: null,
    currency: "INR",
    coverType: "HARDCOVER",
    createdAt: new Date(),
    updatedAt: new Date(),
    trackingStatus,
    pdfDeletedAt: null,
    paidAfterDeletionAt: null,
    orderSession: {
      id: "s1",
      userId: "u1",
      photoDeletedAt: null,
      filesDeletedAt: null,
      comic: { id: "c1", title: "Book", coverThumbnailUrls: [] },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.pageVersion.findMany.mockResolvedValue([]);
});

describe("customer order shape", () => {
  it("adds the courier line to the list and keeps the public status", async () => {
    prismaMock.order.findMany.mockResolvedValue([
      row("SHIPROCKET_FAILED", "RTO INITIATED"),
      row("SHIPROCKET_FAILED", null),
      row("SHIPPED", "RTO"),
    ]);
    const [returning, failedBooking, shipped] = (await listUserOrders(
      "u1"
    )) as [
      Awaited<ReturnType<typeof listUserOrders>>[number],
      Awaited<ReturnType<typeof listUserOrders>>[number],
      Awaited<ReturnType<typeof listUserOrders>>[number],
    ];

    expect(returning.shipmentIssue).toEqual({
      code: "RETURNING",
      label: "On its way back to us",
    });
    expect(returning.publicStatus).toEqual({
      code: "PROCESSING",
      label: "Printing",
    });
    expect(failedBooking.shipmentIssue).toBeNull();
    expect(shipped.shipmentIssue).toBeNull();
  });

  it("adds the same line to the order page", async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      row("SHIPROCKET_FAILED", "CANCELED")
    );
    const order = await getUserOrder(ORDER_ID, "u1");
    expect(order.shipmentIssue?.code).toBe("CANCELLED");
    expect(order.publicStatus.code).toBe("PROCESSING");

    prismaMock.order.findUnique.mockResolvedValue(
      row("DELIVERED", "DELIVERED")
    );
    expect((await getUserOrder(ORDER_ID, "u1")).shipmentIssue).toBeNull();
  });
});

describe("delivered after a courier failure", () => {
  it("shows delivered to the customer, on the list and the order page", async () => {
    prismaMock.order.findMany.mockResolvedValue([
      row("SHIPROCKET_FAILED", "Delivered"),
    ]);
    const [order] = await listUserOrders("u1");
    expect(order?.publicStatus).toEqual({
      code: "DELIVERED",
      label: "Delivered",
    });
    expect(order?.shipmentIssue).toBeNull();

    prismaMock.order.findUnique.mockResolvedValue(
      row("SHIPROCKET_FAILED", "DELIVERED")
    );
    expect((await getUserOrder(ORDER_ID, "u1")).publicStatus.code).toBe(
      "DELIVERED"
    );
  });
});

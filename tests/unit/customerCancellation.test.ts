// The customer's order list and order page say where the money of a cancelled order stands.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const prismaMock = vi.hoisted(() => ({
  order: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
  pageVersion: { findMany: vi.fn(async () => []) },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/services/orderAddress.service.js", () => ({
  ADDRESS_HISTORY_SELECT: {},
  getAddressEditState: vi.fn(),
}));

import {
  getUserOrder,
  listUserOrders,
} from "../../src/services/order.service.js";

const D = (v: string) => new Prisma.Decimal(v);
const refundRow = (over: Record<string, unknown> = {}) => ({
  status: "REQUESTED",
  failureReason: null,
  closedAt: null,
  closedById: null,
  ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  status: "CANCELLED",
  razorpayPaymentId: "pay_1",
  amount: D("899"),
  refundedAmount: D("0"),
  discountAmount: D("100"),
  listAmount: D("999"),
  currency: "INR",
  coverType: "HARDCOVER",
  trackingStatus: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  pdfDeletedAt: null,
  paidAfterDeletionAt: null,
  refunds: [refundRow()],
  orderSession: {
    id: "s1",
    userId: "u1",
    photoDeletedAt: null,
    filesDeletedAt: null,
    comic: { id: "c1", title: "Book", coverThumbnailUrls: [] },
  },
  ...over,
});

const both = async (order: ReturnType<typeof row>) => {
  prismaMock.order.findMany.mockResolvedValue([order]);
  prismaMock.order.findUnique.mockResolvedValue(order);
  const [listed] = await listUserOrders("u1");
  const detail = await getUserOrder("o1", "u1");
  expect(listed!.cancellation).toEqual(detail.cancellation);
  return detail;
};

beforeEach(() => vi.clearAllMocks());

describe("the customer's cancelled order", () => {
  it.each([
    ["being sent", {}, "sending"],
    [
      "not answered",
      { refunds: [refundRow({ failureReason: "timeout" })] },
      "delayed",
    ],
    ["refused", { refunds: [refundRow({ status: "FAILED" })] }, "delayed"],
    [
      "paid back",
      {
        refundedAmount: D("899"),
        refunds: [refundRow({ status: "PROCESSED" })],
      },
      "sent",
    ],
    [
      "closed by the team",
      {
        refunds: [
          refundRow({
            status: "FAILED",
            closedAt: new Date(),
            closedById: "a",
          }),
        ],
      },
      "settled",
    ],
  ])("says the refund is %s", async (_name, over, refund) => {
    const detail = await both(row(over));
    expect(detail.cancellation).toEqual({ refund });
  });

  it.each([
    ["an order that is not cancelled", { status: "PAID" }],
    ["a cancelled order that was never paid", { razorpayPaymentId: null }],
  ])("says nothing about money for %s", async (_name, over) => {
    expect((await both(row(over))).cancellation).toBeNull();
  });

  it("asks only for what that needs of the refunds", async () => {
    await both(row());
    const select = {
      status: true,
      failureReason: true,
      closedAt: true,
      closedById: true,
      source: true,
    };
    expect(prismaMock.order.findMany.mock.calls[0]![0].select.refunds).toEqual({
      select,
    });
    expect(
      prismaMock.order.findUnique.mock.calls[0]![0].include.refunds
    ).toEqual({ select });
  });
});

describe("an older unpaid order", () => {
  const unpaid = (id: string) =>
    row({ id, status: "CREATED", razorpayPaymentId: null, refunds: [] });

  it("reads Not paid in the list, the newer one does not", async () => {
    prismaMock.order.findMany.mockResolvedValue([unpaid("new"), unpaid("old")]);
    const [newer, older] = await listUserOrders("u1");
    expect(newer!.publicStatus.label).toBe("Awaiting payment");
    expect(older!.publicStatus).toEqual({ code: "AWAITING_PAYMENT", label: "Not paid" });
  });

  it.each([
    [{ id: "new" }, "Not paid"],
    [null, "Awaiting payment"],
  ])("on its own page, with newer order %o, reads %s", async (newer, label) => {
    prismaMock.order.findUnique.mockResolvedValue(unpaid("old"));
    prismaMock.order.findFirst.mockResolvedValue(newer);
    expect((await getUserOrder("old", "u1")).publicStatus.label).toBe(label);
  });
});

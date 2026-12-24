// The stuck-order categories: the age limits and states each one reads, the late
// payment rule, the overview counts and the list, which carries no personal details.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  order: { count: vi.fn(), findMany: vi.fn() },
  webhookEvent: { groupBy: vi.fn() },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));

import {
  ATTENTION_KEYS,
  attentionWhere,
  countOrdersNeedingAttention,
  listOrdersNeedingAttention,
} from "../../src/services/orderAttention.service.js";

const NOW = new Date("2026-05-01T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.webhookEvent.groupBy.mockResolvedValue([{ orderId: "twice-1" }]);
  prismaMock.order.count.mockResolvedValue(2);
  prismaMock.order.findMany.mockResolvedValue([]);
});

describe("stuck order categories", () => {
  it("paid but never started: paid, not deleted, untouched for 15 minutes", async () => {
    expect(await attentionWhere("paidNotStarted", NOW)).toEqual({
      status: "PAID",
      paidAfterDeletionAt: null,
      updatedAt: { lt: ago(15) },
      orderSession: { status: { in: ["PAID", "AWAITING_PAYMENT"] } },
    });
  });

  it("paid but the book failed or went back to the preview stage", async () => {
    const where = await attentionWhere("bookFailed", NOW);
    expect(where.OR?.[0]).toEqual({
      status: "PAID",
      paidAfterDeletionAt: null,
      orderSession: {
        status: { in: ["FAILED", "PREVIEW_READY", "GENERATING_PREVIEW"] },
      },
    });
  });

  it("a book made again after a photo change whose pages all failed is also listed (order stays GENERATED)", async () => {
    const where = await attentionWhere("bookFailed", NOW);
    expect(where.OR?.[1]).toEqual({
      status: "GENERATED",
      paidAfterDeletionAt: null,
      orderSession: { status: "FAILED", photoChangesUsed: { gt: 0 } },
    });
  });

  it("generation stuck: paid pages still generating after six hours", async () => {
    const where = await attentionWhere("generationStuck", NOW);
    expect(where.OR?.[0]).toEqual({
      status: "PAID",
      orderSession: {
        status: "GENERATING_PAID",
        updatedAt: { lt: ago(360) },
      },
    });
  });

  it("generation stuck also covers a book made again after a photo change (order stays GENERATED), and only that", async () => {
    const where = await attentionWhere("generationStuck", NOW);
    expect(where.OR).toHaveLength(2);
    expect(where.OR?.[1]).toEqual({
      status: "GENERATED",
      orderSession: {
        status: "GENERATING_PAID",
        photoChangesUsed: { gt: 0 },
        updatedAt: { lt: ago(360) },
      },
    });
  });

  it("print file failed, never for a cancelled order", async () => {
    expect(await attentionWhere("pdfFailed", NOW)).toEqual({
      status: { not: "CANCELLED" },
      orderSession: { status: "PDF_FAILED" },
    });
  });

  it("print stalled: sent to print and unmoved for 30 minutes", async () => {
    expect(await attentionWhere("printStalled", NOW)).toEqual({
      status: "CONFIRMED",
      orderSession: {
        status: { in: ["CONFIRMED", "COMPILING_PDF", "SHIPMENT_QUEUED"] },
        updatedAt: { lt: ago(30) },
      },
    });
  });

  it("late payment: money on an unpaid order, or two payments on one order", async () => {
    expect(await attentionWhere("latePayment", NOW)).toEqual({
      OR: [
        {
          status: "CREATED",
          webhookEvents: {
            some: { source: "razorpay", eventType: "payment.captured" },
          },
        },
        { id: { in: ["twice-1"] } },
      ],
    });
    expect(prismaMock.webhookEvent.groupBy).toHaveBeenCalledWith({
      by: ["orderId"],
      where: {
        source: "razorpay",
        eventType: "payment.captured",
        orderId: { not: null },
      },
      having: { orderId: { _count: { gt: 1 } } },
    });
  });

  it("paid after the files were deleted", async () => {
    expect(await attentionWhere("paidAfterDeletion", NOW)).toEqual({
      status: { not: "CANCELLED" },
      paidAfterDeletionAt: { not: null },
    });
  });

  it("counts every category for the overview", async () => {
    const counts = await countOrdersNeedingAttention(NOW);
    expect(Object.keys(counts)).toEqual([...ATTENTION_KEYS, "stuckOrders"]);
    expect(counts.pdfFailed).toBe(2);
  });

  it("counts an order in several categories once, and not one counted elsewhere", async () => {
    const counts = await countOrdersNeedingAttention(NOW);
    expect(counts.stuckOrders).toBe(2);
    const { where } = prismaMock.order.count.mock.calls.at(-1)![0];
    expect(where.OR).toHaveLength(ATTENTION_KEYS.length);
    expect(where.NOT).toEqual([
      { status: "SHIPROCKET_FAILED" },
      { status: "READY_TO_SHIP", awbNumber: null },
    ]);
  });

  it("lists the newest first, capped, without names or contact details", async () => {
    prismaMock.order.findMany.mockResolvedValue([
      {
        id: "o1",
        status: "PAID",
        amount: { toString: () => "499.00" },
        currency: "INR",
        createdAt: NOW,
        orderSession: {
          status: "PDF_FAILED",
          filesDeletedAt: null,
          updatedAt: NOW,
          comic: { title: "Book" },
        },
      },
    ]);
    const categories = await listOrdersNeedingAttention(NOW);
    expect(categories[0]).toEqual({
      key: "paidNotStarted",
      total: 2,
      orders: [
        {
          id: "o1",
          status: "PAID",
          amount: "499.00",
          currency: "INR",
          createdAt: NOW,
          comicTitle: "Book",
          canRetryPdf: true,
        },
      ],
    });
    const args = prismaMock.order.findMany.mock.calls[0]![0];
    expect(args.take).toBe(50);
    expect(args.orderBy).toEqual({ createdAt: "desc" });
    expect(JSON.stringify(args.select)).not.toMatch(
      /shipping|Email|Phone|childName/
    );
  });
});

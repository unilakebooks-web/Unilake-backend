// Integration tests for the Revenue screen's four record lists: each list ends in the overview's own
// figure for the same dates, and its rows add up to that figure. They run against the Neon TEST
// branch only: the setup import below refuses any other database.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { getStatsSummary } from "../../src/services/stats.service.js";
import {
  listBookRefunds,
  listBookRevenue,
  listPaidPreviewRecords,
} from "../../src/services/revenueRecords.service.js";
import { istToday } from "../../src/utils/statsWindow.js";

const MARK = "__vitest_revrec__";
const RUN = Math.random().toString(36).slice(2, 8);
const D = (n: number | string) => new Prisma.Decimal(n);

// The day the rows are made on, so the window is that one day and the figures are small.
const TODAY = istToday();
const WINDOW = { from: TODAY, to: TODAY };

let comicId = "";
let userId = "";
const ids: Record<string, string> = {};

async function session(label: string) {
  return prisma.orderSession.create({
    data: {
      comicId,
      userId,
      rawPhotoUrls: [],
      expiresAt: new Date(Date.now() + 60_000),
      childName: `${MARK} ${label}`,
    },
  });
}

async function order(
  label: string,
  data: {
    status: "PAID" | "DELIVERED" | "CANCELLED";
    amount: number;
    refundedAmount?: number;
    previewAdvance?: number;
    paidPreviewId?: string;
  }
) {
  const s = await session(label);
  const created = await prisma.order.create({
    data: {
      orderSessionId: s.id,
      currency: "INR",
      countryCode: "IN",
      coverType: "SOFTCOVER",
      shippingName: `${MARK} ${label}`,
      ...data,
    },
  });
  ids[label] = created.id;
  return created;
}

async function preview(
  label: string,
  data: Partial<Prisma.PaidPreviewUncheckedCreateInput> & {
    status: "PAID" | "APPLIED" | "LAPSED" | "REFUNDED";
  }
) {
  const s = await session(label);
  const created = await prisma.paidPreview.create({
    data: {
      orderSessionId: s.id,
      userId,
      comicId,
      fee: 49,
      softcoverAdjustment: 0,
      hardcoverAdjustment: 0,
      razorpayOrderId: `order_${MARK}${RUN}${label}`,
      razorpayPaymentId: `pay_${MARK}${RUN}${label}`,
      paidAt: new Date(),
      ...data,
    },
  });
  ids[label] = created.id;
  return created;
}

async function cleanUp() {
  const bySession = {
    orderSession: { comic: { title: { startsWith: MARK } } },
  };
  await prisma.paidPreviewRefund.deleteMany({
    where: { paidPreview: bySession },
  });
  await prisma.paidPreview.deleteMany({ where: bySession });
  await prisma.orderRefund.deleteMany({ where: { order: bySession } });
  await prisma.order.deleteMany({ where: bySession });
  await prisma.orderSession.deleteMany({
    where: { comic: { title: { startsWith: MARK } } },
  });
  await prisma.comic.deleteMany({ where: { title: { startsWith: MARK } } });
  await prisma.user.deleteMany({ where: { name: { startsWith: MARK } } });
}

/** Every row of a list, page by page. */
async function allRows<
  T extends { rows: unknown[]; pagination: { totalPages: number } },
>(get: (page: number) => Promise<T>) {
  const rows: T["rows"] = [];
  let first: T | undefined;
  for (let page = 1; ; page++) {
    const result = await get(page);
    first ??= result;
    rows.push(...result.rows);
    if (page >= result.pagination.totalPages) break;
  }
  return { first: first!, rows };
}

const sum = (rows: { amount: string }[]) =>
  rows.reduce((total, row) => total.plus(row.amount), D(0)).toFixed(2);

beforeAll(async () => {
  await cleanUp();
  comicId = (
    await prisma.comic.create({
      data: {
        title: `${MARK} ${RUN}`,
        pageCount: 1,
        freePreviewPages: 1,
        status: "DRAFT",
      },
    })
  ).id;
  userId = (
    await prisma.user.create({
      data: {
        id: `${MARK}${RUN}`,
        name: `${MARK} ${RUN}`,
        email: `${MARK}${RUN}@example.com`,
      },
    })
  ).id;

  // Books: two standing, one with a part refund (and a ledger line saying who and why), one
  // cancelled and refunded in full, one paid and refunded in full.
  await order("book-plain", { status: "PAID", amount: 500 });
  const partly = await order("book-partly", {
    status: "DELIVERED",
    amount: 500,
    refundedAmount: 100,
  });
  await prisma.orderRefund.create({
    data: {
      orderId: partly.id,
      razorpayPaymentId: `pay_${MARK}${RUN}book`,
      amount: 100,
      currency: "INR",
      status: "PROCESSED",
      source: "ADMIN",
      reason: "Cover was damaged",
      requestedById: userId,
    },
  });
  await order("book-cancelled", {
    status: "CANCELLED",
    amount: 300,
    refundedAmount: 300,
  });
  await order("book-fully-refunded", {
    status: "PAID",
    amount: 200,
    refundedAmount: 200,
  });

  // Paid previews: held, used on a standing book, lapsed with its own invoice, and two refunded
  // (one paid out, one that failed).
  await preview("fee-held", {
    status: "PAID",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  const used = await preview("fee-used", { status: "APPLIED" });
  const withCredit = await order("book-with-credit", {
    status: "PAID",
    amount: 300,
    previewAdvance: 49,
    paidPreviewId: used.id,
  });
  await prisma.paidPreview.update({
    where: { id: used.id },
    data: { heldOrderId: withCredit.id },
  });
  await preview("fee-lapsed", {
    status: "LAPSED",
    lapsedAt: new Date(),
    invoiceNumber: `${MARK}${RUN}`,
    invoiceGstin: "09AAAAA0000A1Z5",
    invoiceGstRate: 18,
    buyerState: "Kerala",
  });
  for (const [label, status] of [
    ["fee-refunded", "PROCESSED"],
    ["fee-refund-failed", "FAILED"],
  ] as const) {
    const refunded = await preview(label, {
      status: "REFUNDED",
      refundedAt: new Date(),
    });
    await prisma.paidPreviewRefund.create({
      data: {
        paidPreviewId: refunded.id,
        razorpayPaymentId: refunded.razorpayPaymentId!,
        razorpayOrderId: refunded.razorpayOrderId,
        amount: 4900,
        currency: "INR",
        status,
        failureReason: status === "FAILED" ? "Bank said no" : null,
      },
    });
  }
});

afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

describe.each([
  ["a custom day", "30d" as const, WINDOW],
  ["all time", "all" as const, undefined],
])("the lists against the overview, %s", (_name, range, custom) => {
  it("book revenue: total is the Book sales tile and the rows add up to it", async () => {
    const summary = await getStatsSummary(range, custom);
    const { first, rows } = await allRows((page) =>
      listBookRevenue(range, custom, { page, pageSize: 100 })
    );
    expect(first.totals.map((t) => [t.currency, t.amount, t.count])).toEqual(
      summary.revenue.map((b) => [b.currency, b.total, b.orderCount])
    );
    // One currency here (the rows made above are all rupees), so the rows add up to the figure.
    for (const bucket of summary.revenue) {
      expect(sum(rows.filter((r) => r.currency === bucket.currency))).toBe(
        bucket.total
      );
    }
    const mine = rows.filter((r) => r.customerName?.startsWith(MARK));
    expect(mine.map((r) => [r.orderId, r.amount]).sort()).toEqual(
      [
        [ids["book-plain"], "500.00"],
        [ids["book-partly"], "400.00"],
        [ids["book-with-credit"], "349.00"],
      ].sort()
    );
  });

  it("book refunds: total is the Refunded tile, with who and why from the ledger", async () => {
    const summary = await getStatsSummary(range, custom);
    const { first, rows } = await allRows((page) =>
      listBookRefunds(range, custom, { page, pageSize: 100 })
    );
    expect(first.totals.map((t) => [t.currency, t.amount, t.count])).toEqual(
      summary.refunded.map((b) => [b.currency, b.total, b.orderCount])
    );
    for (const bucket of summary.refunded) {
      expect(sum(rows.filter((r) => r.currency === bucket.currency))).toBe(
        bucket.total
      );
    }
    const mine = rows.filter((r) => r.customerName?.startsWith(MARK));
    // A cancelled order and one refunded in full are refunds, though neither is a sale.
    expect(mine.map((r) => [r.orderId, r.amount]).sort()).toEqual(
      [
        [ids["book-partly"], "100.00"],
        [ids["book-cancelled"], "300.00"],
        [ids["book-fully-refunded"], "200.00"],
      ].sort()
    );
    const partly = mine.find((r) => r.orderId === ids["book-partly"])!;
    expect(partly.refunds).toMatchObject([
      { by: `${MARK} ${RUN}`, reason: "Cover was damaged", amount: "100.00" },
    ]);
  });

  it("paid preview revenue: each figure is the overview's and its rows add up to it", async () => {
    const summary = await getStatsSummary(range, custom);
    const tiles = summary.paidPreviews.money.range;
    const { first, rows } = await allRows((page) =>
      listPaidPreviewRecords("preview-revenue", range, custom, undefined, {
        page,
        pageSize: 100,
      })
    );
    for (const total of first.totals) {
      const tile = tiles[total.key as "held" | "used" | "taxable"];
      expect([total.count, total.amount]).toEqual([tile.count, tile.amount]);
      const inBucket = rows.filter((r) => r.bucket === total.key);
      expect([inBucket.length, sum(inBucket)]).toEqual([
        tile.count,
        tile.amount,
      ]);
    }
    expect(first.totals.find((t) => t.key === "taxable")).toMatchObject({
      taxableValue: tiles.taxable.taxableValue,
      gst: tiles.taxable.gst,
    });
    const mine = rows.filter(
      (r) => r.customerName?.startsWith(MARK) || r.childName?.startsWith(MARK)
    );
    expect(mine.map((r) => [r.previewId, r.bucket]).sort()).toEqual(
      [
        [ids["fee-held"], "held"],
        [ids["fee-used"], "used"],
        [ids["fee-lapsed"], "taxable"],
      ].sort()
    );
  });

  it("paid preview refunds: each figure is the overview's and its rows add up to it", async () => {
    const summary = await getStatsSummary(range, custom);
    const tiles = summary.paidPreviews.money.range;
    const { first, rows } = await allRows((page) =>
      listPaidPreviewRecords("preview-refunds", range, custom, undefined, {
        page,
        pageSize: 100,
      })
    );
    for (const total of first.totals) {
      const tile =
        tiles[total.key as "refunded" | "refundPending" | "lostDispute"];
      expect([total.count, total.amount]).toEqual([tile.count, tile.amount]);
      const inBucket = rows.filter((r) => r.bucket === total.key);
      expect([inBucket.length, sum(inBucket)]).toEqual([
        tile.count,
        tile.amount,
      ]);
    }
    const mine = rows.filter((r) => r.childName?.startsWith(MARK));
    expect(mine.map((r) => [r.previewId, r.bucket]).sort()).toEqual(
      [
        [ids["fee-refunded"], "refunded"],
        [ids["fee-refund-failed"], "refundPending"],
      ].sort()
    );
    expect(
      mine.find((r) => r.previewId === ids["fee-refund-failed"])!.refund
    ).toMatchObject({
      status: "FAILED",
      failureReason: "Bank said no",
    });
  });

  it("narrows to one figure and pages without losing or repeating a row", async () => {
    const { first, rows } = await allRows((page) =>
      listPaidPreviewRecords("preview-refunds", range, custom, "refunded", {
        page,
        pageSize: 1,
      })
    );
    expect(rows.length).toBe(first.pagination.total);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows.every((r) => r.bucket === "refunded")).toBe(true);
  });
});

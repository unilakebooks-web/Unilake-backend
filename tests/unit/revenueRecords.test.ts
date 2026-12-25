// The four record lists of the Revenue screen: each one ends in the overview's own figure for the
// same dates, filters the way the overview does, and the paid preview rows are classified the way
// the overview classifies them. The database is mocked; the integration test of the same name
// checks the rows against real data.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  paidPreview: { findMany: vi.fn(), aggregate: vi.fn(), groupBy: vi.fn() },
  paidPreviewRefund: { findMany: vi.fn() },
  order: {
    findMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
    fields: { amount: "amount-column" },
  },
  orderRefund: { groupBy: vi.fn() },
  feedback: { count: vi.fn() },
  contactEnquiry: { count: vi.fn() },
  user: { findMany: vi.fn() },
  billingDocument: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));

import { Prisma } from "../../src/generated/prisma/client.js";
import { getPaidPreviewMoney } from "../../src/services/paidPreviewFinance.service.js";
import { getStatsSummary } from "../../src/services/stats.service.js";
import {
  listBookRefunds,
  listBookRevenue,
  listPaidPreviewRecords,
} from "../../src/services/revenueRecords.service.js";
import { listRevenueRecordsHandler } from "../../src/controllers/revenueRecords.controller.js";

const D = (n: number | string) => new Prisma.Decimal(n);
const WINDOW = { from: "2026-12-01", to: "2026-12-20" };
const PAGING = { page: 1, pageSize: 20 };

// A row of the grouped money query.
const group = (
  bucket: string,
  allCount: number,
  rangeCount = allCount,
  over: Record<string, unknown> = {}
) => ({
  bucket,
  fee: D(49),
  hasGstin: false,
  rate: null,
  state: null,
  allCount,
  rangeCount,
  ...over,
});

const squash = (query: Prisma.Sql) => query.sql.replace(/\s+/g, " ");

/** The money query and the record query of the fee lists, whichever order they ran in. */
function sqlOf(contains: string) {
  return prismaMock.$queryRaw.mock.calls
    .map((call) => squash(call[0] as Prisma.Sql))
    .find((text) => text.includes(contains));
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.paidPreview.aggregate.mockResolvedValue({
    _min: { expiresAt: null },
  });
  prismaMock.paidPreview.findMany.mockResolvedValue([]);
  prismaMock.billingDocument.findMany.mockResolvedValue([]);
  prismaMock.paidPreview.groupBy.mockResolvedValue([]);
  prismaMock.paidPreviewRefund.findMany.mockResolvedValue([]);
  prismaMock.order.findMany.mockResolvedValue([]);
  prismaMock.order.groupBy.mockResolvedValue([]);
  prismaMock.order.count.mockResolvedValue(0);
  prismaMock.orderRefund.groupBy.mockResolvedValue([]);
  prismaMock.feedback.count.mockResolvedValue(0);
  prismaMock.contactEnquiry.count.mockResolvedValue(0);
  prismaMock.user.findMany.mockResolvedValue([]);
  prismaMock.$queryRaw.mockResolvedValue([]);
});

describe("book revenue", () => {
  const groups = [
    {
      currency: "INR",
      _sum: { amount: D(1000), refundedAmount: D(100), previewAdvance: D(49) },
      _count: 2,
    },
  ];

  it("filters and totals exactly like the Book sales tile", async () => {
    prismaMock.order.groupBy.mockResolvedValue(groups);
    const summary = await getStatsSummary("30d", WINDOW);
    const tileWhere = prismaMock.order.groupBy.mock.calls[0]![0].where;
    const tile = summary.revenue[0]!;

    prismaMock.order.groupBy.mockClear();
    prismaMock.order.findMany.mockClear();
    const list = await listBookRevenue("30d", WINDOW, PAGING);

    expect(prismaMock.order.groupBy.mock.calls[0]![0].where).toEqual(tileWhere);
    expect(prismaMock.order.findMany.mock.calls[0]![0].where).toEqual(
      tileWhere
    );
    expect(list.totals).toEqual([
      {
        key: "bookSales",
        currency: tile.currency,
        count: tile.orderCount,
        amount: tile.total,
      },
    ]);
    expect(list.totals[0]!.amount).toBe("949.00");
    expect(list.pagination).toEqual({
      page: 1,
      pageSize: 20,
      total: 2,
      totalPages: 1,
    });
    expect(list).toMatchObject({
      range: "custom",
      from: WINDOW.from,
      to: WINDOW.to,
    });
  });

  it("gives each order its net: charged, less refunds, plus the preview fee already paid", async () => {
    prismaMock.order.groupBy.mockResolvedValue(groups);
    prismaMock.order.findMany.mockResolvedValue([
      {
        id: "o1",
        createdAt: new Date("2026-12-05T10:00:00Z"),
        shippingName: "Asha",
        amount: D(500),
        refundedAmount: D(100),
        previewAdvance: D(49),
        currency: "INR",
        status: "DELIVERED",
        orderSession: { childName: "Mira", comic: { title: "Moon Tale" } },
      },
    ]);
    const { rows } = await listBookRevenue("all", undefined, PAGING);
    expect(rows[0]).toMatchObject({
      charged: "500.00",
      refunded: "100.00",
      previewCredit: "49.00",
      amount: "449.00",
      customerName: "Asha",
      comicTitle: "Moon Tale",
    });
  });

  it("pages through the same filter, newest first", async () => {
    await listBookRevenue("all", undefined, { page: 3, pageSize: 10 });
    expect(prismaMock.order.findMany.mock.calls[0]![0]).toMatchObject({
      skip: 20,
      take: 10,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
  });
});

describe("book refunds", () => {
  it("filters and totals exactly like the Refunded tile", async () => {
    prismaMock.order.groupBy.mockResolvedValue([
      { currency: "INR", _sum: { refundedAmount: D(400) }, _count: 2 },
    ]);
    const summary = await getStatsSummary("30d", WINDOW);
    const tile = summary.refunded[0]!;
    const tileCall = prismaMock.order.groupBy.mock.calls.find(
      (call) => call[0].where?.refundedAmount?.gt !== undefined
    )!;

    prismaMock.order.groupBy.mockClear();
    const list = await listBookRefunds("30d", WINDOW, PAGING);

    expect(prismaMock.order.groupBy.mock.calls[0]![0].where).toEqual(
      tileCall[0].where
    );
    expect(list.totals).toEqual([
      {
        key: "bookRefunds",
        currency: tile.currency,
        count: tile.orderCount,
        amount: tile.total,
      },
    ]);
  });

  it("says who refunded and why, and names the other sources in plain words", async () => {
    prismaMock.order.groupBy.mockResolvedValue([
      { currency: "INR", _sum: { refundedAmount: D(300) }, _count: 1 },
    ]);
    const at = new Date("2026-12-06T10:00:00Z");
    const refund = (over: Record<string, unknown>) => ({
      id: "r",
      amount: D(100),
      status: "PROCESSED",
      source: "ADMIN",
      reason: null,
      requestedById: null,
      failureReason: null,
      createdAt: at,
      ...over,
    });
    prismaMock.order.findMany.mockResolvedValue([
      {
        id: "o1",
        createdAt: at,
        shippingName: "Asha",
        amount: D(500),
        refundedAmount: D(300),
        currency: "INR",
        status: "CANCELLED",
        orderSession: { childName: "Mira", comic: { title: "Moon Tale" } },
        refunds: [
          refund({ id: "a", reason: "Wrong photo", requestedById: "u1" }),
          refund({ id: "b", source: "RAZORPAY" }),
          refund({ id: "c", source: "DISPUTE_LOST" }),
        ],
      },
    ]);
    prismaMock.user.findMany.mockResolvedValue([
      { id: "u1", name: "Priya", email: "p@example.com" },
    ]);

    const { rows } = await listBookRefunds("all", undefined, PAGING);
    expect(rows[0]!.amount).toBe("300.00");
    expect(rows[0]!.refunds.map((r) => [r.by, r.reason])).toEqual([
      ["Priya", "Wrong photo"],
      ["Razorpay dashboard", "Refunded in the Razorpay dashboard"],
      ["Customer's bank", "Dispute lost, the bank took the money back"],
    ]);
  });
});

describe("paid preview lists", () => {
  const money = [
    group("held", 3, 2),
    group("used", 1, 1),
    group("taxable", 2, 2, { hasGstin: true, rate: D(18), state: "Kerala" }),
    group("refunded", 4, 3),
    group("refundPending", 1, 0),
  ];
  function setUpMoney() {
    prismaMock.$queryRaw.mockImplementation(async (query: Prisma.Sql) =>
      query.sql.includes("allCount") ? money : []
    );
  }

  it("ends in the figures of the overview for the same dates", async () => {
    setUpMoney();
    const tiles = await getPaidPreviewMoney(
      new Date("2026-12-01T00:00:00+05:30"),
      new Date("2026-12-21T00:00:00+05:30")
    );
    const revenue = await listPaidPreviewRecords(
      "preview-revenue",
      "30d",
      WINDOW,
      undefined,
      PAGING
    );
    expect(revenue.totals.map((t) => [t.key, t.count, t.amount])).toEqual([
      ["held", tiles.range.held.count, tiles.range.held.amount.toFixed(2)],
      ["used", tiles.range.used.count, tiles.range.used.amount.toFixed(2)],
      [
        "taxable",
        tiles.range.taxable.count,
        tiles.range.taxable.amount.toFixed(2),
      ],
    ]);
    expect(revenue.totals[2]).toMatchObject({
      taxableValue: "83.06",
      gst: "14.94",
    });
    expect(revenue.pagination.total).toBe(2 + 1 + 2);
  });

  it("shows the refund figures like the overview: the two extras only when there is something in them", async () => {
    setUpMoney();
    const refunds = await listPaidPreviewRecords(
      "preview-refunds",
      "30d",
      WINDOW,
      undefined,
      PAGING
    );
    // refundPending has nothing in the window (only all time), lostDispute has nothing at all.
    expect(refunds.totals.map((t) => [t.key, t.count, t.amount])).toEqual([
      ["refunded", 3, "147.00"],
    ]);
    expect(refunds.pagination.total).toBe(3);
  });

  it("narrows a list to one figure and pages by that figure's count", async () => {
    setUpMoney();
    const list = await listPaidPreviewRecords(
      "preview-revenue",
      "30d",
      WINDOW,
      "held",
      { page: 2, pageSize: 1 }
    );
    expect(list.bucket).toBe("held");
    expect(list.pagination).toEqual({
      page: 2,
      pageSize: 1,
      total: 2,
      totalPages: 2,
    });
    const rowsSql = sqlOf("ORDER BY d DESC")!;
    expect(rowsSql).toContain("bucket IN (?)");
    expect(rowsSql).toContain("LIMIT ? OFFSET ?");
  });

  it("classifies every row the way the overview's grouped query does", async () => {
    setUpMoney();
    await listPaidPreviewRecords(
      "preview-refunds",
      "all",
      undefined,
      undefined,
      PAGING
    );
    const grouped = sqlOf("allCount")!;
    const rows = sqlOf("ORDER BY d DESC")!;
    // The same rules, written in both queries: if one changes, this fails until the other follows.
    const shared = [
      `WHEN 'PAID' THEN 'held' WHEN 'APPLIED' THEN CASE WHEN o.id IS NOT NULL AND o.status::text IN (`,
      `AND o."refundedAmount" < o.amount THEN 'used' ELSE 'held' END WHEN 'LAPSED' THEN -- A fee given back by a Refund Voucher before the lapse is not a kept, taxable fee. -- Two separate lookups, compared as the enum type, so each can use its unique index. CASE WHEN EXISTS ( SELECT 1 FROM billing_documents rfv WHERE rfv."docType" = 'RFV'::"BillingDocType" AND rfv.status = 'ISSUED'::"BillingDocStatus" AND rfv."paidPreviewId" = p.id ) OR EXISTS ( SELECT 1 FROM billing_documents rfv WHERE rfv."docType" = 'RFV'::"BillingDocType" AND rfv.status = 'ISSUED'::"BillingDocStatus" AND rfv."linkedDocumentId" = p."receiptDocumentId" ) THEN 'refundPending' ELSE 'taxable' END ELSE CASE WHEN p."disputeStatus" = 'lost' THEN 'lostDispute' ELSE 'refundPending' END END AS bucket`,
      `CASE p.status::text WHEN 'LAPSED' THEN p."lapsedAt" WHEN 'REFUNDED' THEN p."refundedAt" ELSE p."paidAt" END AS d`,
      `LEFT JOIN orders o ON o.id = p."heldOrderId" AND p.status::text = 'APPLIED'`,
      `WHERE p.status::text IN ('PAID', 'APPLIED', 'LAPSED', 'REFUNDED') AND NOT ( p.status::text = 'REFUNDED' AND EXISTS ( SELECT 1 FROM paid_preview_refunds r WHERE r."paidPreviewId" = p.id AND r."razorpayPaymentId" = p."razorpayPaymentId" ) )`,
      `UNION ALL`,
      `CASE WHEN r.status::text IN ('PENDING', 'PROCESSED') THEN 'refunded' ELSE 'refundPending' END AS bucket`,
      `(r.amount::numeric / 100)`,
      `r."createdAt" AS d`,
      `FROM paid_preview_refunds r JOIN paid_previews p ON p.id = r."paidPreviewId" WHERE r."razorpayPaymentId" = p."razorpayPaymentId" OR ('pay:' || r."razorpayPaymentId") = ANY(p."supersededRazorpayOrderIds")`,
    ];
    for (const part of shared) {
      expect(grouped, part).toContain(part);
      expect(rows, part).toContain(part);
    }
  });

  it("reads who refunded a fee from the admin record and says why only when something shows it", async () => {
    setUpMoney();
    const d = new Date("2026-12-06T10:00:00Z");
    prismaMock.$queryRaw.mockImplementation(async (query: Prisma.Sql) => {
      const text = squash(query);
      if (text.includes("allCount")) return money;
      if (text.includes("staff_action_log"))
        return [{ previewId: "p1", userId: "u1" }];
      if (text.includes("ORDER BY d DESC")) {
        return [
          {
            paidPreviewId: "p1",
            refundId: "r1",
            bucket: "refunded",
            d,
            amount: "49",
          },
          {
            paidPreviewId: "p2",
            refundId: "r2",
            bucket: "refunded",
            d,
            amount: "49",
          },
        ];
      }
      return [];
    });
    const preview = (id: string) => ({
      id,
      userId: "c1",
      status: "REFUNDED",
      razorpayPaymentId: "pay_1",
      heldOrderId: null,
      expiresAt: null,
      invoiceNumber: null,
      invoiceGstin: null,
      invoiceGstRate: null,
      buyerState: null,
      fee: D(49),
      orderSession: {
        childName: "Mira",
        notificationEmail: null,
        comic: { title: "Moon Tale" },
        order: null,
      },
    });
    prismaMock.paidPreview.findMany.mockResolvedValue([
      preview("p1"),
      preview("p2"),
    ]);
    prismaMock.paidPreviewRefund.findMany.mockResolvedValue([
      {
        id: "r1",
        status: "PROCESSED",
        razorpayPaymentId: "pay_1",
        failureReason: null,
      },
      {
        id: "r2",
        status: "FAILED",
        razorpayPaymentId: "pay_1",
        failureReason: "Bank said no",
      },
    ]);
    prismaMock.user.findMany.mockImplementation(async (args: any) =>
      args.where.id.in.includes("u1")
        ? [{ id: "u1", name: "Priya", email: "p@example.com" }]
        : [{ id: "c1", name: "Asha", email: "a@example.com" }]
    );

    const { rows } = await listPaidPreviewRecords(
      "preview-refunds",
      "all",
      undefined,
      undefined,
      PAGING
    );
    expect(
      rows.map((r) => [
        r.id,
        r.customerName,
        r.amount,
        r.refund!.by,
        r.refund!.reason,
        r.refund!.failureReason,
      ])
    ).toEqual([
      ["r1", "Asha", "49.00", "Priya", "Unused fee refunded by staff", null],
      ["r2", "Asha", "49.00", null, null, "Bank said no"],
    ]);
  });
});

describe("the request", () => {
  function call(query: Record<string, string>) {
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const next = vi.fn();
    const done = listRevenueRecordsHandler(
      { query } as never,
      { status } as never,
      next
    );
    return { done, status, json, next };
  }

  it("refuses a figure that belongs to another list, and a figure on a book list", async () => {
    for (const query of [
      { kind: "preview-revenue", bucket: "refunded" },
      { kind: "preview-refunds", bucket: "held" },
      { kind: "book-revenue", bucket: "held" },
    ]) {
      const c = call({ range: "30d", ...query });
      await c.done;
      expect(
        (c.next.mock.calls[0]?.[0] as { statusCode: number }).statusCode
      ).toBe(400);
    }
    expect(prismaMock.order.groupBy).not.toHaveBeenCalled();
  });

  it("refuses an unknown list, a bad date window and a page size past the cap", async () => {
    const queries: Record<string, string>[] = [
      { kind: "everything" },
      { kind: "book-revenue", from: "2026-12-10" },
      { kind: "book-revenue", pageSize: "101" },
      {},
    ];
    for (const query of queries) {
      const c = call({ range: "30d", ...query });
      await c.done;
      expect(
        (c.next.mock.calls[0]?.[0] as { statusCode: number }).statusCode
      ).toBe(400);
    }
  });

  it("answers in the usual envelope", async () => {
    const c = call({ kind: "book-revenue", range: "7d" });
    // asyncHandler does not hand its promise back, so wait for the answer itself.
    await vi.waitFor(() => expect(c.status).toHaveBeenCalledWith(200));
    expect(c.next).not.toHaveBeenCalled();
    expect(c.json.mock.calls[0]![0]).toMatchObject({
      success: true,
      data: { kind: "book-revenue", range: "7d" },
    });
  });
});

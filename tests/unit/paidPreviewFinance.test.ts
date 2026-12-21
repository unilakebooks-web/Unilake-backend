// The paid preview money on the admin overview: the buckets and their dates, the tax split against
// the invoice's own split, the book value with a credit, the reconciliation and the tax report.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  paidPreview: {
    findMany: vi.fn(),
    aggregate: vi.fn(),
    groupBy: vi.fn(),
  },
  order: {
    findMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
    fields: { amount: "amount-column" },
  },
  orderRefund: { groupBy: vi.fn() },
  feedback: { count: vi.fn() },
  contactEnquiry: { count: vi.fn() },
  $queryRaw: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));

import { Prisma } from "../../src/generated/prisma/client.js";
import {
  buildReconciliation,
  exportPreviewTaxReportCsv,
  getPaidPreviewMoney,
  taxOfLapsedFee,
} from "../../src/services/paidPreviewFinance.service.js";
import { getStatsSummary } from "../../src/services/stats.service.js";
import { splitInclusiveTax } from "../../src/utils/paidPreview.js";

const D = (n: number | string) => new Prisma.Decimal(n);
const at = (iso: string) => new Date(iso);
const GST = { invoiceGstin: "09AAAAA0000A1Z5", invoiceGstRate: D(18) };

const row = (over: Record<string, unknown>) => ({
  status: "PAID",
  fee: D(49),
  paidAt: at("2027-01-05T06:00:00Z"),
  lapsedAt: null,
  refundedAt: null,
  invoiceGstin: null,
  invoiceGstRate: null,
  buyerState: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.paidPreview.aggregate.mockResolvedValue({
    _sum: { fee: null },
    _min: { expiresAt: null },
  });
  prismaMock.paidPreview.groupBy.mockResolvedValue([]);
});

describe("the four buckets", () => {
  it("puts each purchase in one bucket, by that bucket's own date", async () => {
    const since = at("2027-01-01T00:00:00Z");
    prismaMock.paidPreview.findMany.mockResolvedValue([
      row({ status: "PAID", paidAt: at("2027-01-05T00:00:00Z") }),
      row({ status: "PAID", paidAt: at("2026-12-01T00:00:00Z") }),
      row({ status: "APPLIED", paidAt: at("2027-01-06T00:00:00Z") }),
      // Paid long ago, lapsed in the range: counts in the range as taxable, by the lapse day.
      row({
        status: "LAPSED",
        paidAt: at("2026-12-01T00:00:00Z"),
        lapsedAt: at("2027-01-02T00:00:00Z"),
        ...GST,
      }),
      // Paid in the range, refunded after it: by the refund day only.
      row({
        status: "REFUNDED",
        paidAt: at("2026-12-20T00:00:00Z"),
        refundedAt: at("2027-01-08T00:00:00Z"),
      }),
      row({
        status: "REFUNDED",
        paidAt: at("2027-01-03T00:00:00Z"),
        refundedAt: at("2026-12-31T00:00:00Z"),
      }),
    ]);
    prismaMock.paidPreview.aggregate.mockResolvedValue({
      _min: { expiresAt: at("2027-02-04T00:00:00Z") },
    });

    const money = await getPaidPreviewMoney(since);
    expect(money.range.held).toEqual({ count: 1, amount: D(49) });
    expect(money.range.used.count).toBe(1);
    expect(money.range.taxable.count).toBe(1);
    expect(money.range.refunded.count).toBe(1);
    expect(money.lifetime.held.count).toBe(2);
    expect(money.lifetime.refunded.count).toBe(2);
    // Every purchase is counted once across the buckets.
    const total = (b: typeof money.lifetime) =>
      b.held.count + b.used.count + b.taxable.count + b.refunded.count;
    expect(total(money.lifetime)).toBe(6);
    expect(money.nextHeldUntil).toEqual(at("2027-02-04T00:00:00Z"));
  });

  it("follows a purchase from held to used, to lapsed, to refunded", async () => {
    const stages = [
      row({ status: "PAID" }),
      row({ status: "APPLIED" }),
      row({ status: "LAPSED", lapsedAt: at("2027-02-04T00:00:00Z"), ...GST }),
      row({ status: "REFUNDED", refundedAt: at("2027-02-05T00:00:00Z") }),
    ];
    const keys = [];
    for (const stage of stages) {
      prismaMock.paidPreview.findMany.mockResolvedValue([stage]);
      const { lifetime } = await getPaidPreviewMoney(null);
      keys.push(
        (["held", "used", "taxable", "refunded"] as const).filter(
          (k) => lifetime[k].count === 1
        )
      );
    }
    expect(keys).toEqual([["held"], ["used"], ["taxable"], ["refunded"]]);
  });

  it("leaves out a row with no date for its bucket", async () => {
    prismaMock.paidPreview.findMany.mockResolvedValue([
      row({ status: "LAPSED", lapsedAt: null }),
    ]);
    const { lifetime } = await getPaidPreviewMoney(null);
    expect(lifetime.taxable.count).toBe(0);
  });
});

describe("the tax of lapsed fees", () => {
  it("matches the invoice's own split, CGST and SGST in the seller's state", () => {
    const tax = taxOfLapsedFee({ fee: D(49), ...GST, buyerState: "Uttar Pradesh" });
    const split = splitInclusiveTax(D(49), D(18), "Uttar Pradesh");
    expect(tax.taxable).toEqual(split.taxable);
    expect(tax.cgst).toEqual(split.lines[0]!.amount);
    expect(tax.sgst).toEqual(split.lines[1]!.amount);
    expect(tax.igst.toFixed(2)).toBe("0.00");
    expect(tax.taxable.plus(tax.gst).toFixed(2)).toBe("49.00");
    expect(tax.gst.toFixed(2)).toBe("7.48");
  });

  it("uses IGST for another state and nothing for a receipt without GSTIN", () => {
    const igst = taxOfLapsedFee({ fee: D(49), ...GST, buyerState: "Kerala" });
    expect(igst.igst.toFixed(2)).toBe("7.47");
    expect(igst.cgst.toFixed(2)).toBe("0.00");
    const plain = taxOfLapsedFee({
      fee: D(49),
      invoiceGstin: null,
      invoiceGstRate: null,
      buyerState: "Kerala",
    });
    expect(plain.gst.toFixed(2)).toBe("0.00");
    expect(plain.taxable.toFixed(2)).toBe("49.00");
  });

  it("totals taxable value and GST per purchase", async () => {
    prismaMock.paidPreview.findMany.mockResolvedValue([
      row({ status: "LAPSED", lapsedAt: at("2027-01-02T00:00:00Z"), buyerState: "Kerala", ...GST }),
      row({ status: "LAPSED", lapsedAt: at("2027-01-03T00:00:00Z"), buyerState: null, ...GST }),
      row({ status: "LAPSED", lapsedAt: at("2027-01-04T00:00:00Z") }),
    ]);
    const { lifetime } = await getPaidPreviewMoney(null);
    expect(lifetime.taxable.count).toBe(3);
    expect(lifetime.taxable.amount.toFixed(2)).toBe("147.00");
    expect(lifetime.taxable.gst.toFixed(2)).toBe("14.95");
    expect(lifetime.taxable.taxableValue.toFixed(2)).toBe("132.05");
  });
});

describe("the reconciliation", () => {
  it("ties cash less refunds to book sales plus the fees kept", async () => {
    prismaMock.paidPreview.findMany.mockResolvedValue([
      row({ status: "PAID" }),
      row({ status: "APPLIED" }),
      row({ status: "LAPSED", lapsedAt: at("2027-01-02T00:00:00Z"), ...GST }),
      row({ status: "REFUNDED", refundedAt: at("2027-01-08T00:00:00Z") }),
    ]);
    const { lifetime } = await getPaidPreviewMoney(null);
    // One book: Rs 500 paid now plus the Rs 49 fee used on it, Rs 100 of it refunded.
    const rec = buildReconciliation({
      orderCash: D(500),
      orderRefunds: D(100),
      bookSales: D(449),
      lifetime,
    });
    expect(rec.received.toFixed(2)).toBe("696.00");
    expect(rec.refunds.toFixed(2)).toBe("149.00");
    expect(rec.feesKept.toFixed(2)).toBe("98.00");
    expect(rec.difference.toFixed(2)).toBe("0.00");
  });
});

describe("the overview figures", () => {
  function setUpSummary() {
    prismaMock.order.groupBy.mockImplementation(async (args: any) => {
      if (args.by[0] !== "currency") return [];
      if (args.where.refundedAmount?.gt !== undefined) return [];
      return [
        {
          currency: "INR",
          _sum: { amount: D(1000), refundedAmount: D(100), previewAdvance: D(49) },
          _count: 2,
        },
      ];
    });
    prismaMock.orderRefund.groupBy.mockResolvedValue([]);
    prismaMock.order.count.mockResolvedValue(0);
    prismaMock.order.findMany.mockResolvedValue([]);
    prismaMock.feedback.count.mockResolvedValue(0);
    prismaMock.contactEnquiry.count.mockResolvedValue(0);
    prismaMock.$queryRaw.mockResolvedValue([]);
  }

  it("counts a book bought with a credit at its full value", async () => {
    setUpSummary();
    prismaMock.paidPreview.findMany.mockResolvedValue([]);
    const summary = await getStatsSummary("all" as never);
    // 1000 charged - 100 refunded + 49 already paid; the average uses the same value.
    expect(summary.revenue[0]).toMatchObject({
      total: "949.00",
      orderCount: 2,
      averageOrderValue: "474.50",
    });
    expect(summary.lifetime[0]!.total).toBe("949.00");
  });

  it("shows the money buckets and refunded fees beside the order refunds", async () => {
    setUpSummary();
    prismaMock.paidPreview.findMany.mockResolvedValue([
      row({ status: "REFUNDED", refundedAt: at("2027-01-08T00:00:00Z") }),
      row({ status: "LAPSED", lapsedAt: at("2027-01-02T00:00:00Z"), buyerState: "Kerala", ...GST }),
    ]);
    const { paidPreviews, refunded } = await getStatsSummary("all" as never);
    expect(refunded).toEqual([]);
    expect(paidPreviews.money.lifetime.refunded).toEqual({ count: 1, amount: "49.00" });
    expect(paidPreviews.money.lifetime.taxable).toEqual({
      count: 1,
      amount: "49.00",
      taxableValue: "41.53",
      gst: "7.47",
    });
    expect(paidPreviews.money.reconciliation.difference).toBeDefined();
  });
});

describe("the tax report", () => {
  it("lists lapsed invoices with the split and a total, and asks for the India days", async () => {
    prismaMock.paidPreview.findMany.mockResolvedValue([
      {
        fee: D(49),
        invoiceNumber: "PRV-26-00001",
        invoiceIssuedAt: at("2027-01-02T08:00:00Z"),
        buyerState: "Kerala",
        ...GST,
      },
      {
        fee: D(49),
        invoiceNumber: "PRV-26-00002",
        invoiceIssuedAt: at("2027-01-03T08:00:00Z"),
        buyerState: "Uttar Pradesh",
        ...GST,
      },
    ]);
    const csv = await exportPreviewTaxReportCsv("2027-01-01", "2027-01-31");
    const lines = csv.replace("\uFEFF", "").trim().split("\r\n");
    expect(lines[0]).toBe(
      "Invoice number,Issue date,Buyer state,Taxable value,CGST,SGST,IGST,Total"
    );
    expect(lines[1]).toBe("PRV-26-00001,2027-01-02,Kerala,41.53,0.00,0.00,7.47,49.00");
    expect(lines[2]).toBe(
      "PRV-26-00002,2027-01-03,Uttar Pradesh,41.52,3.74,3.74,0.00,49.00"
    );
    const where = prismaMock.paidPreview.findMany.mock.calls[0]![0].where;
    expect(where.status).toBe("LAPSED");
    expect(where.invoiceIssuedAt.gte).toEqual(at("2026-12-31T18:30:00Z"));
    expect(where.invoiceIssuedAt.lt).toEqual(at("2027-01-31T18:30:00Z"));
  });

  it("quotes a buyer state that could be read as a formula", async () => {
    prismaMock.paidPreview.findMany.mockResolvedValue([
      {
        fee: D(49),
        invoiceNumber: "PRV-26-00003",
        invoiceIssuedAt: at("2027-01-02T08:00:00Z"),
        buyerState: "=cmd",
        ...GST,
      },
    ]);
    const csv = await exportPreviewTaxReportCsv("2027-01-01", "2027-01-31");
    expect(csv).toContain(",'=cmd,");
  });
});

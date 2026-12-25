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
  billingDocument: { findMany: vi.fn() },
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
import { getStatsSummary, getStatsTimeseries } from "../../src/services/stats.service.js";
import { taxReportQuerySchema } from "../../src/validators/paidPreview.schema.js";
import { splitInclusiveTax } from "../../src/utils/paidPreview.js";

const D = (n: number | string) => new Prisma.Decimal(n);
const at = (iso: string) => new Date(iso);
const GST = { invoiceGstin: "09AAAAA0000A1Z5", invoiceGstRate: D(18) };

// A row of the grouped query: how many purchases of this fee are in a bucket, in the range and all time.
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
const TAXED = { hasGstin: true, rate: D(18) };

/** The SQL text of the grouped query, to check the rules written in it. */
async function moneySql() {
  prismaMock.$queryRaw.mockResolvedValue([]);
  await getPaidPreviewMoney(at("2027-01-01T00:00:00Z"));
  return (prismaMock.$queryRaw.mock.calls[0]![0] as Prisma.Sql).sql.replace(/\s+/g, " ");
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.paidPreview.aggregate.mockResolvedValue({ _min: { expiresAt: null } });
  prismaMock.paidPreview.groupBy.mockResolvedValue([]);
  prismaMock.$queryRaw.mockResolvedValue([]);
  prismaMock.billingDocument.findMany.mockResolvedValue([]);
});

describe("the buckets", () => {
  it("takes the tax of a lapsed fee from its Tax Invoice when it has one", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      group("taxable", 2, 1, { invTaxable: D("41.53"), invGst: D("7.48") }),
    ]);
    const { range, lifetime } = await getPaidPreviewMoney(null);
    expect(lifetime.taxable.taxableValue.toFixed(2)).toBe("83.06");
    expect(lifetime.taxable.gst.toFixed(2)).toBe("14.96");
    expect(range.taxable.taxableValue.toFixed(2)).toBe("41.53");
  });

  it("counts the range and all time apart and returns the next hold to end", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      group("held", 2, 1),
      group("used", 1),
      group("taxable", 1, 1, { ...TAXED, state: "Kerala" }),
      group("refunded", 2, 1),
      group("refundPending", 1, 0),
      group("lostDispute", 1, 0),
    ]);
    prismaMock.paidPreview.aggregate.mockResolvedValue({
      _min: { expiresAt: at("2027-02-04T00:00:00Z") },
    });
    const money = await getPaidPreviewMoney(at("2027-01-01T00:00:00Z"));
    expect(money.range.held).toEqual({ count: 1, amount: D(49) });
    expect(money.lifetime.held).toEqual({ count: 2, amount: D(98) });
    expect(money.range.refunded.count).toBe(1);
    expect(money.range.refundPending.count).toBe(0);
    expect(money.lifetime.refundPending.count).toBe(1);
    expect(money.lifetime.lostDispute.amount.toFixed(2)).toBe("49.00");
    expect(money.nextHeldUntil).toEqual(at("2027-02-04T00:00:00Z"));
  });

  it("asks only for the paid statuses and dates each bucket by its own day", async () => {
    const sql = await moneySql();
    expect(sql).toContain("p.status::text IN ('PAID', 'APPLIED', 'LAPSED', 'REFUNDED')");
    expect(sql).toContain(`WHEN 'LAPSED' THEN p."lapsedAt" WHEN 'REFUNDED' THEN p."refundedAt" ELSE p."paidAt"`);
    // One bucket per purchase: a CASE with a single result, never a join that repeats rows.
    expect(sql).toContain("LEFT JOIN orders o ON o.id = p.\"heldOrderId\" AND p.status::text = 'APPLIED'");
  });

  it("counts a fee as refunded only once the provider accepted the refund of that fee payment", async () => {
    const sql = await moneySql();
    expect(sql).toContain(
      `CASE WHEN r.status::text IN ('PENDING', 'PROCESSED') THEN 'refunded' ELSE 'refundPending' END AS bucket`
    );
    // The refund rows are matched to the fee payments of the purchase: its current payment, or an
    // earlier one written down when it was bought again. A refund of any other payment is left out.
    expect(sql).toContain(
      `WHERE r."razorpayPaymentId" = p."razorpayPaymentId" OR ('pay:' || r."razorpayPaymentId") = ANY(p."supersededRazorpayOrderIds")`
    );
    // A refunded purchase counts from its refund rows; it is on its own row only without one.
    expect(sql).toContain(`NOT ( p.status::text = 'REFUNDED' AND EXISTS ( SELECT 1 FROM paid_preview_refunds r WHERE r."paidPreviewId" = p.id AND r."razorpayPaymentId" = p."razorpayPaymentId" ) )`);
    expect(sql).toContain("UNION ALL");
  });

  it("shows a second refund that is only requested next to an earlier one that was paid out", async () => {
    // Bought, refunded (paid out), bought again, refunded again (requested): two fee payments, two
    // refunds, each once, and the open one is not hidden by the earlier one.
    prismaMock.$queryRaw.mockResolvedValue([
      group("refunded", 1),
      group("refundPending", 1),
    ]);
    const { lifetime } = await getPaidPreviewMoney(null);
    expect(lifetime.refunded.count).toBe(1);
    expect(lifetime.refundPending).toEqual({ count: 1, amount: D(49) });
    const rec = buildReconciliation({
      orderCash: D(0),
      orderRefunds: D(0),
      bookSales: D(0),
      lifetime,
    });
    // Both fees were received, one was given back: Rs 49 is still held and is reported as owed.
    expect(rec.received.toFixed(2)).toBe("98.00");
    expect(rec.refunds.toFixed(2)).toBe("49.00");
    expect(rec.feesKept.toFixed(2)).toBe("49.00");
    expect(lifetime.refundPending.count).toBeGreaterThan(0);
  });

  it("keeps a fee used on a book that is out of the book sales in held, so the line ties", async () => {
    const sql = await moneySql();
    // The same rule the book sales use: a paid status and not refunded in full (an amount of 0
    // with a fee already paid counts as refunded in full).
    expect(sql).toContain(`AND o."refundedAmount" < o.amount THEN 'used' ELSE 'held'`);
    expect(sql).toContain("o.status::text IN (?");
  });

  it("follows a purchase from held to used, to lapsed, to refunded", async () => {
    const stages = ["held", "used", "taxable", "refunded"];
    const seen = [];
    for (const bucket of stages) {
      prismaMock.$queryRaw.mockResolvedValue([group(bucket, 1)]);
      const { lifetime } = await getPaidPreviewMoney(null);
      seen.push(
        (Object.keys(lifetime) as (keyof typeof lifetime)[]).filter((k) => lifetime[k].count === 1)
      );
    }
    expect(seen).toEqual([["held"], ["used"], ["taxable"], ["refunded"]]);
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

  it("totals taxable value and GST per purchase, counting each group", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      group("taxable", 2, 2, { ...TAXED, state: "Kerala" }),
      group("taxable", 1, 1, { ...TAXED, state: null }),
      group("taxable", 1, 1),
    ]);
    const { lifetime } = await getPaidPreviewMoney(null);
    expect(lifetime.taxable.count).toBe(4);
    expect(lifetime.taxable.amount.toFixed(2)).toBe("196.00");
    // 2 x 7.47 (IGST) + 7.48 (CGST + SGST); the receipt without GSTIN carries none.
    expect(lifetime.taxable.gst.toFixed(2)).toBe("22.42");
    expect(lifetime.taxable.taxableValue.toFixed(2)).toBe("173.58");
  });
});

describe("the reconciliation", () => {
  it("ties cash less refunds to book sales plus the fees kept", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      group("held", 1),
      group("used", 1),
      group("taxable", 1, 1, TAXED),
      group("refunded", 1),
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

  it("keeps a refund that failed or is only requested in what is kept, and a lost dispute in refunds", async () => {
    prismaMock.$queryRaw.mockResolvedValue([group("refundPending", 1), group("lostDispute", 1)]);
    const { lifetime } = await getPaidPreviewMoney(null);
    const rec = buildReconciliation({
      orderCash: D(0),
      orderRefunds: D(0),
      bookSales: D(0),
      lifetime,
    });
    expect(rec.feesKept.toFixed(2)).toBe("49.00");
    expect(rec.refunds.toFixed(2)).toBe("49.00");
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
    const rows = [
      group("refunded", 1),
      group("refundPending", 1, 1),
      group("taxable", 1, 1, { ...TAXED, state: "Kerala" }),
    ];
    prismaMock.$queryRaw.mockImplementation(async (query: Prisma.Sql) =>
      query.sql.includes("allCount") ? rows : []
    );
    const { paidPreviews, refunded } = await getStatsSummary("all" as never);
    expect(refunded).toEqual([]);
    expect(paidPreviews.money.lifetime.refunded).toEqual({ count: 1, amount: "49.00" });
    expect(paidPreviews.money.lifetime.refundPending).toEqual({ count: 1, amount: "49.00" });
    expect(paidPreviews.money.lifetime.taxable).toEqual({
      count: 1,
      amount: "49.00",
      taxableValue: "41.53",
      gst: "7.47",
    });
    expect(paidPreviews.money.reconciliation.difference).toBeDefined();
  });

  it("has no fee revenue fields any more", async () => {
    setUpSummary();
    const { paidPreviews } = await getStatsSummary("all" as never);
    expect(paidPreviews).not.toHaveProperty("revenue");
    expect(paidPreviews).not.toHaveProperty("lifetimeRevenue");
  });
});

describe("the day of an order on the chart", () => {
  it("turns the stored UTC time into India time before cutting the day, as the fees do", async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    await getStatsTimeseries("30d" as never);
    const sql = (prismaMock.$queryRaw.mock.calls[0]![0] as Prisma.Sql).sql.replace(/\s+/g, " ");
    // 18:33 UTC is 00:03 the next day in India: the stored value must be read as UTC first.
    expect(sql).toContain(`(o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ?`);
    expect(sql).toContain(`o.amount - o."refundedAmount" + o."previewAdvance" AS "revenue"`);
    // A fee is no part of the book sales bar.
    expect(sql).toContain("0, 0, p.fee");
  });
});

describe("the tax report", () => {
  const invoice = (over: Record<string, unknown>) => ({
    fee: D(49),
    invoiceNumber: "PRV-26-00001",
    invoiceIssuedAt: at("2027-01-02T08:00:00Z"),
    buyerState: "Kerala",
    ...GST,
    ...over,
  });
  const read = async (rows: Record<string, unknown>[]) => {
    prismaMock.paidPreview.findMany.mockResolvedValue(rows);
    const csv = await exportPreviewTaxReportCsv("2027-01-01", "2027-01-31");
    return csv.replace("\uFEFF", "").trim().split("\r\n");
  };

  it("lists invoices and receipts in invoice order with a totals row, and asks for the India days", async () => {
    const lines = await read([
      invoice({}),
      invoice({ invoiceNumber: "PRV-26-00002", invoiceIssuedAt: at("2027-01-03T08:00:00Z"), buyerState: "Uttar Pradesh" }),
      invoice({ invoiceNumber: "PRV-26-00003", invoiceGstin: null, invoiceGstRate: null, buyerState: null }),
    ]);
    expect(lines[0]).toBe(
      "Invoice number,Type,Issue date,Buyer state,Place of supply note,Taxable value,CGST,SGST,IGST,Round off,Total"
    );
    expect(lines[1]).toBe("PRV-26-00001,Tax invoice,2027-01-02,Kerala,,41.53,0.00,0.00,7.47,0.00,49.00");
    expect(lines[2]).toBe("PRV-26-00002,Tax invoice,2027-01-03,Uttar Pradesh,,41.52,3.74,3.74,0.00,0.00,49.00");
    // A receipt has no tax and says why its place of supply is blank.
    expect(lines[3]).toBe(
      'PRV-26-00003,Receipt,2027-01-02,,"State not given, treated as Uttar Pradesh",49.00,0.00,0.00,0.00,0.00,49.00'
    );
    // Taxable value, taxes and total add up over the documents.
    expect(lines[4]).toBe("Total,3 documents,,,,132.05,3.74,3.74,7.47,0.00,147.00");
    const call = prismaMock.paidPreview.findMany.mock.calls[0]![0];
    expect(call.orderBy).toEqual({ invoiceNumber: "asc" });
    expect(call.where.status).toBe("LAPSED");
    // Receipts are in: no GSTIN condition.
    expect(call.where).not.toHaveProperty("invoiceGstin");
    expect(call.where.invoiceIssuedAt.gte).toEqual(at("2026-12-31T18:30:00Z"));
    expect(call.where.invoiceIssuedAt.lt).toEqual(at("2027-01-31T18:30:00Z"));
  });

  it("has only a totals row when nothing was issued", async () => {
    const lines = await read([]);
    expect(lines[1]).toBe("Total,0 documents,,,,0.00,0.00,0.00,0.00,0.00,0.00");
  });

  it("quotes a buyer state that could be read as a formula", async () => {
    const lines = await read([invoice({ buyerState: "=cmd" })]);
    expect(lines[1]).toContain(",'=cmd,");
  });

  it("adds the Tax Invoices of the new numbering from the billing documents, in the totals too", async () => {
    prismaMock.billingDocument.findMany.mockResolvedValue([
      {
        serial: "INV-26-27-00001",
        issueDateIst: at("2027-01-24T00:00:00Z"),
        stateName: "Karnataka",
        taxableValue: D("41.53"),
        cgst: D("0.00"),
        sgst: D("0.00"),
        igst: D("7.48"),
        roundOff: D("-0.01"),
        grandTotal: D("49.00"),
      },
    ]);
    const lines = await read([invoice({})]);
    expect(lines[2]).toBe(
      "INV-26-27-00001,Tax invoice,2027-01-24,Karnataka,,41.53,0.00,0.00,7.48,-0.01,49.00"
    );
    expect(lines[3]).toBe("Total,2 documents,,,,83.06,0.00,0.00,14.95,-0.01,98.00");
    // Every row adds up: taxable value, the taxes and the round off give the total.
    for (const line of lines.slice(1)) {
      const cells = line.split(",");
      const [taxable, cgst, sgst, igst, roundOff, total] = cells.slice(-6).map(Number);
      expect(taxable! + cgst! + sgst! + igst! + roundOff!).toBeCloseTo(total!, 2);
    }
    const call = prismaMock.billingDocument.findMany.mock.calls[0]![0];
    expect(call.where).toMatchObject({ docType: "INV", status: "ISSUED" });
    expect(call.where.issueDateIst.gte).toEqual(at("2027-01-01T00:00:00Z"));
    expect(call.where.issueDateIst.lte).toEqual(at("2027-01-31T00:00:00Z"));
  });
});

describe("the tax report dates", () => {
  const ok = (from: string, to: string) => taxReportQuerySchema.safeParse({ from, to });
  const message = (from: string, to: string) => {
    const result = ok(from, to);
    return result.success ? null : result.error.issues[0]!.message;
  };

  it("accepts a real range and refuses days that do not exist", () => {
    expect(ok("2027-01-01", "2027-01-31").success).toBe(true);
    expect(ok("2028-02-29", "2028-03-01").success).toBe(true);
    expect(message("2026-02-31", "2026-03-05")).toBe("Enter real dates, for example 2027-01-31");
    expect(message("2027-01-01", "2027-13-01")).toBe("Enter real dates, for example 2027-01-31");
  });

  it("refuses a backwards range and one over 400 days", () => {
    expect(message("2027-02-01", "2027-01-01")).toBe("The first day cannot be after the last day");
    expect(ok("2026-01-01", "2027-02-05").success).toBe(true);
    expect(message("2026-01-01", "2027-02-06")).toBe("Choose at most 400 days at a time");
  });
});

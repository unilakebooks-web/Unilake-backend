// The paid preview money, split by what it is for the books and for tax. A purchase sits in exactly
// one bucket, the one of its status now, and each bucket has one date:
//   held          paid and unused (also fees past their days that the daily sweep has not invoiced
//                 yet, fees under dispute, and fees used on a book that was then taken out of the
//                 book sales), by the day it was paid
//   used          used on a book that is in the book sales, by the day it was paid
//   taxable       not used within the days, by the day it lapsed (its own tax invoice)
//   refunded      given back to the customer: the refund was accepted by the payment provider
//   refundPending a refund that was asked for but is only requested or failed
//   lostDispute   taken back by the bank after a lost dispute
// Refunds are counted from the refund rows of the fee payments, each on the day it was asked
// for, so a purchase refunded, bought again and refunded again has two refunds.

import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { REVENUE_STATUSES } from "../config/stats.js";
import { splitInclusiveTax } from "../utils/paidPreview.js";

const ZERO = () => new Prisma.Decimal(0);

type Part = { count: number; amount: Prisma.Decimal };
export type PreviewMoneyBuckets = {
  held: Part;
  used: Part;
  taxable: Part & { taxableValue: Prisma.Decimal; gst: Prisma.Decimal };
  refunded: Part;
  refundPending: Part;
  lostDispute: Part;
};

type LapsedRow = {
  fee: Prisma.Decimal;
  invoiceGstin: string | null;
  invoiceGstRate: Prisma.Decimal | null;
  buyerState: string | null;
};

/**
 * The tax split of one lapsed fee, the same split the invoice prints. A receipt without a GSTIN or
 * a rate carries no tax.
 */
export function taxOfLapsedFee(row: LapsedRow) {
  if (!row.invoiceGstin || !row.invoiceGstRate) {
    return {
      taxable: row.fee,
      cgst: ZERO(),
      sgst: ZERO(),
      igst: ZERO(),
      gst: ZERO(),
    };
  }
  const split = splitInclusiveTax(row.fee, row.invoiceGstRate, row.buyerState);
  const amountOf = (prefix: string) =>
    split.lines
      .filter((line) => line.label.startsWith(prefix))
      .reduce((sum, line) => sum.plus(line.amount), ZERO());
  const cgst = amountOf("CGST");
  const sgst = amountOf("SGST");
  const igst = amountOf("IGST");
  return {
    taxable: split.taxable,
    cgst,
    sgst,
    igst,
    gst: cgst.plus(sgst).plus(igst),
  };
}

/** A bucket for a response: the count and the money as a fixed-2 string. */
export function moneyPartOut(part: Part) {
  return { count: part.count, amount: part.amount.toFixed(2) };
}

type MoneyRawRow = {
  bucket: keyof PreviewMoneyBuckets;
  fee: Prisma.Decimal | string;
  hasGstin: boolean;
  rate: Prisma.Decimal | string | null;
  state: string | null;
  allCount: number;
  rangeCount: number;
  /** The Tax Invoice of the new numbering, when the lapsed fee has one: its own figures are used. */
  invTaxable?: Prisma.Decimal | string | null;
  invGst?: Prisma.Decimal | string | null;
};

const emptyBuckets = (): PreviewMoneyBuckets => ({
  held: { count: 0, amount: ZERO() },
  used: { count: 0, amount: ZERO() },
  taxable: { count: 0, amount: ZERO(), taxableValue: ZERO(), gst: ZERO() },
  refunded: { count: 0, amount: ZERO() },
  refundPending: { count: 0, amount: ZERO() },
  lostDispute: { count: 0, amount: ZERO() },
});

/**
 * The buckets for the range (`since` to now) and for all time, and the next hold to end. One
 * grouped query over the purchases and over the refunds of their fee payments (a refund keeps
 * counting after the purchase was bought again): fees are grouped by value (and, for taxable ones, by state and rate) so that the
 * tax of each purchase is worked out once per group exactly as the invoice does it.
 */
export async function getPaidPreviewMoney(since: Date | null, until: Date | null = null) {
  const inRange = since
    ? until
      ? Prisma.sql`d >= ${since} AND d < ${until}`
      : Prisma.sql`d >= ${since}`
    : Prisma.sql`TRUE`;
  const [rows, held] = await Promise.all([
    prisma.$queryRaw<MoneyRawRow[]>(Prisma.sql`
      SELECT bucket, fee, "hasGstin", rate, state, "invTaxable", "invGst",
        COUNT(*)::int AS "allCount",
        (COUNT(*) FILTER (WHERE ${inRange}))::int AS "rangeCount"
      FROM (
        SELECT
          p.fee,
          (p."invoiceGstin" IS NOT NULL AND p.status::text = 'LAPSED') AS "hasGstin",
          CASE WHEN p.status::text = 'LAPSED' THEN p."invoiceGstRate" END AS rate,
          CASE WHEN p.status::text = 'LAPSED' THEN p."buyerState" END AS state,
          CASE WHEN p.status::text = 'LAPSED' THEN inv."taxableValue" END AS "invTaxable",
          CASE WHEN p.status::text = 'LAPSED' THEN inv."cgst" + inv."sgst" + inv."igst" END AS "invGst",
          CASE p.status::text
            WHEN 'PAID' THEN 'held'
            WHEN 'APPLIED' THEN
              CASE WHEN o.id IS NOT NULL
                AND o.status::text IN (${Prisma.join(REVENUE_STATUSES)})
                AND o."refundedAmount" < o.amount
              THEN 'used' ELSE 'held' END
            WHEN 'LAPSED' THEN
            -- A fee given back by a Refund Voucher before the lapse is not a kept, taxable fee.
            -- Two separate lookups, compared as the enum type, so each can use its unique index.
            CASE WHEN EXISTS (
              SELECT 1 FROM billing_documents rfv
              WHERE rfv."docType" = 'RFV'::"BillingDocType" AND rfv.status = 'ISSUED'::"BillingDocStatus"
                AND rfv."paidPreviewId" = p.id
            ) OR EXISTS (
              SELECT 1 FROM billing_documents rfv
              WHERE rfv."docType" = 'RFV'::"BillingDocType" AND rfv.status = 'ISSUED'::"BillingDocStatus"
                AND rfv."linkedDocumentId" = p."receiptDocumentId"
            ) THEN 'refundPending' ELSE 'taxable' END
            ELSE CASE WHEN p."disputeStatus" = 'lost' THEN 'lostDispute' ELSE 'refundPending' END
          END AS bucket,
          CASE p.status::text
            WHEN 'LAPSED' THEN p."lapsedAt"
            WHEN 'REFUNDED' THEN p."refundedAt"
            ELSE p."paidAt"
          END AS d
        FROM paid_previews p
        LEFT JOIN orders o ON o.id = p."heldOrderId" AND p.status::text = 'APPLIED'
        LEFT JOIN billing_documents inv ON inv."docType"::text = 'INV'
          AND inv."paidPreviewId" = p.id AND inv.status::text = 'ISSUED'
        WHERE p.status::text IN ('PAID', 'APPLIED', 'LAPSED', 'REFUNDED')
          AND NOT (
            p.status::text = 'REFUNDED'
            AND EXISTS (
              SELECT 1 FROM paid_preview_refunds r
              WHERE r."paidPreviewId" = p.id AND r."razorpayPaymentId" = p."razorpayPaymentId"
            )
          )
        UNION ALL
        -- A refund of a fee payment, whatever the purchase is now: a purchase bought again keeps
        -- its earlier refund here. A refund of any other payment (one that bought nothing) is
        -- not a fee refund and is left out.
        SELECT
          (r.amount::numeric / 100) AS fee,
          FALSE AS "hasGstin",
          NULL::numeric AS rate,
          NULL::text AS state,
          NULL::numeric AS "invTaxable",
          NULL::numeric AS "invGst",
          CASE WHEN r.status::text IN ('PENDING', 'PROCESSED') THEN 'refunded' ELSE 'refundPending' END AS bucket,
          r."createdAt" AS d
        FROM paid_preview_refunds r
        JOIN paid_previews p ON p.id = r."paidPreviewId"
        WHERE r."razorpayPaymentId" = p."razorpayPaymentId"
          OR ('pay:' || r."razorpayPaymentId") = ANY(p."supersededRazorpayOrderIds")
      ) x
      WHERE d IS NOT NULL
      GROUP BY bucket, fee, "hasGstin", rate, state, "invTaxable", "invGst"
    `),
    prisma.paidPreview.aggregate({
      where: { status: "PAID", expiresAt: { not: null } },
      _min: { expiresAt: true },
    }),
  ]);

  const range = emptyBuckets();
  const lifetime = emptyBuckets();
  for (const row of rows) {
    const fee = new Prisma.Decimal(row.fee);
    const tax =
      row.bucket === "taxable" && row.invTaxable != null
        ? { taxable: new Prisma.Decimal(row.invTaxable), gst: new Prisma.Decimal(row.invGst ?? 0) }
        : row.bucket === "taxable"
        ? taxOfLapsedFee({
            fee,
            invoiceGstin: row.hasGstin ? "x" : null,
            invoiceGstRate: row.rate === null ? null : new Prisma.Decimal(row.rate),
            buyerState: row.state,
          })
        : null;
    for (const [target, count] of [
      [range, row.rangeCount],
      [lifetime, row.allCount],
    ] as const) {
      if (count === 0) continue;
      const part = target[row.bucket];
      part.count += count;
      part.amount = part.amount.plus(fee.times(count));
      if (tax) {
        target.taxable.taxableValue = target.taxable.taxableValue.plus(tax.taxable.times(count));
        target.taxable.gst = target.taxable.gst.plus(tax.gst.times(count));
      }
    }
  }
  return { range, lifetime, nextHeldUntil: held._min.expiresAt };
}

/**
 * One line tying the books to the payment provider, all time, for paid orders that still stand:
 * cash received less refunds, against the book sales plus the fees kept (held, taxable, and
 * refunds not yet paid out). Fees used on books are inside the book sales. Orders that were
 * cancelled or refunded in full are left out on both sides. `difference` should be zero.
 */
export function buildReconciliation(input: {
  orderCash: Prisma.Decimal;
  orderRefunds: Prisma.Decimal;
  bookSales: Prisma.Decimal;
  lifetime: PreviewMoneyBuckets;
}) {
  const { lifetime } = input;
  const feesReceived = lifetime.held.amount
    .plus(lifetime.used.amount)
    .plus(lifetime.taxable.amount)
    .plus(lifetime.refunded.amount)
    .plus(lifetime.refundPending.amount)
    .plus(lifetime.lostDispute.amount);
  const received = input.orderCash.plus(feesReceived);
  const refunds = input.orderRefunds
    .plus(lifetime.refunded.amount)
    .plus(lifetime.lostDispute.amount);
  const net = received.minus(refunds);
  const feesKept = lifetime.held.amount
    .plus(lifetime.taxable.amount)
    .plus(lifetime.refundPending.amount);
  const accounted = input.bookSales.plus(feesKept);
  return { received, refunds, net, bookSales: input.bookSales, feesKept, difference: net.minus(accounted) };
}

// -- Tax report for the accountant ---------------------------------------------

const REPORT_HEADERS = [
  "Invoice number",
  "Type",
  "Issue date",
  "Buyer state",
  "Place of supply note",
  "Taxable value",
  "CGST",
  "SGST",
  "IGST",
  "Round off",
  "Total",
];

const toIstDate = (date: Date) =>
  date.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

function csvCell(value: string): string {
  // A plain number (the round off can be negative) is a number, not a formula to defuse.
  if (/^-?\d+(\.\d+)?$/.test(value)) return value;
  let text = value;
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * The invoices and receipts of fees that lapsed, issued from `from` to `to` (inclusive India days),
 * in invoice number order, then the Tax Invoices of the new numbering, as CSV text with a totals row. A receipt (no GSTIN) is a row of its own
 * with no tax, so the numbers do not jump when the GSTIN setting changes.
 */
export async function exportPreviewTaxReportCsv(
  from: string,
  to: string
): Promise<string> {
  const rows = await prisma.paidPreview.findMany({
    where: {
      status: "LAPSED",
      invoiceNumber: { not: null },
      invoiceIssuedAt: {
        gte: new Date(`${from}T00:00:00+05:30`),
        lt: new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000),
      },
    },
    orderBy: { invoiceNumber: "asc" },
    select: {
      fee: true,
      invoiceNumber: true,
      invoiceIssuedAt: true,
      invoiceGstin: true,
      invoiceGstRate: true,
      buyerState: true,
    },
  });
  // The Tax Invoices of the new numbering, from the billing documents: their own serial, date and figures.
  const documents = await prisma.billingDocument.findMany({
    where: {
      docType: "INV",
      status: "ISSUED",
      issueDateIst: {
        gte: new Date(`${from}T00:00:00Z`),
        lte: new Date(`${to}T00:00:00Z`),
      },
    },
    orderBy: { serial: "asc" },
    select: {
      serial: true,
      issueDateIst: true,
      stateName: true,
      taxableValue: true,
      cgst: true,
      sgst: true,
      igst: true,
      roundOff: true,
      grandTotal: true,
    },
  });
  const total = {
    taxable: ZERO(),
    cgst: ZERO(),
    sgst: ZERO(),
    igst: ZERO(),
    roundOff: ZERO(),
    fee: ZERO(),
  };
  const documentLines = documents.map((doc) => {
    total.taxable = total.taxable.plus(doc.taxableValue);
    total.cgst = total.cgst.plus(doc.cgst);
    total.sgst = total.sgst.plus(doc.sgst);
    total.igst = total.igst.plus(doc.igst);
    total.roundOff = total.roundOff.plus(doc.roundOff);
    total.fee = total.fee.plus(doc.grandTotal);
    return [
      doc.serial,
      "Tax invoice",
      doc.issueDateIst.toISOString().slice(0, 10),
      doc.stateName,
      "",
      doc.taxableValue.toFixed(2),
      doc.cgst.toFixed(2),
      doc.sgst.toFixed(2),
      doc.igst.toFixed(2),
      doc.roundOff.toFixed(2),
      doc.grandTotal.toFixed(2),
    ]
      .map(csvCell)
      .join(",");
  });
  const lines = rows.map((row) => {
    const tax = taxOfLapsedFee(row);
    total.taxable = total.taxable.plus(tax.taxable);
    total.cgst = total.cgst.plus(tax.cgst);
    total.sgst = total.sgst.plus(tax.sgst);
    total.igst = total.igst.plus(tax.igst);
    total.fee = total.fee.plus(row.fee);
    return [
      row.invoiceNumber ?? "",
      row.invoiceGstin ? "Tax invoice" : "Receipt",
      row.invoiceIssuedAt ? toIstDate(row.invoiceIssuedAt) : "",
      row.buyerState ?? "",
      row.buyerState?.trim() ? "" : "State not given, treated as Uttar Pradesh",
      tax.taxable.toFixed(2),
      tax.cgst.toFixed(2),
      tax.sgst.toFixed(2),
      tax.igst.toFixed(2),
      "0.00",
      row.fee.toFixed(2),
    ]
      .map(csvCell)
      .join(",");
  });
  const totals = [
    "Total",
    `${rows.length + documents.length} documents`,
    "",
    "",
    "",
    total.taxable.toFixed(2),
    total.cgst.toFixed(2),
    total.sgst.toFixed(2),
    total.igst.toFixed(2),
    total.roundOff.toFixed(2),
    total.fee.toFixed(2),
  ]
    .map(csvCell)
    .join(",");
  return "\uFEFF" + [REPORT_HEADERS.join(","), ...lines, ...documentLines, totals].join("\r\n") + "\r\n";
}

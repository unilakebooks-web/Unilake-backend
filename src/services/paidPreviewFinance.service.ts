// The paid preview money, split by what it is for the books and for tax. A purchase sits in exactly
// one bucket, the one of its status now, and each bucket has one date:
//   held     paid and unused, by the day it was paid
//   used     used on a paid book, by the day it was paid (already inside the book sales)
//   taxable  not used within the days, by the day it lapsed (its own tax invoice)
//   refunded by the day the refund was made
// A fee that was refunded is in no other bucket.

import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { splitInclusiveTax } from "../utils/paidPreview.js";

const ZERO = () => new Prisma.Decimal(0);

type Part = { count: number; amount: Prisma.Decimal };
export type PreviewMoneyBuckets = {
  held: Part;
  used: Part;
  taxable: Part & { taxableValue: Prisma.Decimal; gst: Prisma.Decimal };
  refunded: Part;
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

function inRange(date: Date | null, since: Date | null): boolean {
  return date !== null && (since === null || date >= since);
}

/** The four buckets for the range (`since` to now) and for all time, and the next hold to end. */
export async function getPaidPreviewMoney(since: Date | null) {
  const [rows, held] = await Promise.all([
    prisma.paidPreview.findMany({
      where: { status: { in: ["PAID", "APPLIED", "LAPSED", "REFUNDED"] } },
      select: {
        status: true,
        fee: true,
        paidAt: true,
        lapsedAt: true,
        refundedAt: true,
        invoiceGstin: true,
        invoiceGstRate: true,
        buyerState: true,
      },
    }),
    prisma.paidPreview.aggregate({
      where: { status: "PAID", expiresAt: { not: null } },
      _min: { expiresAt: true },
    }),
  ]);

  const empty = (): PreviewMoneyBuckets => ({
    held: { count: 0, amount: ZERO() },
    used: { count: 0, amount: ZERO() },
    taxable: {
      count: 0,
      amount: ZERO(),
      taxableValue: ZERO(),
      gst: ZERO(),
    },
    refunded: { count: 0, amount: ZERO() },
  });
  const range = empty();
  const lifetime = empty();
  const add = (part: Part, fee: Prisma.Decimal) => {
    part.count += 1;
    part.amount = part.amount.plus(fee);
  };

  for (const row of rows) {
    const date =
      row.status === "LAPSED"
        ? row.lapsedAt
        : row.status === "REFUNDED"
          ? row.refundedAt
          : row.paidAt;
    if (!date) continue;
    const key =
      row.status === "PAID"
        ? "held"
        : row.status === "APPLIED"
          ? "used"
          : row.status === "LAPSED"
            ? "taxable"
            : "refunded";
    const tax = key === "taxable" ? taxOfLapsedFee(row) : null;
    for (const target of inRange(date, since) ? [range, lifetime] : [lifetime]) {
      add(target[key], row.fee);
      if (tax) {
        target.taxable.taxableValue = target.taxable.taxableValue.plus(
          tax.taxable
        );
        target.taxable.gst = target.taxable.gst.plus(tax.gst);
      }
    }
  }
  return { range, lifetime, nextHeldUntil: held._min.expiresAt };
}

/**
 * One line tying the books to the payment provider, all time: cash received less refunds, against
 * the book sales plus the fees kept (held and taxable; used fees are inside the book sales).
 * `difference` should be zero.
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
    .plus(lifetime.refunded.amount);
  const received = input.orderCash.plus(feesReceived);
  const refunds = input.orderRefunds.plus(lifetime.refunded.amount);
  const net = received.minus(refunds);
  const feesKept = lifetime.held.amount.plus(lifetime.taxable.amount);
  const accounted = input.bookSales.plus(feesKept);
  return { received, refunds, net, bookSales: input.bookSales, feesKept, difference: net.minus(accounted) };
}

// -- Tax report for the accountant ---------------------------------------------

const REPORT_HEADERS = [
  "Invoice number",
  "Issue date",
  "Buyer state",
  "Taxable value",
  "CGST",
  "SGST",
  "IGST",
  "Total",
];

const toIstDate = (date: Date) =>
  date.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

function csvCell(value: string): string {
  let text = value;
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * The invoices of fees that lapsed, issued from `from` to `to` (inclusive India days), as CSV text.
 * Receipts without a GSTIN have no invoice number and are left out: they carry no tax.
 */
export async function exportPreviewTaxReportCsv(
  from: string,
  to: string
): Promise<string> {
  const rows = await prisma.paidPreview.findMany({
    where: {
      status: "LAPSED",
      invoiceNumber: { not: null },
      invoiceGstin: { not: null },
      invoiceIssuedAt: {
        gte: new Date(`${from}T00:00:00+05:30`),
        lt: new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000),
      },
    },
    orderBy: { invoiceIssuedAt: "asc" },
    select: {
      fee: true,
      invoiceNumber: true,
      invoiceIssuedAt: true,
      invoiceGstin: true,
      invoiceGstRate: true,
      buyerState: true,
    },
  });
  const lines = [
    REPORT_HEADERS.join(","),
    ...rows.map((row) => {
      const tax = taxOfLapsedFee(row);
      return [
        row.invoiceNumber ?? "",
        row.invoiceIssuedAt ? toIstDate(row.invoiceIssuedAt) : "",
        row.buyerState ?? "",
        tax.taxable.toFixed(2),
        tax.cgst.toFixed(2),
        tax.sgst.toFixed(2),
        tax.igst.toFixed(2),
        row.fee.toFixed(2),
      ]
        .map(csvCell)
        .join(",");
    }),
  ];
  return "﻿" + lines.join("\r\n") + "\r\n";
}

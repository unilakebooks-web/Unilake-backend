// The four money cards of the admin Revenue screen for one month, the way the accountant's GST billing guide defines them,
// and the line that proves they agree with each other. Read only: nothing is written.
//
//   Card 1  Cash Collected (Net)      by the day the money moved (IST): book payments, advances captured and
//                                     balances paid, less refunds; Razorpay fees on a separate line
//   Card 2  Real Revenue Earned       by the day the document was issued (IST): book bills less credit notes,
//                                     and the taxable value of the tax invoices of lapsed advances
//   Card 3  Open Advances             receipt vouchers whose advance is still waiting (a held liability)
//   Card 4  GST Payable               CGST, SGST and IGST of the tax invoices (bills and receipts add nothing)
//
//   Self check   Books + Tax Invoice totals + Open Advances = Net Cash Collected. An advance paid in an earlier
//                month and settled in this one is in the bills but not in this month's cash, so the advances
//                that were already open when the month began are taken off (zero for a month with none).
//
// The queries take any Prisma client so a test can run them inside a transaction it rolls back.

import { Prisma } from "../../generated/prisma/client.js";
import type { ReportMonth } from "./reportMonth.js";

type Db = Prisma.TransactionClient;

const ZERO = () => new Prisma.Decimal(0);
const money = (value: Prisma.Decimal) => value.toFixed(2);
const dateText = (date: Date) => date.toISOString().slice(0, 10);

type DocGroupRow = {
  docType: string;
  status: string;
  converted: boolean;
  n: number;
  grandTotal: Prisma.Decimal | null;
  cashIn: Prisma.Decimal | null;
  taxableValue: Prisma.Decimal | null;
  cgst: Prisma.Decimal | null;
  sgst: Prisma.Decimal | null;
  igst: Prisma.Decimal | null;
  roundOff: Prisma.Decimal | null;
  fee: Prisma.Decimal | null;
  feeGst: Prisma.Decimal | null;
  withoutFee: number;
};

/** What the month's documents add up to, by type and status. */
export type DocTotals = {
  count: number;
  grandTotal: Prisma.Decimal;
  taxableValue: Prisma.Decimal;
  cgst: Prisma.Decimal;
  sgst: Prisma.Decimal;
  igst: Prisma.Decimal;
  roundOff: Prisma.Decimal;
};

export type GstSummaryFacts = {
  /** Issued documents of the month by type (cancelled ones are left out). */
  issued: Record<"BOS" | "RV" | "INV" | "RFV" | "CN", DocTotals>;
  cash: {
    directBooks: Prisma.Decimal;
    advances: Prisma.Decimal;
    balances: Prisma.Decimal;
    bookRefunds: Prisma.Decimal;
    advanceRefunds: Prisma.Decimal;
    fee: Prisma.Decimal | null;
    feeGst: Prisma.Decimal | null;
    documentsWithoutFee: number;
  };
  openAtEnd: { amount: Prisma.Decimal; count: number };
  openAtStart: { amount: Prisma.Decimal; count: number };
};

const emptyTotals = (): DocTotals => ({
  count: 0,
  grandTotal: ZERO(),
  taxableValue: ZERO(),
  cgst: ZERO(),
  sgst: ZERO(),
  igst: ZERO(),
  roundOff: ZERO(),
});

const DOC_TYPES = ["BOS", "RV", "INV", "RFV", "CN"] as const;

/** The documents issued in the month, grouped, with the cash they brought in. */
async function readDocumentFacts(db: Db, month: ReportMonth) {
  const rows = await db.$queryRaw<DocGroupRow[]>(Prisma.sql`
    SELECT
      "docType"::text AS "docType",
      status::text AS status,
      ("advanceAdjusted" > 0) AS converted,
      COUNT(*)::int AS n,
      SUM("grandTotal") AS "grandTotal",
      SUM(CASE WHEN "docType"::text = 'RV' THEN "grandTotal"
               WHEN "docType"::text = 'BOS' THEN "grandTotal" - "advanceAdjusted"
               ELSE 0 END) AS "cashIn",
      SUM("taxableValue") AS "taxableValue",
      SUM(cgst) AS cgst,
      SUM(sgst) AS sgst,
      SUM(igst) AS igst,
      SUM("roundOff") AS "roundOff",
      SUM("razorpayFee") AS fee,
      SUM("razorpayFeeGst") AS "feeGst",
      (COUNT(*) FILTER (WHERE "docType"::text IN ('RV', 'BOS') AND "razorpayFee" IS NULL))::int AS "withoutFee"
    FROM billing_documents
    WHERE "issueDateIst" >= ${dateText(month.firstDay)}::date
      AND "issueDateIst" < ${dateText(month.nextFirstDay)}::date
    GROUP BY "docType", status, ("advanceAdjusted" > 0)
  `);

  const issued = Object.fromEntries(
    DOC_TYPES.map((type) => [type, emptyTotals()])
  ) as GstSummaryFacts["issued"];
  const cash = {
    directBooks: ZERO(),
    advances: ZERO(),
    balances: ZERO(),
    fee: null as Prisma.Decimal | null,
    feeGst: null as Prisma.Decimal | null,
    documentsWithoutFee: 0,
  };

  for (const row of rows) {
    // The money moved whatever became of the document afterwards, so cash counts cancelled ones too.
    if (row.docType === "RV")
      cash.advances = cash.advances.plus(row.cashIn ?? 0);
    if (row.docType === "BOS") {
      if (row.converted) cash.balances = cash.balances.plus(row.cashIn ?? 0);
      else cash.directBooks = cash.directBooks.plus(row.cashIn ?? 0);
    }
    if (row.fee !== null) cash.fee = (cash.fee ?? ZERO()).plus(row.fee);
    if (row.feeGst !== null)
      cash.feeGst = (cash.feeGst ?? ZERO()).plus(row.feeGst);
    cash.documentsWithoutFee += row.withoutFee;

    // Revenue and tax count issued documents only.
    if (row.status !== "ISSUED") continue;
    const total = issued[row.docType as (typeof DOC_TYPES)[number]];
    if (!total) continue;
    total.count += row.n;
    total.grandTotal = total.grandTotal.plus(row.grandTotal ?? 0);
    total.taxableValue = total.taxableValue.plus(row.taxableValue ?? 0);
    total.cgst = total.cgst.plus(row.cgst ?? 0);
    total.sgst = total.sgst.plus(row.sgst ?? 0);
    total.igst = total.igst.plus(row.igst ?? 0);
    total.roundOff = total.roundOff.plus(row.roundOff ?? 0);
  }
  return { issued, cash };
}

/**
 * Money given back in the month: refunds of orders that have a Bill of Supply, and refunds of the fee payments
 * that have a Receipt Voucher, each on the day it was asked for, once Razorpay accepted it. A refund of anything
 * else (an extra or wrong payment that never became a document) is not in the cash, so it is not taken out.
 */
async function readRefunds(db: Db, month: ReportMonth) {
  const [books, advances] = await Promise.all([
    db.$queryRaw<{ amount: Prisma.Decimal | null }[]>(Prisma.sql`
      SELECT SUM(r.amount) AS amount
      FROM order_refunds r
      WHERE r.status::text IN ('PENDING', 'PROCESSED')
        AND r."createdAt" >= ${month.since} AND r."createdAt" < ${month.until}
        AND EXISTS (
          SELECT 1 FROM billing_documents b
          WHERE b."docType"::text = 'BOS' AND b."orderId" = r."orderId"
        )
    `),
    db.$queryRaw<{ amount: Prisma.Decimal | null }[]>(Prisma.sql`
      SELECT SUM(r.amount)::numeric / 100 AS amount
      FROM paid_preview_refunds r
      WHERE r.status::text IN ('PENDING', 'PROCESSED')
        AND r."createdAt" >= ${month.since} AND r."createdAt" < ${month.until}
        AND EXISTS (
          SELECT 1 FROM billing_documents v
          WHERE v."docType"::text = 'RV' AND v."razorpayPaymentId" = r."razorpayPaymentId"
        )
    `),
  ]);
  return {
    bookRefunds: new Prisma.Decimal(books[0]?.amount ?? 0),
    advanceRefunds: new Prisma.Decimal(advances[0]?.amount ?? 0),
  };
}

/**
 * Receipt vouchers whose advance was still waiting at the start of the day `before` (an IST date): not yet
 * settled by a Bill of Supply or a Tax Invoice, not given back by a Refund Voucher or a refund. A document
 * counts as settling an advance when it points at the voucher or carries the same paid preview.
 */
export async function readOpenAdvances(
  db: Db,
  before: Date,
  beforeInstant: Date
): Promise<{ amount: Prisma.Decimal; count: number }> {
  const [row] = await db.$queryRaw<
    { amount: Prisma.Decimal | null; n: number }[]
  >(Prisma.sql`
    SELECT SUM(rv."grandTotal") AS amount, COUNT(*)::int AS n
    FROM billing_documents rv
    WHERE rv."docType"::text = 'RV'
      AND rv.status::text = 'ISSUED'
      AND rv."issueDateIst" < ${dateText(before)}::date
      AND NOT EXISTS (
        SELECT 1 FROM billing_documents d
        WHERE d."docType"::text IN ('BOS', 'INV', 'RFV')
          AND d."issueDateIst" < ${dateText(before)}::date
          AND (
            d."linkedDocumentId" = rv.id
            OR (rv."paidPreviewId" IS NOT NULL AND d."paidPreviewId" = rv."paidPreviewId")
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM paid_preview_refunds r
        WHERE r."razorpayPaymentId" = rv."razorpayPaymentId"
          AND r.status::text IN ('PENDING', 'PROCESSED')
          AND r."createdAt" < ${beforeInstant}
      )
  `);
  return { amount: new Prisma.Decimal(row?.amount ?? 0), count: row?.n ?? 0 };
}

export async function readGstSummaryFacts(
  db: Db,
  month: ReportMonth
): Promise<GstSummaryFacts> {
  const [docs, refunds, openAtEnd, openAtStart] = await Promise.all([
    readDocumentFacts(db, month),
    readRefunds(db, month),
    readOpenAdvances(db, month.nextFirstDay, month.until),
    readOpenAdvances(db, month.firstDay, month.since),
  ]);
  return {
    issued: docs.issued,
    cash: { ...docs.cash, ...refunds },
    openAtEnd,
    openAtStart,
  };
}

/** The cards and the self check from the facts. Pure: the same facts always give the same answer. */
export function buildGstSummary(label: string, facts: GstSummaryFacts) {
  const { issued, cash } = facts;

  const grossCash = cash.directBooks.plus(cash.advances).plus(cash.balances);
  const refunds = cash.bookRefunds.plus(cash.advanceRefunds);
  const netCash = grossCash.minus(refunds);

  const booksNet = issued.BOS.grandTotal.minus(issued.CN.grandTotal);
  const designerCharges = issued.INV.taxableValue;
  const gstTotal = issued.INV.cgst.plus(issued.INV.sgst).plus(issued.INV.igst);

  const expectedCash = booksNet
    .plus(issued.INV.grandTotal)
    .plus(facts.openAtEnd.amount)
    .minus(facts.openAtStart.amount);
  const difference = netCash.minus(expectedCash);

  return {
    month: label,
    dates: {
      cashCollected: "The day the payment or refund was made (India time)",
      realRevenue: "The day the document was issued (India time)",
      openAdvances: "Still waiting at the end of the month",
      gstPayable: "The day the document was issued (India time)",
    },
    cashCollected: {
      net: money(netCash),
      gross: money(grossCash),
      directBooks: money(cash.directBooks),
      advancesCaptured: money(cash.advances),
      balancesPaid: money(cash.balances),
      refunds: money(refunds),
      bookRefunds: money(cash.bookRefunds),
      advanceRefunds: money(cash.advanceRefunds),
      // Razorpay's fee and the GST on it, taken from the documents that carry them. Null when none of
      // the month's payments has a fee saved yet; documentsWithoutFee says how many are still missing.
      razorpayFee: cash.fee ? money(cash.fee) : null,
      razorpayFeeGst: cash.feeGst ? money(cash.feeGst) : null,
      feesComplete: cash.documentsWithoutFee === 0,
      documentsWithoutFee: cash.documentsWithoutFee,
    },
    realRevenue: {
      books: {
        bills: money(issued.BOS.grandTotal),
        billCount: issued.BOS.count,
        creditNotes: money(issued.CN.grandTotal),
        creditNoteCount: issued.CN.count,
        net: money(booksNet),
      },
      designerCharges: {
        taxableValue: money(designerCharges),
        roundOff: money(issued.INV.roundOff),
        invoiceCount: issued.INV.count,
      },
      total: money(booksNet.plus(designerCharges)),
    },
    openAdvances: {
      amount: money(facts.openAtEnd.amount),
      count: facts.openAtEnd.count,
    },
    gstPayable: {
      cgst: money(issued.INV.cgst),
      sgst: money(issued.INV.sgst),
      igst: money(issued.INV.igst),
      total: money(gstTotal),
    },
    selfCheck: {
      books: money(booksNet),
      invoiceTotal: money(issued.INV.grandTotal),
      openAdvances: money(facts.openAtEnd.amount),
      carriedInAdvances: money(facts.openAtStart.amount),
      expectedNetCash: money(expectedCash),
      netCashCollected: money(netCash),
      difference: money(difference),
      balanced: difference.isZero(),
    },
  };
}

export type GstSummary = ReturnType<typeof buildGstSummary>;

export async function getGstSummary(db: Db, month: ReportMonth) {
  return buildGstSummary(month.label, await readGstSummaryFacts(db, month));
}

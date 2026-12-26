// The monthly GST pack for the accountant: one Excel workbook of five sheets for a month in India time,
// worked out from the billing documents.
//
//   1 Exempt Book Sales   Bills of Supply less Credit Notes, Uttar Pradesh against other states (GSTR-1 table 8)
//   2 Taxable INV Sales   Tax Invoices by customer state: taxable value, CGST, SGST, IGST (table 7)
//   3 HSN SAC Summary     4903 books and 998391 designer charges (table 12)
//   4 Serial Register     per series: first and last number, total, cancelled, net issued (table 13)
//   5 Full Ledger         every document of the month, one line each, with payment ids, fees and PDF link
//
// Sheets 1 to 4 are small, grouped in the database. The ledger is read in pages and written straight to the
// output as it goes (a streaming workbook), so a month of any size is never held in memory whole. Money is
// written as numbers with two decimals. Only issued documents count as sales; the register and the ledger
// show cancelled ones too, marked as such, because a serial is never dropped.

import type ExcelJS from "exceljs";
import type { Writable } from "node:stream";
import { Prisma } from "../../generated/prisma/client.js";
import { config } from "../../config/env.js";
import {
  BOOK_HSN_CODE,
  LAPSED_FEE_SAC_CODE,
  SELLER_STATE_CODE,
} from "../../config/billing.js";
import { GST_PACK_LEDGER_PAGE_SIZE } from "../../config/billingReports.js";
import type { BillingDocType } from "./billingTypes.js";
import { formatSerial } from "./issueSerial.js";
import type { ReportMonth } from "./reportMonth.js";

type Db = Prisma.TransactionClient;

const ZERO = () => new Prisma.Decimal(0);
const dateText = (date: Date) => date.toISOString().slice(0, 10);
const SERIES: readonly BillingDocType[] = ["BOS", "RV", "INV", "RFV", "CN"];

const MONEY_FORMAT = "#,##0.00";
const DATE_FORMAT = "dd/mm/yyyy";

/** A Decimal as a plain number for a cell. Two decimals are exact in a double for any amount of ours. */
const num = (value: Prisma.Decimal | null | undefined) =>
  value === null || value === undefined
    ? null
    : new Prisma.Decimal(value).toDecimalPlaces(2).toNumber();

export const GST_PACK_SHEETS = {
  exempt: "Exempt Book Sales",
  taxable: "Taxable INV Sales",
  hsn: "HSN SAC Summary",
  register: "Serial Number Register",
  ledger: "Full Ledger",
} as const;

// -- Reading ------------------------------------------------------------------------------------------

type StateGroup = {
  stateCode: string;
  stateName: string;
  docType: string;
  n: number;
  grandTotal: Prisma.Decimal | null;
  taxableValue: Prisma.Decimal | null;
  cgst: Prisma.Decimal | null;
  sgst: Prisma.Decimal | null;
  igst: Prisma.Decimal | null;
  roundOff: Prisma.Decimal | null;
};

type HsnGroup = {
  hsnSac: string;
  docType: string;
  n: number;
  grandTotal: Prisma.Decimal | null;
  taxableValue: Prisma.Decimal | null;
  cgst: Prisma.Decimal | null;
  sgst: Prisma.Decimal | null;
  igst: Prisma.Decimal | null;
};

type RegisterGroup = {
  docType: string;
  financialYear: number;
  firstSeq: number;
  lastSeq: number;
  total: number;
  cancelled: number;
};

export type GstPackData = {
  month: ReportMonth;
  byState: StateGroup[];
  byHsn: HsnGroup[];
  register: RegisterGroup[];
};

export async function readGstPackData(
  db: Db,
  month: ReportMonth
): Promise<GstPackData> {
  const from = dateText(month.firstDay);
  const to = dateText(month.nextFirstDay);
  const [byState, byHsn, register] = await Promise.all([
    db.$queryRaw<StateGroup[]>(Prisma.sql`
      SELECT "stateCode", MIN("stateName") AS "stateName", "docType"::text AS "docType",
        COUNT(*)::int AS n,
        SUM("grandTotal") AS "grandTotal", SUM("taxableValue") AS "taxableValue",
        SUM(cgst) AS cgst, SUM(sgst) AS sgst, SUM(igst) AS igst, SUM("roundOff") AS "roundOff"
      FROM billing_documents
      WHERE "issueDateIst" >= ${from}::date AND "issueDateIst" < ${to}::date
        AND status::text = 'ISSUED' AND "docType"::text IN ('BOS', 'INV', 'CN')
      GROUP BY "stateCode", CASE WHEN "stateCode" = '' THEN "stateName" END, "docType"
      ORDER BY "stateCode", MIN("stateName"), "docType"
    `),
    db.$queryRaw<HsnGroup[]>(Prisma.sql`
      SELECT "hsnSac", "docType"::text AS "docType", COUNT(*)::int AS n,
        SUM("grandTotal") AS "grandTotal", SUM("taxableValue") AS "taxableValue",
        SUM(cgst) AS cgst, SUM(sgst) AS sgst, SUM(igst) AS igst
      FROM billing_documents
      WHERE "issueDateIst" >= ${from}::date AND "issueDateIst" < ${to}::date
        AND status::text = 'ISSUED' AND "docType"::text IN ('BOS', 'INV', 'CN')
      GROUP BY "hsnSac", "docType"
      ORDER BY "hsnSac", "docType"
    `),
    db.$queryRaw<RegisterGroup[]>(Prisma.sql`
      SELECT "docType"::text AS "docType", "financialYear",
        MIN(seq)::int AS "firstSeq", MAX(seq)::int AS "lastSeq",
        COUNT(*)::int AS total,
        (COUNT(*) FILTER (WHERE status::text = 'CANCELLED'))::int AS cancelled
      FROM billing_documents
      WHERE "issueDateIst" >= ${from}::date AND "issueDateIst" < ${to}::date
      GROUP BY "docType", "financialYear"
      ORDER BY "docType", "financialYear"
    `),
  ]);
  return { month, byState, byHsn, register };
}

// -- Sheet shapes (pure, so a test can read them without a workbook) --------------------------------------

type Row = (
  string | number | Date | null | { text: string; hyperlink: string }
)[];
export type SheetPlan = {
  name: string;
  header: string[];
  /** Zero based columns holding money, written with two decimals. */
  moneyColumns: number[];
  rows: Row[];
  /** Zero based indexes of rows to write in bold (totals, sub headings). */
  boldRows?: number[];
  /** Zero based column to width, for a column that needs more than its heading gives it. */
  columnWidths?: Record<number, number>;
};

/** Sheet 1: exempt book sales, net of credit notes. */
export function planExemptSheet(data: GstPackData): SheetPlan {
  type Acc = {
    stateName: string;
    code: string;
    bosCount: number;
    bos: Prisma.Decimal;
    cnCount: number;
    cn: Prisma.Decimal;
  };
  const byCode = new Map<string, Acc>();
  for (const g of data.byState) {
    if (g.docType !== "BOS" && g.docType !== "CN") continue;
    // A state text that is not on the list has no code: each such text is its own line, not merged with another.
    const key = g.stateCode || `?${g.stateName}`;
    const acc = byCode.get(key) ?? {
      stateName: g.stateName,
      code: g.stateCode,
      bosCount: 0,
      bos: ZERO(),
      cnCount: 0,
      cn: ZERO(),
    };
    if (g.docType === "BOS") {
      acc.bosCount += g.n;
      acc.bos = acc.bos.plus(g.grandTotal ?? 0);
    } else {
      acc.cnCount += g.n;
      acc.cn = acc.cn.plus(g.grandTotal ?? 0);
    }
    byCode.set(key, acc);
  }

  const summary = (label: string, accs: Acc[]): Row => {
    const bosCount = accs.reduce((n, a) => n + a.bosCount, 0);
    const cnCount = accs.reduce((n, a) => n + a.cnCount, 0);
    const bos = accs.reduce((s, a) => s.plus(a.bos), ZERO());
    const cn = accs.reduce((s, a) => s.plus(a.cn), ZERO());
    return [
      label,
      "",
      "",
      bosCount,
      num(bos),
      cnCount,
      num(cn),
      num(bos.minus(cn)),
    ];
  };
  const entries = [...byCode.entries()].sort(([a], [b]) => a.localeCompare(b));
  const intra = entries
    .filter(([code]) => code === SELLER_STATE_CODE)
    .map(([, a]) => a);
  const inter = entries
    .filter(([code]) => code !== SELLER_STATE_CODE)
    .map(([, a]) => a);

  const rows: Row[] = [
    summary("Intra-state (Uttar Pradesh)", intra),
    summary("Inter-state (all other states and UTs)", inter),
    summary("Total", [...intra, ...inter]),
    [],
    [
      "State wise",
      "State",
      "Code",
      "Bills",
      "Bill value",
      "Credit notes",
      "Credit note value",
      "Net exempt value",
    ],
  ];
  const boldRows = [2, 4];
  for (const [code, a] of entries) {
    rows.push([
      code === SELLER_STATE_CODE ? "Intra-state" : "Inter-state",
      a.stateName,
      a.code,
      a.bosCount,
      num(a.bos),
      a.cnCount,
      num(a.cn),
      num(a.bos.minus(a.cn)),
    ]);
  }
  return {
    name: GST_PACK_SHEETS.exempt,
    header: [
      "Supply",
      "State",
      "Code",
      "Bills",
      "Bill value",
      "Credit notes",
      "Credit note value",
      "Net exempt value",
    ],
    moneyColumns: [4, 6, 7],
    rows,
    boldRows,
  };
}

/** Sheet 2: tax invoices by customer state, with a total. */
export function planTaxableSheet(data: GstPackData): SheetPlan {
  const rows: Row[] = [];
  const total = {
    n: 0,
    taxable: ZERO(),
    cgst: ZERO(),
    sgst: ZERO(),
    igst: ZERO(),
    roundOff: ZERO(),
    grand: ZERO(),
  };
  for (const g of data.byState) {
    if (g.docType !== "INV") continue;
    rows.push([
      g.stateName,
      g.stateCode,
      g.n,
      num(g.taxableValue),
      num(g.cgst),
      num(g.sgst),
      num(g.igst),
      num(g.roundOff),
      num(g.grandTotal),
    ]);
    total.n += g.n;
    total.taxable = total.taxable.plus(g.taxableValue ?? 0);
    total.cgst = total.cgst.plus(g.cgst ?? 0);
    total.sgst = total.sgst.plus(g.sgst ?? 0);
    total.igst = total.igst.plus(g.igst ?? 0);
    total.roundOff = total.roundOff.plus(g.roundOff ?? 0);
    total.grand = total.grand.plus(g.grandTotal ?? 0);
  }
  rows.push([
    "Total",
    "",
    total.n,
    num(total.taxable),
    num(total.cgst),
    num(total.sgst),
    num(total.igst),
    num(total.roundOff),
    num(total.grand),
  ]);
  return {
    name: GST_PACK_SHEETS.taxable,
    header: [
      "State",
      "Code",
      "Invoices",
      "Taxable value",
      "CGST",
      "SGST",
      "IGST",
      "Round off",
      "Invoice total",
    ],
    moneyColumns: [3, 4, 5, 6, 7, 8],
    rows,
    boldRows: [rows.length - 1],
  };
}

const HSN_TEXT: Record<string, string> = {
  [BOOK_HSN_CODE]: "Printed books (exempt)",
  [LAPSED_FEE_SAC_CODE]: "Designer charges (forfeited advance)",
};

/** Sheet 3: one line per HSN or SAC code; books net of credit notes. */
export function planHsnSheet(data: GstPackData): SheetPlan {
  type Acc = {
    qty: number;
    value: Prisma.Decimal;
    taxable: Prisma.Decimal;
    cgst: Prisma.Decimal;
    sgst: Prisma.Decimal;
    igst: Prisma.Decimal;
  };
  const codes = new Map<string, Acc>();
  const fresh = (): Acc => ({
    qty: 0,
    value: ZERO(),
    taxable: ZERO(),
    cgst: ZERO(),
    sgst: ZERO(),
    igst: ZERO(),
  });
  // The two codes of the accountant's guide always have a line, even in a month with no sale.
  codes.set(BOOK_HSN_CODE, fresh());
  codes.set(LAPSED_FEE_SAC_CODE, fresh());

  for (const g of data.byHsn) {
    const acc = codes.get(g.hsnSac) ?? fresh();
    // A credit note takes the value and the quantity back.
    const sign = g.docType === "CN" ? -1 : 1;
    acc.qty += sign * g.n;
    acc.value = acc.value.plus(
      new Prisma.Decimal(g.grandTotal ?? 0).times(sign)
    );
    acc.taxable = acc.taxable.plus(
      new Prisma.Decimal(g.taxableValue ?? 0).times(sign)
    );
    acc.cgst = acc.cgst.plus(new Prisma.Decimal(g.cgst ?? 0).times(sign));
    acc.sgst = acc.sgst.plus(new Prisma.Decimal(g.sgst ?? 0).times(sign));
    acc.igst = acc.igst.plus(new Prisma.Decimal(g.igst ?? 0).times(sign));
    codes.set(g.hsnSac, acc);
  }

  const rows: Row[] = [...codes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, a]) => [
      code,
      HSN_TEXT[code] ?? "",
      "NOS",
      a.qty,
      num(a.value),
      num(a.taxable),
      num(a.cgst),
      num(a.sgst),
      num(a.igst),
    ]);
  return {
    name: GST_PACK_SHEETS.hsn,
    header: [
      "HSN or SAC",
      "Description",
      "UQC",
      "Quantity",
      "Total value",
      "Taxable value",
      "CGST",
      "SGST",
      "IGST",
    ],
    moneyColumns: [4, 5, 6, 7, 8],
    rows,
    columnWidths: { 1: 40 },
  };
}

/** Sheet 4: per series and financial year, the numbers issued in the month. */
export function planRegisterSheet(data: GstPackData): SheetPlan {
  const rows: Row[] = [];
  for (const series of SERIES) {
    const groups = data.register.filter((g) => g.docType === series);
    if (groups.length === 0) {
      rows.push([series, "", "No document this month", "", 0, 0, 0, 0]);
      continue;
    }
    for (const g of groups) {
      rows.push([
        series,
        g.financialYear,
        formatSerial(series, g.financialYear, g.firstSeq),
        formatSerial(series, g.financialYear, g.lastSeq),
        g.total,
        g.cancelled,
        g.total - g.cancelled,
        // Numbers between the first and the last that are not among this month's documents. A tax invoice
        // dated back to its expiry day can leave a number in another month, so this is not always 0.
        g.lastSeq - g.firstSeq + 1 - g.total,
      ]);
    }
  }
  return {
    name: GST_PACK_SHEETS.register,
    header: [
      "Series",
      "Financial year starts",
      "First number",
      "Last number",
      "Total",
      "Cancelled",
      "Net issued",
      "Numbers in range not issued this month",
    ],
    moneyColumns: [],
    rows,
  };
}

// -- The ledger ---------------------------------------------------------------------------------------------

export const LEDGER_HEADER = [
  "Serial",
  "Type",
  "Financial year",
  "Status",
  "Issue date (IST)",
  "Linked document",
  "Order id",
  "Paid preview id",
  "Razorpay payment id",
  "Razorpay refund id",
  "Customer",
  "Contact",
  "State",
  "State code",
  "Buyer GSTIN",
  "HSN or SAC",
  "Base price",
  "Discount",
  "Advance adjusted",
  "Balance paid",
  "Taxable value",
  "CGST",
  "SGST",
  "IGST",
  "Round off",
  "Grand total",
  "Razorpay fee",
  "Razorpay fee GST",
  "Cancel reason",
  "PDF file name",
  "PDF link",
] as const;
const LEDGER_MONEY_FIRST = 16;
const LEDGER_MONEY_LAST = 27;

type LedgerDoc = Prisma.BillingDocumentGetPayload<{
  include: { linkedDocument: { select: { serial: true } } };
}>;

/** The PDF link of a document: the admin download route, which asks for the admin's sign-in. */
export function ledgerPdfLink(documentId: string): string {
  const base = config.betterAuthUrl.replace(/\/+$/, "");
  return `${base}/api/admin/billing-documents/${documentId}/download`;
}

export function ledgerRow(doc: LedgerDoc, cancelReason: string | null): Row {
  return [
    doc.serial,
    doc.docType,
    `${String(doc.financialYear % 100).padStart(2, "0")}-${String((doc.financialYear + 1) % 100).padStart(2, "0")}`,
    doc.status === "ISSUED" ? "Issued" : "Cancelled",
    doc.issueDateIst,
    doc.linkedDocument?.serial ?? "",
    doc.orderId ?? "",
    doc.paidPreviewId ?? "",
    doc.razorpayPaymentId ?? "",
    doc.razorpayRefundId ?? "",
    doc.customerName,
    doc.contact,
    doc.stateName,
    doc.stateCode,
    doc.buyerGstin ?? "",
    doc.hsnSac,
    num(doc.basePrice),
    num(doc.discount),
    num(doc.advanceAdjusted),
    num(doc.balancePaid),
    num(doc.taxableValue),
    num(doc.cgst),
    num(doc.sgst),
    num(doc.igst),
    num(doc.roundOff),
    num(doc.grandTotal),
    num(doc.razorpayFee),
    num(doc.razorpayFeeGst),
    cancelReason ?? "",
    doc.pdfFilename ?? "",
    doc.pdfSha256 ? { text: "Download", hyperlink: ledgerPdfLink(doc.id) } : "",
  ];
}

// -- Writing ----------------------------------------------------------------------------------------------------

function writePlan(
  workbook: ExcelJS.stream.xlsx.WorkbookWriter,
  plan: SheetPlan
) {
  const sheet = workbook.addWorksheet(plan.name, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  sheet.columns = plan.header.map((header, i) => ({
    header,
    key: `c${i}`,
    width:
      plan.columnWidths?.[i] ?? Math.max(14, Math.min(40, header.length + 4)),
  }));
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).commit();
  plan.rows.forEach((values, index) => {
    const row = sheet.addRow(values);
    plan.moneyColumns.forEach((col) => {
      row.getCell(col + 1).numFmt = MONEY_FORMAT;
    });
    if (plan.boldRows?.includes(index)) row.font = { bold: true };
    row.commit();
  });
  sheet.commit();
}

/**
 * Writes the whole workbook to `output` and ends it. The ledger is read from the database page by page while it
 * is written. Everything that can fail on the database is read before the first byte goes out, except the
 * ledger pages themselves.
 */
export async function writeGstPack(
  db: Db,
  month: ReportMonth,
  output: Writable
): Promise<void> {
  const data = await readGstPackData(db, month);
  // exceljs takes long to load and only this download uses it, so it is loaded here, not when the server starts.
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: output,
    useStyles: true,
    useSharedStrings: false,
  });
  workbook.creator = "Unilake Creations";
  workbook.created = new Date();

  writePlan(workbook, planExemptSheet(data));
  writePlan(workbook, planTaxableSheet(data));
  writePlan(workbook, planHsnSheet(data));
  writePlan(workbook, planRegisterSheet(data));

  const ledger = workbook.addWorksheet(GST_PACK_SHEETS.ledger, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  ledger.columns = LEDGER_HEADER.map((header, i) => ({
    header,
    key: `c${i}`,
    width: Math.max(14, Math.min(40, header.length + 4)),
  }));
  ledger.getRow(1).font = { bold: true };
  ledger.getRow(1).commit();

  const where: Prisma.BillingDocumentWhereInput = {
    issueDateIst: { gte: month.firstDay, lt: month.nextFirstDay },
  };
  let cursor: string | undefined;
  for (;;) {
    const page = await db.billingDocument.findMany({
      where,
      orderBy: [
        { issueDateIst: "asc" },
        { docType: "asc" },
        { seq: "asc" },
        { id: "asc" },
      ],
      take: GST_PACK_LEDGER_PAGE_SIZE,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      include: { linkedDocument: { select: { serial: true } } },
    });
    if (page.length === 0) break;
    const cancelled = page
      .filter((d) => d.status === "CANCELLED")
      .map((d) => d.id);
    const reasons = cancelled.length
      ? new Map(
          (
            await db.billingDocumentCancellation.findMany({
              where: { documentId: { in: cancelled } },
              select: { documentId: true, reason: true },
            })
          ).map((c) => [c.documentId, c.reason])
        )
      : new Map<string, string>();
    for (const doc of page) {
      const row = ledger.addRow(ledgerRow(doc, reasons.get(doc.id) ?? null));
      row.getCell(5).numFmt = DATE_FORMAT;
      for (let col = LEDGER_MONEY_FIRST; col <= LEDGER_MONEY_LAST; col++) {
        row.getCell(col + 1).numFmt = MONEY_FORMAT;
      }
      row.commit();
    }
    if (page.length < GST_PACK_LEDGER_PAGE_SIZE) break;
    cursor = page[page.length - 1]!.id;
  }
  ledger.commit();
  await workbook.commit();
}

export function gstPackFileName(month: ReportMonth): string {
  return `Unilake_GST_Pack_${month.label}.xlsx`;
}

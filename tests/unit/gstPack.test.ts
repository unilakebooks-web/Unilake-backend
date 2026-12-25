// The monthly GST pack: the five sheets, read back out of the real workbook the writer produces. The database
// is a fake that answers the three grouped queries and the ledger pages.
import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import ExcelJS from "exceljs";

vi.mock("../../src/config/env.js", () => ({
  config: { betterAuthUrl: "https://api.example.test/" },
}));

import { Prisma } from "../../src/generated/prisma/client.js";
import {
  GST_PACK_SHEETS,
  gstPackFileName,
  ledgerPdfLink,
  LEDGER_HEADER,
  planExemptSheet,
  planHsnSheet,
  writeGstPack,
} from "../../src/services/billing/gstPack.service.js";
import { parseReportMonth } from "../../src/services/billing/reportMonth.js";

const D = (value: string | number) => new Prisma.Decimal(value);
const month = parseReportMonth("2026-12")!;

const byState = [
  {
    stateCode: "09",
    stateName: "Uttar Pradesh",
    docType: "BOS",
    n: 3,
    grandTotal: D("3249.00"),
    taxableValue: D(0),
    cgst: D(0),
    sgst: D(0),
    igst: D(0),
    roundOff: D(0),
  },
  {
    stateCode: "29",
    stateName: "Karnataka",
    docType: "BOS",
    n: 1,
    grandTotal: D("700.00"),
    taxableValue: D(0),
    cgst: D(0),
    sgst: D(0),
    igst: D(0),
    roundOff: D(0),
  },
  {
    stateCode: "29",
    stateName: "Karnataka",
    docType: "CN",
    n: 1,
    grandTotal: D("700.00"),
    taxableValue: D(0),
    cgst: D(0),
    sgst: D(0),
    igst: D(0),
    roundOff: D(0),
  },
  {
    stateCode: "09",
    stateName: "Uttar Pradesh",
    docType: "INV",
    n: 1,
    grandTotal: D("49.00"),
    taxableValue: D("41.53"),
    cgst: D("3.74"),
    sgst: D("3.74"),
    igst: D(0),
    roundOff: D("-0.01"),
  },
  {
    stateCode: "27",
    stateName: "Maharashtra",
    docType: "INV",
    n: 1,
    grandTotal: D("49.00"),
    taxableValue: D("41.53"),
    cgst: D(0),
    sgst: D(0),
    igst: D("7.48"),
    roundOff: D("-0.01"),
  },
];
const byHsn = [
  {
    hsnSac: "4903",
    docType: "BOS",
    n: 4,
    grandTotal: D("3949.00"),
    taxableValue: D(0),
    cgst: D(0),
    sgst: D(0),
    igst: D(0),
  },
  {
    hsnSac: "4903",
    docType: "CN",
    n: 1,
    grandTotal: D("700.00"),
    taxableValue: D(0),
    cgst: D(0),
    sgst: D(0),
    igst: D(0),
  },
  {
    hsnSac: "998391",
    docType: "INV",
    n: 2,
    grandTotal: D("98.00"),
    taxableValue: D("83.06"),
    cgst: D("3.74"),
    sgst: D("3.74"),
    igst: D("7.48"),
  },
];
const register = [
  {
    docType: "BOS",
    financialYear: 2026,
    firstSeq: 1,
    lastSeq: 4,
    total: 4,
    cancelled: 0,
  },
  {
    docType: "RV",
    financialYear: 2026,
    firstSeq: 1,
    lastSeq: 5,
    total: 5,
    cancelled: 1,
  },
  {
    docType: "INV",
    financialYear: 2026,
    firstSeq: 1,
    lastSeq: 3,
    total: 2,
    cancelled: 0,
  },
  {
    docType: "CN",
    financialYear: 2026,
    firstSeq: 1,
    lastSeq: 1,
    total: 1,
    cancelled: 0,
  },
];

function ledgerDoc(over: Record<string, unknown>) {
  return {
    id: "doc-1",
    docType: "BOS",
    serial: "BOS-26-27-00001",
    financialYear: 2026,
    seq: 1,
    status: "ISSUED",
    issueDate: new Date("2026-12-03T05:00:00Z"),
    issueDateIst: new Date("2026-12-03T00:00:00Z"),
    linkedDocumentId: null,
    linkedDocument: null,
    orderId: "order-1",
    paidPreviewId: null,
    orderSessionId: null,
    razorpayPaymentId: "pay_1",
    razorpayRefundId: null,
    customerName: "Aarav Sharma",
    contact: "9999999999",
    stateName: "Uttar Pradesh",
    stateCode: "09",
    buyerGstin: null,
    hsnSac: "4903",
    basePrice: D("1200.00"),
    discount: D("151.00"),
    advanceAdjusted: D("49.00"),
    balancePaid: D("1000.00"),
    taxableValue: D(0),
    cgst: D(0),
    sgst: D(0),
    igst: D(0),
    roundOff: D(0),
    grandTotal: D("1049.00"),
    razorpayFee: D("23.60"),
    razorpayFeeGst: D("4.25"),
    pdfKey: "billing/26-27/BOS/BOS-26-27-00001.pdf",
    pdfFilename: "BOS-26-27-00001_Aarav_Hardcover_Book_S1.pdf",
    pdfSha256: "x",
    emailedAt: null,
    createdAt: new Date(),
    ...over,
  };
}

function fakeDb(docs: unknown[]) {
  const $queryRaw = vi
    .fn()
    .mockResolvedValueOnce(byState)
    .mockResolvedValueOnce(byHsn)
    .mockResolvedValueOnce(register);
  return {
    $queryRaw,
    billingDocument: { findMany: vi.fn().mockResolvedValueOnce(docs) },
    billingDocumentCancellation: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { documentId: "doc-2", reason: "Wrong state chosen" },
        ]),
    },
  };
}

async function buildWorkbook(docs: unknown[]) {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on("data", (c) => chunks.push(c));
  const done = new Promise<void>((resolve) => out.on("end", () => resolve()));
  const db = fakeDb(docs);
  await writeGstPack(db as never, month, out);
  await done;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.concat(chunks) as unknown as ExcelJS.Buffer);
  return { workbook, db };
}

const cell = (ws: ExcelJS.Worksheet, row: number, col: number) =>
  ws.getRow(row).getCell(col).value;

describe("the GST pack workbook", () => {
  const docs = [
    ledgerDoc({}),
    ledgerDoc({
      id: "doc-2",
      docType: "RV",
      serial: "RV-26-27-00002",
      seq: 2,
      status: "CANCELLED",
      orderId: null,
      paidPreviewId: "preview-1",
      grandTotal: D("49.00"),
      basePrice: D("49.00"),
      discount: D(0),
      advanceAdjusted: D(0),
      balancePaid: D(0),
      razorpayFee: null,
      razorpayFeeGst: null,
      pdfKey: null,
      pdfSha256: null,
      pdfFilename: null,
      linkedDocument: { serial: "BOS-26-27-00001" },
    }),
  ];

  it("has the five sheets in the accountant's order", async () => {
    const { workbook } = await buildWorkbook(docs);
    expect(workbook.worksheets.map((w) => w.name)).toEqual([
      GST_PACK_SHEETS.exempt,
      GST_PACK_SHEETS.taxable,
      GST_PACK_SHEETS.hsn,
      GST_PACK_SHEETS.register,
      GST_PACK_SHEETS.ledger,
    ]);
  });

  it("sheet 1 splits Uttar Pradesh from the other states, net of credit notes", async () => {
    const { workbook } = await buildWorkbook(docs);
    const ws = workbook.getWorksheet(GST_PACK_SHEETS.exempt)!;
    // Row 2 intra-state, row 3 inter-state, row 4 total. Columns: label, state, code, bills, value, cn, cn value, net.
    expect(cell(ws, 2, 1)).toBe("Intra-state (Uttar Pradesh)");
    expect(cell(ws, 2, 4)).toBe(3);
    expect(cell(ws, 2, 5)).toBe(3249);
    expect(cell(ws, 2, 8)).toBe(3249);
    expect(cell(ws, 3, 1)).toBe("Inter-state (all other states and UTs)");
    expect(cell(ws, 3, 5)).toBe(700);
    expect(cell(ws, 3, 7)).toBe(700);
    expect(cell(ws, 3, 8)).toBe(0);
    expect(cell(ws, 4, 8)).toBe(3249);
    expect(ws.getRow(2).getCell(5).numFmt).toBe("#,##0.00");
  });

  it("sheet 2 lists the tax invoices by state with the tax split and a total", async () => {
    const { workbook } = await buildWorkbook(docs);
    const ws = workbook.getWorksheet(GST_PACK_SHEETS.taxable)!;
    const rows = [2, 3, 4].map((r) => ws.getRow(r).values as unknown[]);
    // [ , state, code, count, taxable, cgst, sgst, igst, round off, total ]
    expect(rows[0]!.slice(1)).toEqual([
      "Uttar Pradesh",
      "09",
      1,
      41.53,
      3.74,
      3.74,
      0,
      -0.01,
      49,
    ]);
    expect(rows[1]!.slice(1)).toEqual([
      "Maharashtra",
      "27",
      1,
      41.53,
      0,
      0,
      7.48,
      -0.01,
      49,
    ]);
    expect(rows[2]!.slice(1)).toEqual([
      "Total",
      undefined,
      2,
      83.06,
      3.74,
      3.74,
      7.48,
      -0.02,
      98,
    ]);
  });

  it("sheet 3 has 4903 net of credit notes and 998391 with its tax", async () => {
    const { workbook } = await buildWorkbook(docs);
    const ws = workbook.getWorksheet(GST_PACK_SHEETS.hsn)!;
    expect((ws.getRow(2).values as unknown[]).slice(1)).toEqual([
      "4903",
      "Printed books (exempt)",
      "NOS",
      3,
      3249,
      0,
      0,
      0,
      0,
    ]);
    expect((ws.getRow(3).values as unknown[]).slice(1)).toEqual([
      "998391",
      "Designer charges (forfeited advance)",
      "NOS",
      2,
      98,
      83.06,
      3.74,
      3.74,
      7.48,
    ]);
  });

  it("sheet 4 gives first, last, total, cancelled, net and the numbers not issued this month", async () => {
    const { workbook } = await buildWorkbook(docs);
    const ws = workbook.getWorksheet(GST_PACK_SHEETS.register)!;
    const bySeries = new Map<string, unknown[]>();
    ws.eachRow((row, n) => {
      if (n > 1)
        bySeries.set(
          String(row.getCell(1).value),
          (row.values as unknown[]).slice(1)
        );
    });
    expect(bySeries.get("BOS")).toEqual([
      "BOS",
      2026,
      "BOS-26-27-00001",
      "BOS-26-27-00004",
      4,
      0,
      4,
      0,
    ]);
    expect(bySeries.get("RV")).toEqual([
      "RV",
      2026,
      "RV-26-27-00001",
      "RV-26-27-00005",
      5,
      1,
      4,
      0,
    ]);
    // A tax invoice dated back can leave number 2 in another month.
    expect(bySeries.get("INV")).toEqual([
      "INV",
      2026,
      "INV-26-27-00001",
      "INV-26-27-00003",
      2,
      0,
      2,
      1,
    ]);
    // A series with nothing issued still has its line.
    expect(bySeries.get("RFV")).toEqual([
      "RFV",
      undefined,
      "No document this month",
      undefined,
      0,
      0,
      0,
      0,
    ]);
  });

  it("the ledger has one line per document with ids, fees and a PDF link, cancelled ones marked", async () => {
    const { workbook, db } = await buildWorkbook(docs);
    const ws = workbook.getWorksheet(GST_PACK_SHEETS.ledger)!;
    expect(ws.rowCount).toBe(3);
    const header = (ws.getRow(1).values as unknown[]).slice(1);
    expect(header).toEqual([...LEDGER_HEADER]);

    const col = (name: string) => LEDGER_HEADER.indexOf(name as never) + 1;
    expect(cell(ws, 2, col("Serial"))).toBe("BOS-26-27-00001");
    expect(cell(ws, 2, col("Financial year"))).toBe("26-27");
    expect(cell(ws, 2, col("Razorpay payment id"))).toBe("pay_1");
    expect(cell(ws, 2, col("Grand total"))).toBe(1049);
    expect(cell(ws, 2, col("Advance adjusted"))).toBe(49);
    expect(cell(ws, 2, col("Razorpay fee"))).toBe(23.6);
    expect(cell(ws, 2, col("Razorpay fee GST"))).toBe(4.25);
    expect(cell(ws, 2, col("Issue date (IST)"))).toEqual(
      new Date("2026-12-03T00:00:00Z")
    );
    const link = cell(ws, 2, col("PDF link")) as {
      text: string;
      hyperlink: string;
    };
    expect(link.hyperlink).toBe(
      "https://api.example.test/api/admin/billing-documents/doc-1/download"
    );

    expect(cell(ws, 3, col("Status"))).toBe("Cancelled");
    expect(cell(ws, 3, col("Cancel reason"))).toBe("Wrong state chosen");
    expect(cell(ws, 3, col("Linked document"))).toBe("BOS-26-27-00001");
    expect(cell(ws, 3, col("Razorpay fee"))).toBeNull();
    expect(cell(ws, 3, col("PDF link"))).toBeNull();
    // Only the cancelled document's reason was looked up.
    expect(db.billingDocumentCancellation.findMany).toHaveBeenCalledTimes(1);
  });

  it("an empty month still gives all five sheets", async () => {
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on("data", (c) => chunks.push(c));
    const done = new Promise<void>((resolve) => out.on("end", () => resolve()));
    const db = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      billingDocument: { findMany: vi.fn().mockResolvedValue([]) },
      billingDocumentCancellation: { findMany: vi.fn() },
    };
    await writeGstPack(db as never, month, out);
    await done;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(
      Buffer.concat(chunks) as unknown as ExcelJS.Buffer
    );
    expect(workbook.worksheets).toHaveLength(5);
    expect(workbook.getWorksheet(GST_PACK_SHEETS.ledger)!.rowCount).toBe(1);
    expect(db.billingDocumentCancellation.findMany).not.toHaveBeenCalled();
  });

  it("reads the ledger in pages until a short page", async () => {
    const out = new PassThrough();
    out.resume();
    const first = Array.from({ length: 500 }, (_, i) =>
      ledgerDoc({
        id: `d${i}`,
        serial: `BOS-26-27-${String(i + 1).padStart(5, "0")}`,
        seq: i + 1,
      })
    );
    const second = [
      ledgerDoc({ id: "d500", serial: "BOS-26-27-00501", seq: 501 }),
    ];
    const db = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      billingDocument: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce(first)
          .mockResolvedValueOnce(second),
      },
      billingDocumentCancellation: { findMany: vi.fn() },
    };
    await writeGstPack(db as never, month, out);
    expect(db.billingDocument.findMany).toHaveBeenCalledTimes(2);
    expect(db.billingDocument.findMany.mock.calls[1]![0]).toMatchObject({
      cursor: { id: "d499" },
      skip: 1,
    });
  });
});

describe("pack helpers", () => {
  it("names the file after the month", () => {
    expect(gstPackFileName(month)).toBe("Unilake_GST_Pack_2026-12.xlsx");
  });
  it("links to the admin download route without a double slash", () => {
    expect(ledgerPdfLink("abc")).toBe(
      "https://api.example.test/api/admin/billing-documents/abc/download"
    );
  });
});

describe("a state text that is not on the list", () => {
  const unknown = (stateName: string, n: number, total: string) => ({
    stateCode: "",
    stateName,
    docType: "BOS",
    n,
    grandTotal: D(total),
    taxableValue: D(0),
    cgst: D(0),
    sgst: D(0),
    igst: D(0),
    roundOff: D(0),
  });

  it("is reported under its own text, not merged, and still counts as inter-state", () => {
    const plan = planExemptSheet({
      month,
      byState: [
        unknown("Atlantis", 2, "1000.00"),
        unknown("Narnia", 1, "300.00"),
        { ...byState[0]! },
      ],
      byHsn: [],
      register: [],
    } as never);
    const lines = plan.rows.filter((row) => row[0] === "Inter-state");
    expect(lines).toEqual([
      ["Inter-state", "Atlantis", "", 2, 1000, 0, 0, 1000],
      ["Inter-state", "Narnia", "", 1, 300, 0, 0, 300],
    ]);
    // The inter-state total takes both.
    const inter = plan.rows.find((row) => String(row[0]).startsWith("Inter-state ("));
    expect(inter?.[3]).toBe(3);
    expect(inter?.[4]).toBe(1300);
  });
});

describe("the HSN sheet", () => {
  it("gives the description column room for its text", () => {
    const plan = planHsnSheet({
      month,
      byState: [],
      byHsn: [],
      register: [],
    } as never);
    expect(plan.header[1]).toBe("Description");
    expect(plan.columnWidths?.[1]).toBeGreaterThanOrEqual(36);
  });
});

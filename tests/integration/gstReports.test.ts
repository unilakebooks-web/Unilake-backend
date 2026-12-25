// The billing document reads, the monthly GST figures and the GST pack against a real Postgres. They run against the
// Neon TEST branch only: the setup import below refuses any other database.
//
// billing_documents rows can never be deleted, so everything is written inside ONE transaction that is rolled
// back at the end (the tests share it, in the order they are written). Nothing stays in the database. The rows
// are made in June and July 2097 so no real document can fall in the months asked for.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import ExcelJS from "exceljs";

const r2 = vi.hoisted(() => ({ downloadFileToBuffer: vi.fn() }));
vi.mock("../../src/lib/r2.js", () => ({
  downloadFileToBuffer: r2.downloadFileToBuffer,
}));

import { prisma } from "../../src/lib/prisma.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { parseReportMonth } from "../../src/services/billing/reportMonth.js";
import {
  getGstSummary,
  readOpenAdvances,
} from "../../src/services/billing/gstSummary.service.js";
import {
  GST_PACK_SHEETS,
  readGstPackData,
  writeGstPack,
} from "../../src/services/billing/gstPack.service.js";
import {
  cancelBillingDocument,
  getAdminBillingDocument,
  getCustomerBillingDocument,
  listAdminBillingDocuments,
  listCustomerBillingDocuments,
  listOrderBillingDocuments,
} from "../../src/services/billing/billingDocumentRead.service.js";
import { loadBillingPdf } from "../../src/services/billing/billingDocumentFile.service.js";
import { ConflictError, NotFoundError } from "../../src/utils/errors.js";

const D = (value: string | number) => new Prisma.Decimal(value);
const RUN = Math.random().toString(36).slice(2, 8);
const ROLLBACK = new Error("rollback on purpose");

const JUNE = parseReportMonth("2097-06")!;
const JULY = parseReportMonth("2097-07")!;

let tx: Prisma.TransactionClient;
let release: () => void;
let finished: Promise<void>;
const ids: Record<string, string> = {};
let userA = "";
let userB = "";
let comicId = "";
let seq = 70000;

const at = (day: string) => new Date(`${day}T10:00:00+05:30`);
const dateOf = (day: string) => new Date(`${day}T00:00:00.000Z`);

async function session(label: string) {
  return tx.orderSession.create({
    data: {
      comicId,
      userId: userA,
      rawPhotoUrls: [],
      expiresAt: new Date(Date.now() + 60_000),
      childName: `Child ${label}`,
    },
  });
}

async function order(
  label: string,
  over: Partial<Prisma.OrderUncheckedCreateInput> = {}
) {
  const s = await session(label);
  const created = await tx.order.create({
    data: {
      orderSessionId: s.id,
      amount: 1100,
      currency: "INR",
      countryCode: "IN",
      coverType: "HARDCOVER",
      status: "PAID",
      shippingName: `Buyer ${label}`,
      shippingLine1: "12 Gandhi Road",
      shippingCity: "Jhansi",
      shippingZip: "284001",
      razorpayPaymentId: `pay_${RUN}_${label}`,
      ...over,
    },
  });
  ids[`order-${label}`] = created.id;
  return created;
}

async function preview(
  label: string,
  over: Partial<Prisma.PaidPreviewUncheckedCreateInput> = {}
) {
  const s = await session(label);
  const created = await tx.paidPreview.create({
    data: {
      orderSessionId: s.id,
      userId: userA,
      comicId,
      status: "PAID",
      fee: 49,
      softcoverAdjustment: 0,
      hardcoverAdjustment: 0,
      razorpayOrderId: `order_${RUN}_${label}`,
      razorpayPaymentId: `pay_${RUN}_${label}_fee`,
      paidAt: at("2097-06-01"),
      expiresAt: new Date("2097-07-01T23:59:59+05:30"),
      ...over,
    },
  });
  ids[`preview-${label}`] = created.id;
  return created;
}

async function doc(
  key: string,
  docType: "BOS" | "RV" | "INV" | "RFV" | "CN",
  day: string,
  over: Partial<Prisma.BillingDocumentUncheckedCreateInput>
) {
  seq += 1;
  const prefix = `${docType}-97-00-${seq}`;
  const created = await tx.billingDocument.create({
    data: {
      docType,
      serial: prefix,
      financialYear: 2097,
      seq,
      issueDate: at(day),
      issueDateIst: dateOf(day),
      customerName: "Aarav Sharma",
      contact: "9999999999",
      stateName: "Uttar Pradesh",
      stateCode: "09",
      hsnSac: docType === "INV" ? "998391" : "4903",
      basePrice: D("49.00"),
      grandTotal: D("49.00"),
      ...over,
    },
  });
  ids[key] = created.id;
  return created;
}

beforeAll(async () => {
  // One long transaction the tests share; afterAll lets it roll back.
  await new Promise<void>((ready, fail) => {
    finished = prisma
      .$transaction(
        async (client) => {
          tx = client;
          await new Promise<void>((resolve) => {
            release = resolve;
            ready();
          });
          throw ROLLBACK;
        },
        { timeout: 900_000, maxWait: 30_000 }
      )
      .then(
        () => undefined,
        (e) => {
          if (e !== ROLLBACK) fail(e);
        }
      );
  });

  const user = (name: string) =>
    tx.user.create({
      data: {
        id: `gst_${RUN}_${name}`,
        name: `GST ${name}`,
        email: `gst_${RUN}_${name}@example.com`,
      },
    });
  userA = (await user("a")).id;
  userB = (await user("b")).id;
  comicId = (
    await tx.comic.create({
      data: {
        title: `GST Book ${RUN}`,
        pageCount: 1,
        freePreviewPages: 1,
        status: "DRAFT",
      },
    })
  ).id;

  // The accountant's sample month, June 2097.
  // 2 direct hardcovers, 1100 each after a 100 coupon.
  const o1 = await order("direct1");
  const o2 = await order("direct2");
  await doc("bos-direct1", "BOS", "2097-06-02", {
    orderId: o1.id,
    razorpayPaymentId: o1.razorpayPaymentId,
    basePrice: D("1200.00"),
    discount: D("100.00"),
    balancePaid: D("1100.00"),
    grandTotal: D("1100.00"),
    razorpayFee: D("25.96"),
    razorpayFeeGst: D("4.67"),
  });
  await doc("bos-direct2", "BOS", "2097-06-04", {
    orderId: o2.id,
    razorpayPaymentId: o2.razorpayPaymentId,
    stateName: "Karnataka",
    stateCode: "29",
    basePrice: D("1200.00"),
    discount: D("100.00"),
    balancePaid: D("1100.00"),
    grandTotal: D("1100.00"),
  });

  // 1 converted hardcover: 1200 less 151 extra discount = bill 1049, paid as 49 advance + 1000 balance.
  const p1 = await preview("converted", { status: "APPLIED" });
  const o3 = await order("converted", {
    amount: 1000,
    previewAdvance: 49,
    paidPreviewId: p1.id,
  });
  const rv1 = await doc("rv-converted", "RV", "2097-06-01", {
    paidPreviewId: p1.id,
    razorpayPaymentId: p1.razorpayPaymentId,
  });
  await doc("bos-converted", "BOS", "2097-06-03", {
    orderId: o3.id,
    paidPreviewId: p1.id,
    linkedDocumentId: rv1.id,
    razorpayPaymentId: o3.razorpayPaymentId,
    basePrice: D("1200.00"),
    discount: D("151.00"),
    advanceAdjusted: D("49.00"),
    balancePaid: D("1000.00"),
    grandTotal: D("1049.00"),
  });

  // 1 expired UP preview: the tax invoice is dated on the day it expired.
  const p2 = await preview("expired", { status: "LAPSED" });
  const rv2 = await doc("rv-expired", "RV", "2097-06-01", {
    paidPreviewId: p2.id,
    razorpayPaymentId: p2.razorpayPaymentId,
  });
  await doc("inv-expired", "INV", "2097-06-20", {
    paidPreviewId: p2.id,
    linkedDocumentId: rv2.id,
    taxableValue: D("41.53"),
    cgst: D("3.74"),
    sgst: D("3.74"),
    roundOff: D("-0.01"),
  });

  // 1 preview still open at the end of June.
  const p3 = await preview("open");
  await doc("rv-open", "RV", "2097-06-25", {
    paidPreviewId: p3.id,
    razorpayPaymentId: p3.razorpayPaymentId,
  });

  // 1 preview paid and refunded before any supply: 49 in, 49 out, with its Refund Voucher.
  const p4 = await preview("refunded", { status: "REFUNDED" });
  const rv4 = await doc("rv-refunded", "RV", "2097-06-05", {
    paidPreviewId: p4.id,
    razorpayPaymentId: p4.razorpayPaymentId,
  });
  await tx.paidPreviewRefund.create({
    data: {
      paidPreviewId: p4.id,
      razorpayPaymentId: p4.razorpayPaymentId!,
      razorpayOrderId: p4.razorpayOrderId,
      amount: 4900,
      currency: "INR",
      status: "PROCESSED",
      createdAt: at("2097-06-06"),
    },
  });
  await doc("rfv-refunded", "RFV", "2097-06-06", {
    paidPreviewId: p4.id,
    linkedDocumentId: rv4.id,
  });

  // A refund of the advance of a payment that never became a document is not part of the cash.
  await tx.paidPreviewRefund.create({
    data: {
      paidPreviewId: p4.id,
      razorpayPaymentId: `pay_${RUN}_stray`,
      razorpayOrderId: p4.razorpayOrderId,
      amount: 4900,
      currency: "INR",
      status: "PROCESSED",
      createdAt: at("2097-06-07"),
    },
  });

  // July: the open advance of June is turned into a book (700 less the 49 advance).
  const o4 = await order("july", { amount: 651 });
  const rv3 = ids["rv-open"]!;
  await doc("bos-july", "BOS", "2097-07-03", {
    orderId: o4.id,
    paidPreviewId: ids["preview-open"]!,
    linkedDocumentId: rv3,
    razorpayPaymentId: o4.razorpayPaymentId,
    basePrice: D("700.00"),
    advanceAdjusted: D("49.00"),
    balancePaid: D("651.00"),
    grandTotal: D("700.00"),
  });
}, 300_000);

afterAll(async () => {
  release?.();
  await finished;
  await prisma.$disconnect();
});

describe("the accountant's sample month in the database", () => {
  it("June: 3,347.00 net cash, 3,249.00 books, 41.53 designer charges, 7.48 GST, 49.00 open", async () => {
    const baseline = await readOpenAdvances(tx, JUNE.firstDay, JUNE.since);
    const s = await getGstSummary(tx, JUNE);

    expect(s.cashCollected.net).toBe("3347.00");
    expect(s.cashCollected.gross).toBe("3396.00");
    expect(s.cashCollected.refunds).toBe("49.00");
    expect(s.cashCollected.advancesCaptured).toBe("196.00");
    expect(s.cashCollected.directBooks).toBe("2200.00");
    expect(s.cashCollected.balancesPaid).toBe("1000.00");
    expect(s.cashCollected.razorpayFee).toBe("25.96");
    expect(s.cashCollected.razorpayFeeGst).toBe("4.67");
    expect(s.cashCollected.feesComplete).toBe(false);

    expect(s.realRevenue.books.net).toBe("3249.00");
    expect(s.realRevenue.designerCharges.taxableValue).toBe("41.53");
    expect(s.realRevenue.designerCharges.roundOff).toBe("-0.01");

    expect(s.gstPayable).toEqual({
      cgst: "3.74",
      sgst: "3.74",
      igst: "0.00",
      total: "7.48",
    });

    // Any older unsettled advance already in the test database shows in both the opening and closing figure.
    expect(D(s.openAdvances.amount).minus(baseline.amount).toFixed(2)).toBe(
      "49.00"
    );
    expect(s.selfCheck.carriedInAdvances).toBe(baseline.amount.toFixed(2));
    expect(s.selfCheck.books).toBe("3249.00");
    expect(s.selfCheck.invoiceTotal).toBe("49.00");
    expect(s.selfCheck.netCashCollected).toBe("3347.00");
    expect(s.selfCheck.difference).toBe("0.00");
    expect(s.selfCheck.balanced).toBe(true);
  });

  it("July: the advance open in June is now in a bill but not in July's cash, and the check still balances", async () => {
    const s = await getGstSummary(tx, JULY);
    expect(s.cashCollected.net).toBe("651.00");
    expect(s.realRevenue.books.net).toBe("700.00");
    expect(s.selfCheck.carriedInAdvances).toBe(
      D(s.openAdvances.amount).plus(49).toFixed(2)
    );
    expect(s.selfCheck.balanced).toBe(true);
  });

  it("a month with nothing in it is all zero", async () => {
    const s = await getGstSummary(tx, parseReportMonth("2097-09")!);
    expect(s.cashCollected.net).toBe("0.00");
    expect(s.realRevenue.total).toBe("0.00");
    expect(s.gstPayable.total).toBe("0.00");
    expect(s.selfCheck.balanced).toBe(true);
  });
});

describe("the GST pack from the database", () => {
  it("groups June by state, code and series", async () => {
    const data = await readGstPackData(tx, JUNE);
    const bos = data.byState.filter((g) => g.docType === "BOS");
    expect(
      bos.map((g) => [g.stateCode, g.n, g.grandTotal?.toFixed(2)])
    ).toEqual([
      ["09", 2, "2149.00"],
      ["29", 1, "1100.00"],
    ]);
    const inv = data.byState.filter((g) => g.docType === "INV");
    expect(inv).toHaveLength(1);
    expect(inv[0]!.taxableValue?.toFixed(2)).toBe("41.53");
    const rv = data.register.find((g) => g.docType === "RV")!;
    expect(rv.total).toBe(4);
    expect(rv.cancelled).toBe(0);
    expect(data.register.find((g) => g.docType === "RFV")!.total).toBe(1);
  });

  it("keeps each state text that is not on the list as its own group, and merges one state code spelled two ways", async () => {
    const AUGUST = parseReportMonth("2097-08")!;
    const money = (value: string) => ({ basePrice: D(value), grandTotal: D(value) });
    await doc("unknown-a1", "BOS", "2097-08-03", { stateName: "Atlantis", stateCode: "", ...money("100.00") });
    await doc("unknown-a2", "BOS", "2097-08-04", { stateName: "Atlantis", stateCode: "", ...money("200.00") });
    await doc("unknown-n", "BOS", "2097-08-05", { stateName: "Narnia", stateCode: "", ...money("300.00") });
    await doc("coded-1", "BOS", "2097-08-06", { stateName: "Karnataka", stateCode: "29", ...money("400.00") });
    await doc("coded-2", "BOS", "2097-08-07", { stateName: "KARNATAKA", stateCode: "29", ...money("500.00") });

    const data = await readGstPackData(tx, AUGUST);
    const bos = data.byState.filter((g) => g.docType === "BOS");
    expect(
      bos.map((g) => [g.stateCode, g.n, g.grandTotal?.toFixed(2)])
    ).toEqual([
      ["", 2, "300.00"],
      ["", 1, "300.00"],
      ["29", 2, "900.00"],
    ]);
    // The two texts without a code are two groups with their own names, not one group under one of them.
    expect(bos.filter((g) => g.stateCode === "").map((g) => g.stateName).sort()).toEqual([
      "Atlantis",
      "Narnia",
    ]);
  });

  it("writes a workbook of five sheets with the ledger of the month", async () => {
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on("data", (c) => chunks.push(c));
    const done = new Promise<void>((resolve) => out.on("end", () => resolve()));
    await writeGstPack(tx, JUNE, out);
    await done;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(
      Buffer.concat(chunks) as unknown as ExcelJS.Buffer
    );
    expect(workbook.worksheets.map((w) => w.name)).toEqual(
      Object.values(GST_PACK_SHEETS)
    );
    // header + 3 BOS + 4 RV + 1 INV + 1 RFV
    expect(workbook.getWorksheet(GST_PACK_SHEETS.ledger)!.rowCount).toBe(10);
    const exempt = workbook.getWorksheet(GST_PACK_SHEETS.exempt)!;
    expect(exempt.getRow(4).getCell(8).value).toBe(3249);
  });
});

describe("the customer's documents", () => {
  it("groups them by paid preview and by order, issued ones only, with no payment ids", async () => {
    const list = await listCustomerBillingDocuments(userA, tx);
    const preview = (name: string) =>
      list.paidPreviews.find((p) => p.paidPreviewId === ids[`preview-${name}`]);
    const orderGroup = (name: string) =>
      list.orders.find((o) => o.orderId === ids[`order-${name}`]);

    expect(preview("converted")!.documents.map((d) => d.docType)).toEqual([
      "RV",
    ]);
    expect(orderGroup("converted")!.documents.map((d) => d.docType)).toEqual([
      "BOS",
    ]);
    expect(orderGroup("converted")!.documents[0]!.linkedSerial).toMatch(
      /^RV-97-00-/
    );
    expect(preview("expired")!.documents.map((d) => d.docType)).toEqual([
      "RV",
      "INV",
    ]);
    expect(preview("refunded")!.documents.map((d) => d.docType)).toEqual([
      "RV",
      "RFV",
    ]);
    expect(orderGroup("direct1")!.documents[0]).toMatchObject({
      docType: "BOS",
      grandTotal: "1100.00",
    });
    expect(preview("converted")!.childName).toBe("Child converted");
    expect(JSON.stringify(list)).not.toMatch(/razorpay|pdfKey|pay_/i);
  });

  it("shows another customer nothing", async () => {
    expect(await listCustomerBillingDocuments(userB, tx)).toEqual({
      paidPreviews: [],
      orders: [],
    });
  });

  it("lets the owner fetch a document and shows anyone else a plain not found", async () => {
    expect(
      (await getCustomerBillingDocument(ids["rv-converted"]!, userA, tx)).serial
    ).toMatch(/^RV-97-00-/);
    await expect(
      getCustomerBillingDocument(ids["rv-converted"]!, userB, tx)
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      getCustomerBillingDocument(ids["bos-direct1"]!, userB, tx)
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      getCustomerBillingDocument(
        "00000000-0000-4000-8000-000000000000",
        userA,
        tx
      )
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("the admin's list and per order view", () => {
  const june = { from: "2097-06-01", to: "2097-06-30" };

  it("filters by type, year, status and dates and pages the result", async () => {
    const all = await listAdminBillingDocuments(
      { ...june },
      { page: 1, pageSize: 4 },
      tx
    );
    expect(all.pagination).toMatchObject({
      total: 9,
      totalPages: 3,
      pageSize: 4,
    });
    expect(all.rows).toHaveLength(4);

    const inv = await listAdminBillingDocuments(
      { docType: "INV", financialYear: 2097, ...june },
      { page: 1, pageSize: 25 },
      tx
    );
    expect(inv.rows.map((r) => r.docType)).toEqual(["INV"]);
    expect(inv.rows[0]).toMatchObject({
      taxableValue: "41.53",
      cgst: "3.74",
      sgst: "3.74",
      roundOff: "-0.01",
      status: "ISSUED",
      hasStoredPdf: false,
    });

    const none = await listAdminBillingDocuments(
      { financialYear: 2098 },
      { page: 1, pageSize: 25 },
      tx
    );
    expect(none.rows).toHaveLength(0);
  });

  it("searches by serial, customer, payment id and the start of an order id", async () => {
    const inv = await getAdminBillingDocument(ids["inv-expired"]!, tx);
    const bySerial = await listAdminBillingDocuments(
      { q: inv.serial.toLowerCase() },
      { page: 1, pageSize: 25 },
      tx
    );
    expect(bySerial.rows.map((r) => r.id)).toEqual([inv.id]);

    const byPayment = await listAdminBillingDocuments(
      { q: `pay_${RUN}_direct1` },
      { page: 1, pageSize: 25 },
      tx
    );
    expect(byPayment.rows.map((r) => r.id)).toEqual([ids["bos-direct1"]]);

    const byOrder = await listAdminBillingDocuments(
      { orderId: ids["order-direct2"]! },
      { page: 1, pageSize: 25 },
      tx
    );
    expect(byOrder.rows.map((r) => r.id)).toEqual([ids["bos-direct2"]]);

    const byPrefix = await listAdminBillingDocuments(
      { q: ids["order-direct2"]!.slice(0, 8) },
      { page: 1, pageSize: 25 },
      tx
    );
    expect(byPrefix.rows.map((r) => r.id)).toContain(ids["bos-direct2"]);
  });

  it("lists the bill of an order together with the voucher of its paid preview", async () => {
    const result = await listOrderBillingDocuments(ids["order-converted"]!, tx);
    expect(result.documents.map((d) => d.docType).sort()).toEqual([
      "BOS",
      "RV",
    ]);
    await expect(
      listOrderBillingDocuments("00000000-0000-4000-8000-000000000000", tx)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("the PDF of a document", () => {
  const stored = { id: "x" };

  it("reads a stored file back from the private bucket and keeps its name", async () => {
    r2.downloadFileToBuffer.mockResolvedValueOnce(Buffer.from("%PDF-stored"));
    const row = await tx.billingDocument.update({
      where: { id: ids["bos-direct1"]! },
      data: {
        pdfKey: "billing/97-00/BOS/x.pdf",
        pdfSha256: "a".repeat(64),
        pdfFilename: "BOS-97-00-70001_Child_Hardcover_Book_S1.pdf",
      },
      include: { linkedDocument: true },
    });
    const file = await loadBillingPdf(row, tx);
    expect(file.source).toBe("stored");
    expect(Buffer.from(file.bytes).toString()).toBe("%PDF-stored");
    expect(file.fileName).toBe("BOS-97-00-70001_Child_Hardcover_Book_S1.pdf");
    expect(r2.downloadFileToBuffer).toHaveBeenCalledWith(
      "private",
      "billing/97-00/BOS/x.pdf"
    );
    void stored;
  });

  it("never redraws a stored document when its file cannot be read", async () => {
    r2.downloadFileToBuffer.mockRejectedValueOnce(new Error("NoSuchKey"));
    const row = await getAdminBillingDocument(ids["bos-direct1"]!, tx);
    await expect(loadBillingPdf(row, tx)).rejects.toBeInstanceOf(ConflictError);
  });

  it("draws every kind on demand when no file is stored, and stores nothing", async () => {
    for (const key of [
      "bos-direct2",
      "bos-converted",
      "rv-expired",
      "inv-expired",
      "rfv-refunded",
    ]) {
      const row = await getAdminBillingDocument(ids[key]!, tx);
      const file = await loadBillingPdf(row, tx);
      expect(file.source, key).toBe("rendered");
      expect(Buffer.from(file.bytes.subarray(0, 5)).toString(), key).toBe(
        "%PDF-"
      );
      expect(file.fileName, key).toBe(`${row.serial}.pdf`);
      expect(
        (await getAdminBillingDocument(ids[key]!, tx)).pdfKey,
        key
      ).toBeNull();
    }
  });
});

// Last on purpose: it changes a document of the shared sample.
describe("cancelling a document", () => {
  it("marks it cancelled once, keeps the row and the serial, and drops it from revenue and GST", async () => {
    const before = await getGstSummary(tx, JUNE);
    const result = await cancelBillingDocument(
      ids["inv-expired"]!,
      "Wrong state chosen",
      userA,
      tx
    );
    expect(result.status).toBe("CANCELLED");
    expect(result.cancellation).toMatchObject({
      reason: "Wrong state chosen",
      cancelledById: userA,
    });

    const row = await getAdminBillingDocument(ids["inv-expired"]!, tx);
    expect(row.serial).toMatch(/^INV-97-00-/);
    expect(row.status).toBe("CANCELLED");

    const after = await getGstSummary(tx, JUNE);
    expect(before.gstPayable.total).toBe("7.48");
    expect(after.gstPayable.total).toBe("0.00");
    expect(after.realRevenue.designerCharges.taxableValue).toBe("0.00");

    // The customer no longer sees it, and the register still counts it as cancelled.
    const list = await listCustomerBillingDocuments(userA, tx);
    const group = list.paidPreviews.find(
      (p) => p.paidPreviewId === ids["preview-expired"]
    );
    expect(group!.documents.map((d) => d.docType)).toEqual(["RV"]);
    await expect(
      getCustomerBillingDocument(ids["inv-expired"]!, userA, tx)
    ).rejects.toBeInstanceOf(NotFoundError);
    const data = await readGstPackData(tx, JUNE);
    expect(data.register.find((g) => g.docType === "INV")).toMatchObject({
      total: 1,
      cancelled: 1,
    });
  });

  it("a second cancel is refused and changes nothing", async () => {
    await expect(
      cancelBillingDocument(ids["inv-expired"]!, "Again", userA, tx)
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      cancelBillingDocument(
        "00000000-0000-4000-8000-000000000000",
        "None",
        userA,
        tx
      )
    ).rejects.toBeInstanceOf(NotFoundError);
    const row = await tx.billingDocumentCancellation.findUniqueOrThrow({
      where: { documentId: ids["inv-expired"]! },
    });
    expect(row.reason).toBe("Wrong state chosen");
  });
});

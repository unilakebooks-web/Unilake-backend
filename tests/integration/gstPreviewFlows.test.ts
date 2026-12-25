// The paid preview with the new GST billing: the Receipt Voucher at fee capture, the Tax Invoice at lapse, and
// that with the switch off nothing changes. They run against the Neon TEST branch only: the setup import below
// refuses any other database. Stored files and emails are replaced by in-memory stand-ins.
//
// Every row is made in financial year 2099 (the payments carry 2099 dates), so no number of a real series is
// used. A billing document can never be deleted, so the clean-up switches the guard off for its own statement
// on this test database only.
import "../setup/env.js";
import { createHash } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const store = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  mails: [] as {
    to: string;
    subject: string;
    attachments?: { filename: string; content: Buffer }[];
  }[],
  extraRefunds: [] as string[],
}));

vi.mock("../../src/lib/r2.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/r2.js")>()),
  uploadFile: async (_bucket: string, key: string, body: Buffer) => {
    store.files.set(key, Buffer.from(body));
  },
  downloadFileToBuffer: async (_bucket: string, key: string) => {
    const file = store.files.get(key);
    if (!file) throw new Error("no such file");
    return file;
  },
}));
// Razorpay is never called: the fee of a payment is asked for after each document, and here it is not known yet.
vi.mock("../../src/lib/razorpay.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/razorpay.js")>()),
  razorpay: {
    payments: {
      fetch: async (id: string) => ({ id, fee: null, tax: null }),
    },
  },
}));
vi.mock("../../src/lib/email.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/email.js")>()),
  sendEmail: async (params: (typeof store.mails)[number]) => {
    store.mails.push(params);
    return { messageId: "test" };
  },
}));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({
  refundExtraPreviewPayment: async (args: { razorpayPaymentId: string }) => {
    store.extraRefunds.push(args.razorpayPaymentId);
  },
  refundPreviewFee: async () => false,
}));

import { prisma } from "../../src/lib/prisma.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { applyPreviewPayment } from "../../src/services/paidPreview.service.js";
import { sweepPaidPreviews } from "../../src/services/paidPreviewSweep.service.js";
import { useCreditInTx } from "../../src/services/paidPreviewCredit.service.js";
import { GST_BILLING_FLAG_KEY } from "../../src/config/billing.js";
import { deleteTestBillingDocuments } from "../setup/billingCleanup.js";

const MARK = "__vitest_gstflow__";
const RUN = Math.random().toString(36).slice(2, 8);
const PAID_AT = new Date("2099-06-15T10:00:00+05:30");
const SWEEP_AT = new Date("2099-07-20T12:00:00+05:30"); // five days after the offer ended
const IST_EXPIRY_DAY = "2099-07-15"; // 15 June + 30 days

let comicId = "";
let userId = "";
let pageId = "";
let flagBefore: string | null = null;
let counter = 0;
// The books this file made. The sweeps run with a made up clock and are told to look at these only: the test
// database is shared, and a sweep must not invoice or draw anyone else's purchase.
const ours: string[] = [];

async function flag(on: boolean) {
  await prisma.systemConfig.upsert({
    where: { key: GST_BILLING_FLAG_KEY },
    create: { key: GST_BILLING_FLAG_KEY, value: on ? "on" : "off" },
    update: { value: on ? "on" : "off" },
  });
}

/** A purchase waiting for its payment, as checkout leaves it. */
async function pending(
  label: string,
  data: Partial<Prisma.PaidPreviewUncheckedCreateInput> = {}
) {
  counter += 1;
  const id = `${label}${counter}`;
  const session = await prisma.orderSession.create({
    data: {
      comicId,
      userId,
      rawPhotoUrls: [],
      expiresAt: new Date("2100-01-01T00:00:00Z"),
      childName: `${MARK}Kiansh`,
      notificationEmail: `${MARK}${RUN}${id}@example.test`,
      shippingName: `${MARK} Asha`,
      shippingPhone: "9876543210",
    },
  });
  ours.push(session.id);
  const preview = await prisma.paidPreview.create({
    data: {
      orderSessionId: session.id,
      userId,
      comicId,
      fee: 49,
      softcoverAdjustment: 49,
      hardcoverAdjustment: 150,
      razorpayOrderId: `order_${MARK}${RUN}${id}`,
      placeOfSupplyState: "Karnataka",
      placeOfSupplyStateCode: "29",
      snapSacCode: "998391",
      snapGstRateBps: 1800,
      ...data,
    },
  });
  return { preview, session, id };
}

const paymentOf = (amount = 4900) => ({
  amount,
  currency: "INR",
  created_at: Math.floor(PAID_AT.getTime() / 1000),
});

async function capture(
  p: { preview: { id: string; razorpayOrderId: string } },
  id: string,
  amount = 4900
) {
  const paymentId = `pay_${MARK}${RUN}${id}`;
  await applyPreviewPayment(
    p.preview.id,
    p.preview.razorpayOrderId,
    paymentId,
    paymentOf(amount)
  );
  return paymentId;
}

const docsOf = (paidPreviewId: string) =>
  prisma.billingDocument.findMany({
    where: { paidPreviewId },
    orderBy: { createdAt: "asc" },
  });

/** The stored file and mail of a new document come a moment after the commit. */
async function settled(documentId: string) {
  await vi.waitFor(
    async () => {
      const doc = await prisma.billingDocument.findUniqueOrThrow({
        where: { id: documentId },
      });
      expect(doc.pdfSha256).not.toBeNull();
      expect(doc.emailedAt).not.toBeNull();
      expect(sentFiles()).toContain(doc.pdfFilename);
    },
    { timeout: 20_000, interval: 200 }
  );
  return prisma.billingDocument.findUniqueOrThrow({
    where: { id: documentId },
  });
}

/** The file names of the mails sent so far that carried a document. */
const sentFiles = () =>
  store.mails.flatMap((m) => (m.attachments ?? []).map((a) => a.filename));

/** Makes a preview with a made page, as a lapsed one needs. */
async function withMadePage(sessionId: string, previewId: string) {
  await prisma.paidPreview.update({
    where: { id: previewId },
    data: { pageIds: [pageId] },
  });
  await prisma.pageVersion.create({
    data: { orderSessionId: sessionId, pageId, status: "SD_READY" },
  });
}

async function cleanUp() {
  const bySession = {
    orderSession: { comic: { title: { startsWith: MARK } } },
  };
  const previews = await prisma.paidPreview.findMany({
    where: bySession,
    select: { id: true },
  });
  const ids = previews.map((p) => p.id);
  // The one place a billing document is ever removed: this test database, its own rows, guard off for the statement.
  // Only the documents of these tests, and never those of a financial year real documents are made in.
  await deleteTestBillingDocuments({ paidPreviewId: { in: ids } });
  await prisma.paidPreviewRefund.deleteMany({
    where: { paidPreview: bySession },
  });
  await prisma.paidPreview.deleteMany({ where: bySession });
  await prisma.orderSession.deleteMany({
    where: { comic: { title: { startsWith: MARK } } },
  });
  await prisma.comic.deleteMany({ where: { title: { startsWith: MARK } } });
  await prisma.user.deleteMany({ where: { name: { startsWith: MARK } } });
}

beforeAll(async () => {
  await cleanUp();
  flagBefore =
    (
      await prisma.systemConfig.findUnique({
        where: { key: GST_BILLING_FLAG_KEY },
      })
    )?.value ?? null;
  const user = await prisma.user.create({
    data: {
      id: `${MARK}${RUN}`,
      name: `${MARK} user`,
      email: `${MARK}${RUN}@example.test`,
    },
  });
  userId = user.id;
  const comic = await prisma.comic.create({
    data: {
      title: `${MARK} Little Book of Profession`,
      pageCount: 1,
      freePreviewPages: 0,
    },
  });
  comicId = comic.id;
  pageId = (await prisma.page.create({ data: { comicId, pageNumber: 1 } })).id;
});

beforeEach(() => {
  store.mails.length = 0;
  store.extraRefunds.length = 0;
});

afterAll(async () => {
  await cleanUp();
  if (flagBefore === null) {
    await prisma.systemConfig.deleteMany({
      where: { key: GST_BILLING_FLAG_KEY },
    });
  } else {
    await flag(flagBefore === "on");
  }
  await prisma.$disconnect();
});

describe("with the new billing off", () => {
  beforeAll(() => flag(false));

  it("a captured fee makes no voucher and keeps exactly 30 days", async () => {
    const p = await pending("off");
    await capture(p, p.id);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("PAID");
    expect(row.expiresAt).toEqual(
      new Date(PAID_AT.getTime() + 30 * 86_400_000)
    );
    expect(row.receiptDocumentId).toBeNull();
    expect(await docsOf(p.preview.id)).toHaveLength(0);
    expect(store.mails).toHaveLength(0);
  });

  it("a lapse keeps the old invoice number and makes no Tax Invoice", async () => {
    const p = await pending("offlapse");
    await capture(p, p.id);
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AT, ours);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("LAPSED");
    expect(row.invoiceNumber).toMatch(/^PRV-99-\d{5}$/);
    expect(await docsOf(p.preview.id)).toHaveLength(0);
  });
});

describe("with the new billing on: the Receipt Voucher", () => {
  beforeAll(() => flag(true));

  it("a captured fee makes exactly one exempt voucher, stored once and emailed once", async () => {
    const p = await pending("rv");
    const paymentId = await capture(p, p.id);

    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    // Valid till the end of the India day, 30 days on.
    expect(row.expiresAt).toEqual(new Date("2099-07-15T23:59:59.999+05:30"));
    const [rv, ...more] = await docsOf(p.preview.id);
    expect(more).toHaveLength(0);
    expect(rv).toMatchObject({
      docType: "RV",
      status: "ISSUED",
      financialYear: 2099,
      stateCode: "29",
      stateName: "Karnataka",
      hsnSac: "4903",
      razorpayPaymentId: paymentId,
      customerName: `${MARK} Asha`,
      paidPreviewId: p.preview.id,
      orderSessionId: p.session.id,
    });
    expect(rv!.serial).toMatch(/^RV-99-00-\d{5}$/);
    expect(rv!.issueDate).toEqual(PAID_AT);
    expect(rv!.issueDateIst.toISOString().slice(0, 10)).toBe("2099-06-15");
    expect(rv!.grandTotal.toString()).toBe("49");
    expect(rv!.taxableValue.toString()).toBe("0");
    expect(rv!.pdfFilename).toBe(
      `${rv!.serial}_${MARK}Kiansh_${MARK} Little Book of Profession_${p.session.id.slice(0, 8)}.pdf`
    );
    expect(row.receiptDocumentId).toBe(rv!.id);

    const done = await settled(rv!.id);
    expect(done.pdfKey).toBe(`billing/99-00/RV/${rv!.serial}.pdf`);
    const file = store.files.get(done.pdfKey!)!;
    expect(file.subarray(0, 5).toString()).toBe("%PDF-");
    expect(createHash("sha256").update(file).digest("hex")).toBe(
      done.pdfSha256
    );
    const voucherMails = store.mails.filter((m) => m.attachments?.length);
    expect(voucherMails).toHaveLength(1);
    expect(voucherMails[0]!.attachments![0]!.filename).toBe(rv!.pdfFilename);
    expect(voucherMails[0]!.to).toBe(`${MARK}${RUN}${p.id}@example.test`);
  });

  it("a repeated payment message creates nothing more", async () => {
    const p = await pending("dup");
    const paymentId = await capture(p, p.id);
    const [rv] = await docsOf(p.preview.id);
    await settled(rv!.id);
    const mails = store.mails.length;

    await applyPreviewPayment(
      p.preview.id,
      p.preview.razorpayOrderId,
      paymentId,
      paymentOf()
    );
    await applyPreviewPayment(
      p.preview.id,
      p.preview.razorpayOrderId,
      paymentId,
      paymentOf()
    );

    expect(await docsOf(p.preview.id)).toHaveLength(1);
    expect(store.mails).toHaveLength(mails);
    expect(store.extraRefunds).toHaveLength(0);
  });

  it("two messages of the same payment at the same instant make one voucher", async () => {
    const p = await pending("race");
    const paymentId = `pay_${MARK}${RUN}${p.id}`;
    await Promise.all([
      applyPreviewPayment(
        p.preview.id,
        p.preview.razorpayOrderId,
        paymentId,
        paymentOf()
      ),
      applyPreviewPayment(
        p.preview.id,
        p.preview.razorpayOrderId,
        paymentId,
        paymentOf()
      ),
    ]);
    const docs = await docsOf(p.preview.id);
    expect(docs).toHaveLength(1);
    await settled(docs[0]!.id);
  });

  it("a second payment on a bought preview is sent back and makes no voucher", async () => {
    const p = await pending("second");
    await capture(p, p.id);
    await applyPreviewPayment(
      p.preview.id,
      p.preview.razorpayOrderId,
      `pay_${MARK}${RUN}other`,
      paymentOf()
    );
    expect(store.extraRefunds).toEqual([`pay_${MARK}${RUN}other`]);
    expect(await docsOf(p.preview.id)).toHaveLength(1);
  });

  it("a wrong amount is sent back, nothing is recorded and no voucher is made", async () => {
    const p = await pending("wrong");
    await capture(p, p.id, 100);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("PENDING");
    expect(store.extraRefunds).toHaveLength(1);
    expect(await docsOf(p.preview.id)).toHaveLength(0);
  });

  it("the days saved on the purchase set the offer", async () => {
    const p = await pending("days", { validDays: 45 });
    await capture(p, p.id);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    // 15 June + 45 days = 30 July
    expect(row.expiresAt).toEqual(new Date("2099-07-30T23:59:59.999+05:30"));
    const [rv] = await docsOf(p.preview.id);
    await settled(rv!.id);
  });

  it("a purchase made before the state was asked is recorded with no voucher", async () => {
    const p = await pending("legacy", {
      placeOfSupplyState: null,
      placeOfSupplyStateCode: null,
    });
    await capture(p, p.id);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("PAID");
    expect(row.receiptDocumentId).toBeNull();
    expect(await docsOf(p.preview.id)).toHaveLength(0);
  });
});

describe("with the new billing on: the Tax Invoice at lapse", () => {
  beforeAll(() => flag(true));

  it("in another state: one invoice with IGST, dated on the day the offer ended, linked to the voucher", async () => {
    const p = await pending("invigst");
    await capture(p, p.id);
    await withMadePage(p.session.id, p.preview.id);
    const [rv] = await docsOf(p.preview.id);
    await settled(rv!.id);

    // The sweep runs five days after the offer ended.
    await sweepPaidPreviews(SWEEP_AT, ours);

    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("LAPSED");
    // The old invoice number is not used for it.
    expect(row.invoiceNumber).toBeNull();
    const docs = await docsOf(p.preview.id);
    expect(docs.map((d) => d.docType)).toEqual(["RV", "INV"]);
    const inv = docs[1]!;
    expect(inv.serial).toMatch(/^INV-99-00-\d{5}$/);
    expect(inv.issueDateIst.toISOString().slice(0, 10)).toBe(IST_EXPIRY_DAY);
    expect(inv.issueDate).toEqual(new Date("2099-07-15T23:59:59.999+05:30"));
    expect(inv.linkedDocumentId).toBe(rv!.id);
    expect(inv.razorpayPaymentId).toBe(rv!.razorpayPaymentId);
    expect(inv).toMatchObject({ stateCode: "29", hsnSac: "998391" });
    expect(inv.taxableValue.toString()).toBe("41.53");
    expect(inv.cgst.toString()).toBe("0");
    expect(inv.sgst.toString()).toBe("0");
    expect(inv.igst.toString()).toBe("7.48");
    expect(inv.roundOff.toString()).toBe("-0.01");
    expect(inv.grandTotal.toString()).toBe("49");
    expect(inv.pdfFilename).toBe(
      `${inv.serial}_${MARK}Kiansh_${MARK} Little Book of Profession_${p.session.id.slice(0, 8)}.pdf`
    );
    const input = inv.pdfInput as Record<string, unknown>;
    expect(input.advanceRefSerial).toBe(rv!.serial);

    const done = await settled(inv.id);
    expect(store.files.get(done.pdfKey!)!.subarray(0, 5).toString()).toBe(
      "%PDF-"
    );
    // The voucher and the invoice are each emailed once.
    expect(store.mails.filter((m) => m.attachments?.length)).toHaveLength(2);

    // Another sweep makes nothing more.
    await sweepPaidPreviews(new Date("2099-07-21T12:00:00+05:30"), ours);
    expect(await docsOf(p.preview.id)).toHaveLength(2);
  });

  it("in Uttar Pradesh: CGST and SGST, no IGST", async () => {
    const p = await pending("invup", {
      placeOfSupplyState: "Uttar Pradesh",
      placeOfSupplyStateCode: "09",
    });
    await capture(p, p.id);
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AT, ours);
    const inv = (await docsOf(p.preview.id)).find((d) => d.docType === "INV")!;
    expect(inv.taxableValue.toString()).toBe("41.53");
    expect(inv.cgst.toString()).toBe("3.74");
    expect(inv.sgst.toString()).toBe("3.74");
    expect(inv.igst.toString()).toBe("0");
    expect(inv.roundOff.toString()).toBe("-0.01");
    await settled(inv.id);
  });

  it("a purchase with no voucher (made before the new documents) keeps the old invoice", async () => {
    const p = await pending("invlegacy", {
      placeOfSupplyState: null,
      placeOfSupplyStateCode: null,
    });
    await capture(p, p.id);
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AT, ours);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("LAPSED");
    expect(row.invoiceNumber).toMatch(/^PRV-99-\d{5}$/);
    expect(await docsOf(p.preview.id)).toHaveLength(0);
  });

  it("when the book payment takes the credit first, there is no invoice", async () => {
    const p = await pending("bookfirst");
    await capture(p, p.id);
    await withMadePage(p.session.id, p.preview.id);
    expect(
      await prisma.$transaction((tx) =>
        useCreditInTx(tx, p.preview.id, `${MARK}${RUN}ob`)
      )
    ).toBe(true);
    await sweepPaidPreviews(SWEEP_AT, ours);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("APPLIED");
    expect((await docsOf(p.preview.id)).map((d) => d.docType)).toEqual(["RV"]);
  });

  it("when the lapse comes first, the book payment finds the credit gone", async () => {
    const p = await pending("lapsefirst");
    await capture(p, p.id);
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AT, ours);
    expect(
      await prisma.$transaction((tx) =>
        useCreditInTx(tx, p.preview.id, `${MARK}${RUN}ol`)
      )
    ).toBe(false);
    expect((await docsOf(p.preview.id)).map((d) => d.docType)).toEqual([
      "RV",
      "INV",
    ]);
  });

  it("at the last second, the book payment and the lapse never both win", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i++) {
      const p = await pending(`last${i}`);
      await capture(p, p.id);
      await withMadePage(p.session.id, p.preview.id);
      const orderId = `${MARK}${RUN}order${i}`;
      const [used] = await Promise.all([
        prisma.$transaction((tx) => useCreditInTx(tx, p.preview.id, orderId)),
        sweepPaidPreviews(SWEEP_AT, ours),
      ]);
      const row = await prisma.paidPreview.findUniqueOrThrow({
        where: { id: p.preview.id },
      });
      const invoices = (await docsOf(p.preview.id)).filter(
        (d) => d.docType === "INV"
      );
      if (used) {
        // The book took the credit: no invoice.
        expect(row.status).toBe("APPLIED");
        expect(invoices).toHaveLength(0);
      } else {
        // The lapse took it: one invoice, and the book payment found the credit gone.
        expect(row.status).toBe("LAPSED");
        expect(invoices).toHaveLength(1);
      }
      outcomes.push(row.status);
    }
    expect(outcomes).toHaveLength(4);
  });
});

describe("billing documents are never lost", () => {
  beforeAll(() => flag(true));

  it("the sweep draws and emails a document whose first attempt failed", async () => {
    const p = await pending("sweepfix");
    await capture(p, p.id);
    const [rv] = await docsOf(p.preview.id);
    const done0 = await settled(rv!.id);
    // Put it back as if the draw never happened (the immediate attempt failed): file gone, mail not sent.
    await prisma.billingDocument.update({
      where: { id: rv!.id },
      data: { pdfKey: null, pdfSha256: null, emailedAt: null },
    });
    store.files.delete(done0.pdfKey!);
    store.mails.length = 0;

    await sweepPaidPreviews(new Date(Date.now() + 10 * 60 * 1000), ours);

    const done = await settled(rv!.id);
    expect(store.files.has(done.pdfKey!)).toBe(true);
    expect(store.mails.filter((m) => m.attachments?.length)).toHaveLength(1);
  });
});

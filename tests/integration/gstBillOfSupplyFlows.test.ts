// The Bill of Supply of a paid book with the new GST billing, and the Refund Voucher and Credit Note issued by
// hand. They run against the Neon TEST branch only: the setup import below refuses any other database. Stored
// files and emails are replaced by in-memory stand-ins; no Razorpay call is made.
//
// Every row is made in financial year 2099 (the payments carry 2099 dates), so no number of a real series is
// used. A billing document can never be deleted, so the clean-up switches the guard off for its own statement
// on this test database only.
import "../setup/env.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
// The queue of paid pages is not under test here.
vi.mock("../../src/services/session.service.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/services/session.service.js")
  >()),
  enqueuePaidGenerationJobs: async () => 0,
  maybeMarkPaidReady: async () => "pending",
}));
// A refused payment is refunded at Razorpay: not here.
vi.mock("../../src/services/refund.service.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/services/refund.service.js")
  >()),
  sendRefund: async () => undefined,
  emailCancellationOnce: async () => undefined,
}));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({
  refundExtraPreviewPayment: async () => undefined,
  refundPreviewFee: async () => false,
}));

import { prisma } from "../../src/lib/prisma.js";
import type { Prisma } from "../../src/generated/prisma/client.js";
import { applyPreviewPayment } from "../../src/services/paidPreview.service.js";
import { applyCapturedPayment } from "../../src/services/webhook.service.js";
import { returnUsedCreditInTx } from "../../src/services/paidPreviewCredit.service.js";
import { loadStoredBillOfSupply } from "../../src/services/billing/billOfSupplyDocument.service.js";
import {
  issueCreditNote,
  issueRefundVoucher,
} from "../../src/services/billing/refundDocuments.service.js";
import { listCustomerBillingDocuments } from "../../src/services/billing/billingDocumentRead.service.js";
import { getAdminOrderDetail as getAdminOrder } from "../../src/services/order.service.js";
import { GST_BILLING_FLAG_KEY } from "../../src/config/billing.js";
import { deleteTestBillingDocuments } from "../setup/billingCleanup.js";

const MARK = "__vitest_gstbos__";
const RUN = Math.random().toString(36).slice(2, 8);
const FEE_PAID_AT = new Date("2099-06-15T10:00:00+05:30");
const BOOK_PAID_AT = new Date("2099-06-20T11:30:00+05:30");
const ADMIN = "admin-user-id";
const REFUND_AT = new Date("2099-07-01T10:00:00+05:30");

let comicId = "";
let userId = "";
let flagBefore: string | null = null;
let counter = 0;

async function flag(on: boolean) {
  await prisma.systemConfig.upsert({
    where: { key: GST_BILLING_FLAG_KEY },
    create: { key: GST_BILLING_FLAG_KEY, value: on ? "on" : "off" },
    update: { value: on ? "on" : "off" },
  });
}

async function newSession(label: string) {
  counter += 1;
  const id = `${label}${counter}`;
  const session = await prisma.orderSession.create({
    data: {
      comicId,
      userId,
      status: "AWAITING_PAYMENT",
      coverType: "HARDCOVER",
      rawPhotoUrls: [],
      expiresAt: new Date("2100-01-01T00:00:00Z"),
      childName: `${MARK}Kiansh`,
      notificationEmail: `${MARK}${RUN}${id}@example.test`,
      shippingName: `${MARK} Asha`,
      shippingLine1: "12 Park Road",
      shippingCity: "Bengaluru",
      shippingState: "Karnataka",
      shippingZip: "560001",
      shippingCountry: "IN",
      shippingPhone: "9876543210",
    },
  });
  return { session, id };
}

/** A paid preview of a session, its fee captured: with the switch on it has a Receipt Voucher. */
async function paidPreview(label: string) {
  const { session, id } = await newSession(label);
  const preview = await prisma.paidPreview.create({
    data: {
      orderSessionId: session.id,
      userId,
      comicId,
      fee: 49,
      softcoverAdjustment: 49,
      hardcoverAdjustment: 200,
      razorpayOrderId: `order_${MARK}${RUN}${id}`,
      notificationEmail: session.notificationEmail,
      placeOfSupplyState: "Karnataka",
      placeOfSupplyStateCode: "29",
      snapSacCode: "998391",
      snapGstRateBps: 1800,
    },
  });
  await applyPreviewPayment(
    preview.id,
    preview.razorpayOrderId,
    `pay_${MARK}${RUN}fee${id}`,
    {
      amount: 4900,
      currency: "INR",
      created_at: Math.floor(FEE_PAID_AT.getTime() / 1000),
    }
  );
  return { session, preview, id };
}

type OrderOptions = Partial<Prisma.OrderUncheckedCreateInput>;

async function newOrder(
  sessionId: string,
  id: string,
  over: OrderOptions = {}
) {
  return prisma.order.create({
    data: {
      orderSessionId: sessionId,
      amount: 1100,
      currency: "INR",
      countryCode: "IN",
      coverType: "HARDCOVER",
      listAmount: 1200,
      discountAmount: 100,
      couponCode: null,
      notificationEmail: `${MARK}${RUN}${id}@example.test`,
      shippingName: `${MARK} Asha`,
      shippingLine1: "12 Park Road",
      shippingCity: "Bengaluru",
      shippingState: "Karnataka",
      shippingZip: "560001",
      shippingCountry: "IN",
      shippingPhone: "9876543210",
      razorpayOrderId: `order_${MARK}${RUN}book${id}`,
      ...over,
    },
  });
}

async function pay(orderId: string, suffix = "a") {
  const full = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { orderSession: true },
  });
  await applyCapturedPayment(
    full,
    full.razorpayOrderId!,
    `pay_${MARK}${RUN}${orderId.slice(0, 8)}${suffix}`,
    null,
    BOOK_PAID_AT
  );
  return full;
}

/** A direct order (no advance): list 1200, coupon 100, paid 1100. */
async function directOrder(label: string, over: OrderOptions = {}) {
  const { session, id } = await newSession(label);
  const order = await newOrder(session.id, id, over);
  return { session, order, id };
}

const bosOf = (orderId: string) =>
  prisma.billingDocument.findMany({ where: { docType: "BOS", orderId } });

const sentFiles = () =>
  store.mails.flatMap((m) => (m.attachments ?? []).map((a) => a.filename));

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

function textOf(pdf: Buffer): string {
  const dir = mkdtempSync(path.join(tmpdir(), "bos-pdf-"));
  try {
    const file = path.join(dir, "doc.pdf");
    writeFileSync(file, pdf);
    const out = spawnSync("pdftotext", [file, "-"], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(`pdftotext failed: ${out.stderr}`);
    return out.stdout.replace(/\s+/g, " ").trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const hasPdftotext = spawnSync("pdftotext", ["-v"]).status !== null;

async function cleanUp() {
  const bySession = {
    orderSession: { comic: { title: { startsWith: MARK } } },
  };
  const orders = await prisma.order.findMany({
    where: bySession,
    select: { id: true },
  });
  const previews = await prisma.paidPreview.findMany({
    where: bySession,
    select: { id: true },
  });
  const orderIds = orders.map((o) => o.id);
  const previewIds = previews.map((p) => p.id);
  // The one place a billing document is ever removed: this test database, its own rows, guard off for the statement.
  // Only the documents of these tests, and never those of a financial year real documents are made in.
  await deleteTestBillingDocuments({
    OR: [
      { orderId: { in: orderIds } },
      { paidPreviewId: { in: previewIds } },
    ],
  });
  await prisma.orderRefund.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.webhookEvent.deleteMany({
    where: { orderId: { in: orderIds } },
  });
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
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
});

beforeEach(() => {
  store.mails.length = 0;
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

  it("a paid book takes the old bill number and makes no document", async () => {
    const { order } = await directOrder("off");
    await pay(order.id);
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(row.status).toBe("PAID");
    expect(row.billNumber).toMatch(/^BOS-\d{2}-\d{5}$/);
    expect(await bosOf(order.id)).toHaveLength(0);
    expect(await loadStoredBillOfSupply(order.id)).toBeNull();
  });
});

describe("with the new billing on: a direct book", () => {
  beforeAll(() => flag(true));

  it("makes one Bill of Supply in the new numbering, stored once and emailed once", async () => {
    const { order, session } = await directOrder("direct");
    await pay(order.id);

    const [bos, ...more] = await bosOf(order.id);
    expect(more).toHaveLength(0);
    expect(bos).toMatchObject({
      docType: "BOS",
      status: "ISSUED",
      financialYear: 2099,
      stateName: "Karnataka",
      stateCode: "29",
      hsnSac: "4903",
      orderId: order.id,
      orderSessionId: session.id,
      customerName: `${MARK} Asha`,
      linkedDocumentId: null,
      paidPreviewId: null,
    });
    expect(bos!.serial).toMatch(/^BOS-99-00-\d{5}$/);
    // Dated on the payment (Razorpay's time), in India time.
    expect(bos!.issueDate).toEqual(BOOK_PAID_AT);
    expect(bos!.issueDateIst.toISOString().slice(0, 10)).toBe("2099-06-20");
    expect(bos!.basePrice.toString()).toBe("1200");
    expect(bos!.discount.toString()).toBe("100");
    expect(bos!.advanceAdjusted.toString()).toBe("0");
    expect(bos!.balancePaid.toString()).toBe("1100");
    expect(bos!.grandTotal.toString()).toBe("1100");
    expect(bos!.pdfFilename).toBe(
      `${bos!.serial}_${MARK}Kiansh_Hardcover_${MARK} Little Book of Profession_${session.id.slice(0, 8)}.pdf`
    );

    // The old place for "this order has a bill" holds the new serial, and the old number is not taken.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(row.billNumber).toBe(bos!.serial);
    expect(row.billIssuedAt).toEqual(BOOK_PAID_AT);

    const done = await settled(bos!.id);
    expect(done.pdfKey).toBe(`billing/99-00/BOS/${bos!.serial}.pdf`);
    const file = store.files.get(done.pdfKey!)!;
    expect(file.subarray(0, 5).toString()).toBe("%PDF-");
    expect(createHash("sha256").update(file).digest("hex")).toBe(
      done.pdfSha256
    );
    const billMails = store.mails.filter((m) =>
      (m.attachments ?? []).some((a) => a.filename === bos!.pdfFilename)
    );
    expect(billMails).toHaveLength(1);
    expect(billMails[0]!.to).toBe(`${MARK}${RUN}direct${counter}@example.test`);

    // The download of the order serves the stored file under its stored name.
    const download = await loadStoredBillOfSupply(order.id);
    expect(download?.source).toBe("stored");
    expect(download?.fileName).toBe(bos!.pdfFilename);
    expect(Buffer.from(download!.bytes).equals(file)).toBe(true);

    if (hasPdftotext) {
      const text = textOf(file);
      for (const part of [
        "Bill of Supply",
        "Unique Serial No:",
        bos!.serial,
        "Date of Issue:",
        "20/06/2099",
        "Place of Supply:",
        "Karnataka (29)",
        "Kiansh_Personalized Book",
        "4903",
        "1,200.00",
        "-100.00",
        "Grand Total",
        "1,100.00",
        "Declaration: We declare",
      ]) {
        expect(text).toContain(part);
      }
      expect(text).not.toContain("Advance Ref No");
      expect(text).not.toContain("Less: Advance");
    }
  });

  it("a repeated payment message makes no second document and takes no second number", async () => {
    const { order } = await directOrder("dup");
    const full = await pay(order.id);
    const [bos] = await bosOf(order.id);
    await settled(bos!.id);
    const mails = store.mails.length;
    const counterBefore = await prisma.documentCounter.findFirstOrThrow({
      where: { series: "BOS", financialYear: 2099 },
    });

    await applyCapturedPayment(
      full,
      full.razorpayOrderId!,
      `pay_${MARK}${RUN}${order.id.slice(0, 8)}a`,
      null,
      BOOK_PAID_AT
    );

    expect(await bosOf(order.id)).toHaveLength(1);
    expect(
      (
        await prisma.documentCounter.findFirstOrThrow({
          where: { series: "BOS", financialYear: 2099 },
        })
      ).lastSeq
    ).toBe(counterBefore.lastSeq);
    expect(store.mails).toHaveLength(mails);
  });

  it("two messages of the same payment at the same instant make one bill", async () => {
    const { order } = await directOrder("race");
    await Promise.all([pay(order.id), pay(order.id)]);
    const docs = await bosOf(order.id);
    expect(docs).toHaveLength(1);
    await settled(docs[0]!.id);
  });

  it("an order in another currency gets no bill at all", async () => {
    const { order } = await directOrder("usd", {
      currency: "USD",
      countryCode: "US",
    });
    await pay(order.id);
    expect(await bosOf(order.id)).toHaveLength(0);
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: order.id } }))
        .billNumber
    ).toBeNull();
  });

  it("a delivery state we do not know is kept as written, with no code and never Uttar Pradesh", async () => {
    const { order } = await directOrder("odd", { shippingState: "Atlantis" });
    await pay(order.id);
    const [bos] = await bosOf(order.id);
    expect(bos).toMatchObject({ stateName: "Atlantis", stateCode: "" });
    await settled(bos!.id);
  });

  it("a delivery state in other words is matched to its code (a gift to another state)", async () => {
    const { order } = await directOrder("gift", { shippingState: "orissa" });
    await pay(order.id);
    const [bos] = await bosOf(order.id);
    expect(bos).toMatchObject({ stateName: "Odisha", stateCode: "21" });
    await settled(bos!.id);
  });
});

describe("with the new billing on: a book bought with a paid preview", () => {
  beforeAll(() => flag(true));

  /** A book of list price 1200 bought with the advance: offer 200 (49 advance and 151 extra), paid now 1000. */
  async function advanceOrder(label: string) {
    const p = await paidPreview(label);
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    const order = await newOrder(p.session.id, p.id, {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: p.preview.id,
    });
    return { ...p, rv, order };
  }

  it("deducts the advance, cites the voucher and closes the open advance", async () => {
    const { order, rv, preview, session } = await advanceOrder("adv");
    await settled(rv.id);
    await pay(order.id);

    const [bos, ...more] = await bosOf(order.id);
    expect(more).toHaveLength(0);
    // The accountant's worked case: 1,200 less 151 = 1,049, less the advance 49 = 1,000.
    expect(bos).toMatchObject({
      linkedDocumentId: rv.id,
      paidPreviewId: preview.id,
      orderSessionId: session.id,
    });
    expect(bos!.basePrice.toString()).toBe("1200");
    expect(bos!.discount.toString()).toBe("151");
    expect(bos!.grandTotal.toString()).toBe("1049");
    expect(bos!.advanceAdjusted.toString()).toBe("49");
    expect(bos!.balancePaid.toString()).toBe("1000");
    expect(
      (
        await prisma.paidPreview.findUniqueOrThrow({
          where: { id: preview.id },
        })
      ).status
    ).toBe("APPLIED");

    const done = await settled(bos!.id);
    if (hasPdftotext) {
      const text = textOf(store.files.get(done.pdfKey!)!);
      for (const part of [
        "Advance Ref No:",
        rv.serial,
        "1,200.00",
        "-151.00",
        "1,049.00",
        "Less: Advance",
        "-49.00",
        "Balance Payable",
        "1,000.00",
      ]) {
        expect(text).toContain(part);
      }
    }

    // The voucher is no longer an open advance on the day after the bill.
    const open = await prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM billing_documents rv
      WHERE rv.id = ${rv.id}
        AND NOT EXISTS (
          SELECT 1 FROM billing_documents d
          WHERE d."docType"::text = 'BOS' AND d."linkedDocumentId" = rv.id)`;
    expect(open[0]!.n).toBe(0);
    // The customer sees the voucher in the preview group and the bill in the order group.
    const mine = await listCustomerBillingDocuments(userId);
    const orderGroup = mine.orders.find((g) => g.orderId === order.id);
    expect(orderGroup?.documents.map((d) => d.docType)).toEqual(["BOS"]);
    expect(orderGroup?.documents[0]?.linkedSerial).toBe(rv.serial);
  });

  it("a returned credit used for another book cites the same voucher without a second link", async () => {
    const { order, rv, preview, session } = await advanceOrder("reuse");
    await pay(order.id);
    // The order is cancelled and the credit given back, as the cancellation does, then used for another order.
    await prisma.$transaction((tx) => returnUsedCreditInTx(tx, order.id));
    await prisma.order.update({
      where: { id: order.id },
      data: { status: "CANCELLED" },
    });
    const second = await prisma.orderSession.create({
      data: {
        comicId,
        userId,
        status: "AWAITING_PAYMENT",
        coverType: "HARDCOVER",
        rawPhotoUrls: [],
        expiresAt: new Date("2100-01-01T00:00:00Z"),
        childName: `${MARK}Kiansh`,
        notificationEmail: `${MARK}${RUN}reuse2@example.test`,
      },
    });
    const order2 = await newOrder(second.id, "reuse2", {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: preview.id,
      razorpayOrderId: `order_${MARK}${RUN}reuse2`,
    });
    expect(session.id).not.toBe(second.id);
    await pay(order2.id, "b");

    const [first] = await bosOf(order.id);
    const [again] = await bosOf(order2.id);
    expect(first!.linkedDocumentId).toBe(rv.id);
    expect(again).toBeDefined();
    expect(again!.linkedDocumentId).toBeNull();
    expect(again!.paidPreviewId).toBeNull();
    expect(again!.advanceAdjusted.toString()).toBe("49");
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: order2.id } }))
        .billNumber
    ).toBe(again!.serial);
    await settled(again!.id);
  });

  it("a preview paid before the switch has no voucher: the book keeps the old bill number", async () => {
    await flag(false);
    const p = await paidPreview("legacy");
    await flag(true);
    expect(
      await prisma.billingDocument.count({
        where: { paidPreviewId: p.preview.id },
      })
    ).toBe(0);
    const order = await newOrder(p.session.id, p.id, {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: p.preview.id,
    });
    await pay(order.id);
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(row.billNumber).toMatch(/^BOS-\d{2}-\d{5}$/);
    expect(await bosOf(order.id)).toHaveLength(0);
  });

  it("a payment whose credit has gone is refused: the order is cancelled and gets no bill", async () => {
    const { order, preview } = await advanceOrder("gone");
    await prisma.paidPreview.update({
      where: { id: preview.id },
      data: { status: "LAPSED" },
    });
    await pay(order.id);
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(row.status).toBe("CANCELLED");
    expect(row.billNumber).toBeNull();
    expect(await bosOf(order.id)).toHaveLength(0);
  });
});

describe("a Credit Note and a Refund Voucher, issued by hand", () => {
  beforeAll(() => flag(true));

  async function billedAdvanceBook(label: string) {
    const p = await paidPreview(label);
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    const order = await newOrder(p.session.id, p.id, {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: p.preview.id,
    });
    await pay(order.id);
    const [bos] = await bosOf(order.id);
    await settled(rv.id);
    return { ...p, rv, order, bos: await settled(bos!.id) };
  }

  it("a Credit Note for the whole bill mirrors the bill's file name and is linked to it", async () => {
    const { bos, order } = await billedAdvanceBook("cn");
    store.mails.length = 0;
    const cn = await issueCreditNote({
      originalId: bos.id,
      reason: "Printed book returned",
      refundRef: "rfnd_test123",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });

    expect(cn.serial).toMatch(/^CN-\d{2}-\d{2}-\d{5}$/);
    expect(cn).toMatchObject({
      docType: "CN",
      status: "ISSUED",
      linkedDocumentId: bos.id,
      linkedSerial: bos.serial,
      orderId: order.id,
      grandTotal: "1049.00",
      stateCode: "29",
      razorpayRefundId: "rfnd_test123",
    });
    expect(cn.fileName).toBe(bos.pdfFilename!.replace(bos.serial, cn.serial));
    const done = await settled(cn.id);
    expect(done.pdfFilename).toBe(cn.fileName);
    if (hasPdftotext) {
      const text = textOf(store.files.get(done.pdfKey!)!);
      for (const part of [
        "Credit Note No:",
        "Orig. BOS No:",
        bos.serial,
        "Full Refund / Return",
        "1,049.00",
        "Refund Ref: rfnd_test123",
        "Reason: Printed book returned",
      ]) {
        expect(text).toContain(part);
      }
    }

    // The bill is untouched, a second Credit Note is refused, and the customer sees both.
    const billAfter = await prisma.billingDocument.findUniqueOrThrow({
      where: { id: bos.id },
    });
    expect(billAfter.status).toBe("ISSUED");
    expect(billAfter.pdfSha256).toBe(bos.pdfSha256);
    await expect(
      issueCreditNote({
        originalId: bos.id,
        reason: "Again",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow(/already exists/);
    const mine = await listCustomerBillingDocuments(userId);
    expect(
      mine.orders
        .find((g) => g.orderId === order.id)
        ?.documents.map((d) => d.docType)
    ).toEqual(["BOS", "CN"]);
  });

  it("a partial Credit Note says so, and more than the bill is refused", async () => {
    const { bos } = await billedAdvanceBook("cnpart");
    await expect(
      issueCreditNote({
        originalId: bos.id,
        amount: "1049.01",
        reason: "Too much",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow(/cannot be more/);
    await expect(
      issueCreditNote({
        originalId: bos.id,
        amount: "0",
        reason: "Nothing",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow(/more than zero/);
    const cn = await issueCreditNote({
      originalId: bos.id,
      amount: "300.50",
      reason: "Damaged cover",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    expect(cn.grandTotal).toBe("300.50");
    const done = await settled(cn.id);
    if (hasPdftotext) {
      const text = textOf(store.files.get(done.pdfKey!)!);
      expect(text).toContain("Partial Refund / Return");
      expect(text).toContain("1,049.00");
      expect(text).toContain("300.50");
    }
  });

  it("a Refund Voucher is refused for an advance that a bill already used, and for the wrong kind", async () => {
    const { rv, bos } = await billedAdvanceBook("rfvused");
    await expect(
      issueRefundVoucher({
        originalId: rv.id,
        reason: "Refund",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow(/Credit Note against that bill/);
    await expect(
      issueRefundVoucher({
        originalId: bos.id,
        reason: "Wrong",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow(/against a Receipt Voucher/);
    await expect(
      issueCreditNote({
        originalId: rv.id,
        reason: "Wrong",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow(/against a Bill of Supply/);
  });

  it("a Refund Voucher for an unused advance is issued once, linked to the voucher", async () => {
    const p = await paidPreview("rfv");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await settled(rv.id);
    store.mails.length = 0;
    const rfv = await issueRefundVoucher({
      originalId: rv.id,
      reason: "Technical error",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    expect(rfv).toMatchObject({
      docType: "RFV",
      linkedDocumentId: rv.id,
      linkedSerial: rv.serial,
      paidPreviewId: p.preview.id,
      grandTotal: "49.00",
    });
    expect(rfv.serial).toMatch(/^RFV-\d{2}-\d{2}-\d{5}$/);
    const done = await settled(rfv.id);
    // No cover type in a voucher's file name.
    expect(done.pdfFilename).not.toMatch(/Hardcover|Softcover/);
    await expect(
      issueRefundVoucher({
        originalId: rv.id,
        reason: "Twice",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow(/already exists/);
    // Two admins at the same instant: one document, the other refused.
    const q = await paidPreview("rfvrace");
    const rvQ = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: q.preview.id },
    });
    const results = await Promise.allSettled([
      issueRefundVoucher({
        originalId: rvQ.id,
        reason: "One",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      }),
      issueRefundVoucher({
        originalId: rvQ.id,
        reason: "Two",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      await prisma.billingDocument.count({
        where: { docType: "RFV", linkedDocumentId: rvQ.id },
      })
    ).toBe(1);
  });

  it("a cancelled document cannot be refunded, and a document that exists can be refunded with the switch off", async () => {
    // The original document proves the new regime for that purchase, so turning the switch off does not take the
    // refund of it away.
    const p = await paidPreview("rfvoff");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await flag(false);
    try {
      await expect(
        issueRefundVoucher({
          originalId: rv.id,
          reason: "Off",
          adminUserId: ADMIN,
          issuedAt: REFUND_AT,
        })
      ).resolves.toMatchObject({ docType: "RFV", linkedDocumentId: rv.id });
    } finally {
      await flag(true);
    }

    const gone = await paidPreview("rfvgone");
    const rvGone = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: gone.preview.id },
    });
    await prisma.billingDocument.update({
      where: { id: rvGone.id },
      data: { status: "CANCELLED" },
    });
    await expect(
      issueRefundVoucher({
        originalId: rvGone.id,
        reason: "Gone",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow(/cancelled/);
  });

  it("a Credit Note can be issued with the switch off, against a bill that exists", async () => {
    const { bos } = await billedAdvanceBook("cnoff");
    await flag(false);
    try {
      await expect(
        issueCreditNote({
          originalId: bos.id,
          reason: "Returned after the switch went off",
          adminUserId: ADMIN,
          issuedAt: REFUND_AT,
        })
      ).resolves.toMatchObject({ docType: "CN", linkedDocumentId: bos.id });
    } finally {
      await flag(true);
    }
  });
});

describe("a cancelled order keeps its Bill of Supply", () => {
  beforeAll(() => flag(true));

  it("shows that a Credit Note is due, and the bill is never changed or deleted", async () => {
    const { order } = await directOrder("cancel");
    await pay(order.id);
    const [bos] = await bosOf(order.id);
    await settled(bos!.id);
    await prisma.order.update({
      where: { id: order.id },
      data: { status: "CANCELLED", cancelledAt: new Date() },
    });

    const detail = await getAdminOrder(order.id);
    expect(detail.bill).toMatchObject({
      billNumber: bos!.serial,
      fileName: bos!.pdfFilename,
      creditNoteDue: true,
    });

    // The table refuses to change an amount or delete the row.
    await expect(
      prisma.billingDocument.update({
        where: { id: bos!.id },
        data: { grandTotal: 1 },
      })
    ).rejects.toThrow();
    await expect(
      prisma.billingDocument.delete({ where: { id: bos!.id } })
    ).rejects.toThrow();

    await issueCreditNote({
      originalId: bos!.id,
      reason: "Order cancelled",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    expect((await getAdminOrder(order.id)).bill).toMatchObject({
      creditNoteDue: false,
    });
  });
});

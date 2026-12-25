// The fixes after the reviews of the GST billing: a billing error never stops a payment being recorded, a fee
// bought again after a refund gets its own voucher, a Refund Voucher stops the later invoice, sub-admins see no
// new bills, downloads and sweeps work from the frozen documents, Razorpay's fee is saved, and the financial year
// changes at the India midnight of 31 March. They run against the Neon TEST branch only: the setup import below
// refuses any other database. Stored files and emails are replaced by in-memory stand-ins; Razorpay is a stub.
//
// The year boundary tests use the real dates 31 March and 1 April 2023 (financial years 2022 and 2023, which no other
// test and no real document uses). A billing document can never be deleted, so the clean-up switches the
// guard off for its own statement on this test database only, and also resets the counters of those two years.
import "../setup/env.js";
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
    html?: string;
    attachments?: { filename: string; content: Buffer }[];
  }[],
  // Make the Bill of Supply or the Receipt Voucher step fail after it has taken a serial and broken the transaction:
  // "logic" is an error that is swallowed, "transient" a statement timeout that must fail the payment transaction.
  failBook: false as false | "logic" | "transient",
  failVoucher: false,
  // What the stubbed Razorpay answers for a payment.
  fee: null as null | { fee: number; tax: number; created_at?: number },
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
vi.mock("../../src/lib/email.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/email.js")>()),
  sendEmail: async (params: (typeof store.mails)[number]) => {
    store.mails.push(params);
    return { messageId: "test" };
  },
}));
vi.mock("../../src/lib/razorpay.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/razorpay.js")>()),
  razorpay: {
    payments: {
      fetch: async (id: string) => ({
        id,
        status: "captured",
        ...(store.fee ?? { fee: null, tax: null }),
      }),
    },
  },
}));
vi.mock("../../src/services/session.service.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/services/session.service.js")
  >()),
  enqueuePaidGenerationJobs: async () => 0,
  maybeMarkPaidReady: async () => "pending",
}));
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
// The two issue steps run for real, except when a test asks for one to fail in the middle: after it has taken a
// serial it runs a statement that fails, which leaves the whole transaction in the failed state until the
// savepoint is rolled back.
vi.mock(
  "../../src/services/billing/billOfSupplyDocument.service.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../src/services/billing/billOfSupplyDocument.service.js")
      >();
    const { issueSerial } = await import(
      "../../src/services/billing/issueSerial.js"
    );
    return {
      ...actual,
      issueBillOfSupplyInTx: async (
        ...args: Parameters<typeof actual.issueBillOfSupplyInTx>
      ) => {
        if (store.failBook) {
          await issueSerial(args[0], "BOS", args[2]);
          if (store.failBook === "transient") {
            await args[0].$executeRaw`SET LOCAL statement_timeout = 50`;
            await args[0].$queryRaw`SELECT pg_sleep(2)`;
          }
          await args[0].$queryRaw`SELECT 1/0`;
        }
        return actual.issueBillOfSupplyInTx(...args);
      },
    };
  }
);
vi.mock(
  "../../src/services/billing/previewDocuments.service.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../src/services/billing/previewDocuments.service.js")
      >();
    const { issueSerial } = await import(
      "../../src/services/billing/issueSerial.js"
    );
    return {
      ...actual,
      issueReceiptVoucherInTx: async (
        ...args: Parameters<typeof actual.issueReceiptVoucherInTx>
      ) => {
        if (store.failVoucher) {
          await issueSerial(args[0], "RV", args[1].paidAt);
          await args[0].$queryRaw`SELECT 1/0`;
        }
        return actual.issueReceiptVoucherInTx(...args);
      },
    };
  }
);

import { prisma } from "../../src/lib/prisma.js";
import { logger } from "../../src/lib/logger.js";
import type { Prisma } from "../../src/generated/prisma/client.js";
import { applyPreviewPayment } from "../../src/services/paidPreview.service.js";
import {
  getAdminPaidPreviewSettings,
  listPaidPreviews,
} from "../../src/services/paidPreview.service.js";
import { getSessionPreviewView } from "../../src/services/paidPreviewView.service.js";
import { rebuyGuard } from "../../src/utils/paidPreview.js";
import { sweepPaidPreviews } from "../../src/services/paidPreviewSweep.service.js";
import { applyCapturedPayment } from "../../src/services/webhook.service.js";
import { returnUsedCreditInTx } from "../../src/services/paidPreviewCredit.service.js";
import {
  loadStoredBillOfSupply,
} from "../../src/services/billing/billOfSupplyDocument.service.js";
import {
  emailDocument,
  settleBillingDocuments,
} from "../../src/services/billing/billingDocument.service.js";
import { recordRazorpayFee } from "../../src/services/billing/razorpayFee.service.js";
import { countOrdersBilledTheOldWay } from "../../src/services/billing/billingFlag.js";
import {
  cancelBillingDocument,
  getAdminBillingDocument,
  getCustomerBillingDocument,
  listCustomerBillingDocuments,
  listOrderBillingDocuments,
} from "../../src/services/billing/billingDocumentRead.service.js";
import { issueRefundVoucher } from "../../src/services/billing/refundDocuments.service.js";
import { getAdminOrderDetail } from "../../src/services/order.service.js";
import {
  exportPreviewTaxReportCsv,
  getPaidPreviewMoney,
} from "../../src/services/paidPreviewFinance.service.js";
import { listPaidPreviewRecords } from "../../src/services/revenueRecords.service.js";
import { getBillOfSupplyHandler } from "../../src/controllers/order.controller.js";
import { endOfIstDay } from "../../src/services/billing/fyLabel.js";
import { ForbiddenError } from "../../src/utils/errors.js";
import { GST_BILLING_FLAG_KEY } from "../../src/config/billing.js";
import {
  deleteTestBillingDocuments,
  deleteTestCounters,
} from "../setup/billingCleanup.js";

const MARK = "__vitest_gstfix__";
const RUN = Math.random().toString(36).slice(2, 8);
// Real dates, in the two financial years only these tests use.
const FEE_PAID_AT = new Date("2023-03-01T10:00:00+05:30"); // offer ends 31 March 2023, end of the India day
// The sweeps run long after the year end. Far in the future on purpose: the test database is shared, and a sweep
// at a date this late finds no other document of the last week to draw or mail.
const SWEEP_AFTER_YEAR_END = new Date("2099-01-02T12:00:00+05:30");
const YEARS = [2022, 2023];
const ADMIN = "admin-user-id";
// A Refund Voucher made in a test is dated in the same test year, never now.
const REFUND_AT = new Date("2023-03-25T10:00:00+05:30");

let comicId = "";
let pageId = "";
let userId = "";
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

async function newSession(label: string, over: Partial<Prisma.OrderSessionUncheckedCreateInput> = {}) {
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
      ...over,
    },
  });
  ours.push(session.id);
  return { session, id };
}

/** A purchase waiting for its payment, as checkout leaves it. */
async function pending(
  label: string,
  data: Partial<Prisma.PaidPreviewUncheckedCreateInput> = {}
) {
  const { session, id } = await newSession(label, { status: "PREVIEW_READY" });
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
      ...data,
    },
  });
  return { preview, session, id };
}

const paymentAt = (at: Date, amount = 4900) => ({
  amount,
  currency: "INR",
  created_at: Math.floor(at.getTime() / 1000),
});

async function capture(
  p: { preview: { id: string; razorpayOrderId: string } },
  suffix: string,
  at = FEE_PAID_AT
) {
  const paymentId = `pay_${MARK}${RUN}${suffix}`;
  await applyPreviewPayment(
    p.preview.id,
    p.preview.razorpayOrderId,
    paymentId,
    paymentAt(at)
  );
  return paymentId;
}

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

async function directOrder(label: string, over: OrderOptions = {}) {
  const { session, id } = await newSession(label);
  const order = await newOrder(session.id, id, over);
  return { session, order, id };
}

async function pay(orderId: string, at: Date | undefined, suffix = "a") {
  const full = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { orderSession: true },
  });
  await applyCapturedPayment(
    full,
    full.razorpayOrderId!,
    `pay_${MARK}${RUN}${orderId.slice(0, 8)}${suffix}`,
    null,
    at
  );
  return full;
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
    { timeout: 15_000, interval: 200 }
  );
  return prisma.billingDocument.findUniqueOrThrow({
    where: { id: documentId },
  });
}

function textOf(pdf: Buffer): string {
  const dir = mkdtempSync(path.join(tmpdir(), "fix-pdf-"));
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

const counterOf = async (series: "BOS" | "RV" | "INV", year: number) =>
  (
    await prisma.documentCounter.findUnique({
      where: { series_financialYear: { series, financialYear: year } },
    })
  )?.lastSeq ?? 0;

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
  const sessions = await prisma.orderSession.findMany({
    where: { comic: { title: { startsWith: MARK } } },
    select: { id: true },
  });
  const sessionIds = sessions.map((s) => s.id);
  // Only the documents of these tests, and never those of a financial year real documents are made in.
  await deleteTestBillingDocuments({
    OR: [
      { orderId: { in: orderIds } },
      { paidPreviewId: { in: previewIds } },
      { orderSessionId: { in: sessionIds } },
    ],
  });
  await deleteTestCounters(YEARS);
  await prisma.orderRefund.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.webhookEvent.deleteMany({
    where: { orderId: { in: orderIds } },
  });
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.paidPreviewRefund.deleteMany({
    where: { paidPreview: bySession },
  });
  await prisma.pageVersion.deleteMany({
    where: { orderSessionId: { in: sessionIds } },
  });
  await prisma.paidPreview.deleteMany({ where: bySession });
  await prisma.orderSession.deleteMany({
    where: { comic: { title: { startsWith: MARK } } },
  });
  await prisma.page.deleteMany({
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

// The switch is one row of a shared database: another run of the billing tests may set it in between, so each test
// sets it again to on before it starts (the tests that need it off set it inside themselves).
beforeEach(async () => {
  await flag(true);
  store.mails.length = 0;
  store.failBook = false;
  store.failVoucher = false;
  store.fee = null;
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

describe("a billing error never stops a payment being recorded", () => {
  beforeAll(() => flag(true));

  it("a book whose bill step fails is PAID with the old bill number, and no serial is taken", async () => {
    const before = await counterOf("BOS", 2022);
    const { order } = await directOrder("savebook");
    store.failBook = "logic";
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(row.status).toBe("PAID");
    expect(row.razorpayPaymentId).toMatch(/^pay_/);
    // The old numbering, not the new one.
    expect(row.billNumber).toMatch(/^BOS-\d{2}-\d{5}$/);
    expect(await bosOf(order.id)).toHaveLength(0);
    // The serial the failed step took was undone with it.
    expect(await counterOf("BOS", 2022)).toBe(before);
    const session = await prisma.orderSession.findUniqueOrThrow({
      where: { id: row.orderSessionId },
    });
    expect(["PAID", "GENERATING_PAID"]).toContain(session.status);

    // The next book is numbered as if nothing had happened: no gap.
    store.failBook = false;
    const next = await directOrder("savebook2");
    await pay(next.order.id, new Date("2023-03-15T12:00:00+05:30"));
    const [bos] = await bosOf(next.order.id);
    expect(bos!.seq).toBe(before + 1);
  });

  it("a fee whose voucher step fails is recorded as PAID with no voucher, none promised, and no serial taken", async () => {
    const before = await counterOf("RV", 2022);
    const p = await pending("savefee");
    store.failVoucher = true;
    await capture(p, "savefee");

    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("PAID");
    expect(row.razorpayPaymentId).toBe(`pay_${MARK}${RUN}savefee`);
    expect(row.receiptDocumentId).toBeNull();
    expect(
      await prisma.billingDocument.count({
        where: { paidPreviewId: p.preview.id },
      })
    ).toBe(0);
    expect(await counterOf("RV", 2022)).toBe(before);
    // The "fee received" mail does not promise a receipt that will never come.
    await vi.waitFor(() => expect(store.mails.length).toBeGreaterThan(0), {
      timeout: 15_000,
      interval: 200,
    });
    const mail = store.mails.find((m) => m.subject.includes("preview fee"));
    expect(mail?.html ?? "").not.toContain("receipt voucher");
  });

  it("a book bought with a credit whose bill step fails keeps the old bill, the credit stays used and the voucher stays open", async () => {
    const before = await counterOf("BOS", 2022);
    const p = await pending("saveadvance");
    await capture(p, "saveadvance");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    const order = await newOrder(p.session.id, "saveadvanceord", {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: p.preview.id,
    });
    const waiting = await countOrdersBilledTheOldWay();
    store.failBook = "logic";
    await pay(order.id, new Date("2023-03-20T10:00:00+05:30"));

    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe("PAID");
    // Left as it is by design: the old bill number, the credit used, the voucher with no bill citing it. The team
    // settles such an order by hand, and the daily summary counts them.
    expect(row.billNumber).toMatch(/^BOS-\d{2}-\d{5}$/);
    expect(await bosOf(order.id)).toHaveLength(0);
    expect(await counterOf("BOS", 2022)).toBe(before);
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("APPLIED");
    expect(
      await prisma.billingDocument.count({ where: { linkedDocumentId: rv.id } })
    ).toBe(0);
    expect(await countOrdersBilledTheOldWay()).toBeGreaterThanOrEqual(waiting + 1);
  });

  it("the daily count leaves out a book bought with a credit paid before the switch, and an order older than 30 days", async () => {
    const stamp = `${Date.now()}`.slice(-5);
    let serialNo = 0;
    const oldBill = () => {
      serialNo += 1;
      return `BOS-99-${stamp.slice(0, 4)}${serialNo}`;
    };
    const base = await countOrdersBilledTheOldWay();

    // Billed the old way with a voucher behind its credit: this is the failure the summary is there to show.
    const withVoucher = await pending("oldwayrv");
    await capture(withVoucher, "oldwayrv");
    await newOrder(withVoucher.session.id, withVoucher.id, {
      paidPreviewId: withVoucher.preview.id,
      previewAdvance: 49,
      billNumber: oldBill(),
      billIssuedAt: new Date(),
    });
    const direct = await directOrder("oldwaydirect", {
      billNumber: oldBill(),
      billIssuedAt: new Date(),
    });
    expect(direct.order.id).toBeTruthy();
    expect(await countOrdersBilledTheOldWay()).toBe(base + 2);

    // A credit paid before the switch has no voucher: its book keeps the old bill on purpose.
    const early = await pending("oldwayearly", { status: "PAID" });
    await newOrder(early.session.id, early.id, {
      paidPreviewId: early.preview.id,
      previewAdvance: 49,
      billNumber: oldBill(),
      billIssuedAt: new Date(),
    });
    expect(await countOrdersBilledTheOldWay()).toBe(base + 2);

    // And one billed more than 30 days ago is not in the summary any more, though the switch was turned on before it.
    await prisma.systemConfig.update({
      where: { key: GST_BILLING_FLAG_KEY },
      data: { updatedAt: new Date(Date.now() - 40 * 86_400_000) },
    });
    try {
      // The earlier orders of other tests now count too, so the count is compared with itself.
      const counted = await countOrdersBilledTheOldWay();
      await directOrder("oldwayancient", {
        billNumber: oldBill(),
        billIssuedAt: new Date(Date.now() - 31 * 86_400_000),
      });
      await directOrder("oldwayrecent", {
        billNumber: oldBill(),
        billIssuedAt: new Date(Date.now() - 29 * 86_400_000),
      });
      expect(await countOrdersBilledTheOldWay()).toBe(counted + 1);
    } finally {
      await flag(true);
    }
  });

  it("a database error that passes fails the payment transaction instead, so the payment is delivered again", async () => {
    const before = await counterOf("BOS", 2022);
    const { order } = await directOrder("savetransient");
    store.failBook = "transient";
    await expect(
      pay(order.id, new Date("2023-03-15T11:00:00+05:30"))
    ).rejects.toThrow();

    // Nothing of the payment was recorded, and no serial was taken: the retry starts clean.
    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe("CREATED");
    expect(await bosOf(order.id)).toHaveLength(0);
    expect(await counterOf("BOS", 2022)).toBe(before);

    store.failBook = false;
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    expect(bos!.seq).toBe(before + 1);
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status
    ).toBe("PAID");
  });
});

describe("the switch turned off after it was on", () => {
  it("leaves a purchase that has a voucher in the new documents: its invoice and its book bill", async () => {
    await flag(true);
    const lapsing = await pending("offinv");
    await capture(lapsing, "offinv");
    const rvLapsing = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: lapsing.preview.id },
    });
    await withMadePage(lapsing.session.id, lapsing.preview.id);

    const bought = await pending("offbos");
    await capture(bought, "offbos");
    const rvBought = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: bought.preview.id },
    });
    const order = await newOrder(bought.session.id, "offbosord", {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: bought.preview.id,
    });

    // A direct order has no voucher: it takes the old bill while the switch is off.
    const direct = await directOrder("offdirect");
    await flag(false);
    try {
      await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
      await pay(order.id, new Date("2023-03-20T10:00:00+05:30"));
      await pay(direct.order.id, new Date("2023-03-20T11:00:00+05:30"));
    } finally {
      await flag(true);
    }

    const inv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "INV", paidPreviewId: lapsing.preview.id },
    });
    expect(inv.linkedDocumentId).toBe(rvLapsing.id);
    const [bos] = await bosOf(order.id);
    expect(bos!.linkedDocumentId).toBe(rvBought.id);
    expect(bos!.serial).toMatch(/^BOS-22-23-\d{5}$/);
    expect(
      (bos!.pdfInput as { advanceRefSerial?: string }).advanceRefSerial
    ).toBe(rvBought.serial);
    expect(await bosOf(direct.order.id)).toHaveLength(0);
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: direct.order.id } }))
        .billNumber
    ).toMatch(/^BOS-\d{2}-\d{5}$/);
  });
});

describe("a fee bought again after a refund", () => {
  beforeAll(() => flag(true));

  it("gets its own voucher for the second payment, and the invoice at the lapse cites the second", async () => {
    const p = await pending("rebuy");
    const firstPay = await capture(p, "rebuy1");
    const first = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", razorpayPaymentId: firstPay },
    });
    expect(first.paidPreviewId).toBe(p.preview.id);
    expect(first.stateCode).toBe("29");
    await settled(first.id);

    // All the pages failed: the fee is refunded and paid out. Then the customer buys again in another state, as
    // the checkout reopens the same purchase (the reopening itself is covered by the unit tests).
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: { status: "REFUNDED", refundedAt: new Date() },
    });
    await prisma.paidPreviewRefund.create({
      data: {
        paidPreviewId: p.preview.id,
        razorpayOrderId: p.preview.razorpayOrderId,
        razorpayPaymentId: firstPay,
        razorpayRefundId: `rfnd_${MARK}${RUN}rebuy`,
        amount: 4900,
        currency: "INR",
        status: "PROCESSED",
      },
    });
    const secondOrder = `order_${MARK}${RUN}rebuy2`;
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: {
        status: "PENDING",
        razorpayOrderId: secondOrder,
        placeOfSupplyState: "Maharashtra",
        placeOfSupplyStateCode: "27",
        paidAt: null,
        expiresAt: null,
        refundedAt: null,
        receiptDocumentId: null,
        supersededRazorpayOrderIds: {
          push: [p.preview.razorpayOrderId, `pay:${firstPay}`],
        },
      },
    });
    store.mails.length = 0;
    const secondPay = `pay_${MARK}${RUN}rebuy2`;
    await applyPreviewPayment(
      p.preview.id,
      secondOrder,
      secondPay,
      paymentAt(new Date("2023-03-01T15:00:00+05:30"))
    );

    // Two vouchers, one for each payment, each with its own state and amount.
    const vouchers = await prisma.billingDocument.findMany({
      where: { docType: "RV", orderSessionId: p.session.id },
      orderBy: { seq: "asc" },
    });
    expect(vouchers).toHaveLength(2);
    const [rv1, rv2] = vouchers;
    expect(rv1!.id).toBe(first.id);
    expect(rv1!).toMatchObject({ razorpayPaymentId: firstPay, stateCode: "29" });
    expect(rv2!).toMatchObject({
      razorpayPaymentId: secondPay,
      stateCode: "27",
      stateName: "Maharashtra",
      paidPreviewId: null,
    });
    expect(rv2!.grandTotal.toString()).toBe("49");
    expect(rv2!.serial).not.toBe(rv1!.serial);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.receiptDocumentId).toBe(rv2!.id);

    // The second voucher is drawn and emailed, and the "fee received" mail may now promise it.
    const done = await settled(rv2!.id);
    await vi.waitFor(
      () => {
        const fee = store.mails.find((m) => m.subject.includes("preview fee"));
        expect(fee?.html ?? "").toContain("receipt voucher");
      },
      { timeout: 15_000, interval: 200 }
    );
    if (hasPdftotext) {
      const text = textOf(store.files.get(done.pdfKey!)!);
      expect(text).toContain("Maharashtra");
      expect(text).toContain(secondPay);
    }

    // The customer sees both vouchers, and can download the second.
    const mine = await listCustomerBillingDocuments(userId);
    const group = mine.paidPreviews.find((g) => g.paidPreviewId === p.preview.id);
    expect(group?.documents.map((d) => d.serial)).toEqual([
      rv1!.serial,
      rv2!.serial,
    ]);
    await expect(
      getCustomerBillingDocument(rv2!.id, userId)
    ).resolves.toMatchObject({ id: rv2!.id });
    await expect(
      getCustomerBillingDocument(rv2!.id, "someone-else")
    ).rejects.toThrow("Document not found");

    // The offer ends: the Tax Invoice is for the second payment, in the second state (IGST), and cites the second
    // voucher.
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    const lapsed = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(lapsed.status).toBe("LAPSED");
    const invoices = await prisma.billingDocument.findMany({
      where: { docType: "INV", paidPreviewId: p.preview.id },
    });
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({
      linkedDocumentId: rv2!.id,
      razorpayPaymentId: secondPay,
      stateCode: "27",
    });
    expect(invoices[0]!.igst.toString()).toBe("7.48");
    expect(invoices[0]!.cgst.toString()).toBe("0");
    expect(
      (invoices[0]!.pdfInput as { advanceRefSerial?: string }).advanceRefSerial
    ).toBe(rv2!.serial);

    // The admin sees both vouchers on the preview's documents too.
    const order = await directOrder("rebuyorder", { paidPreviewId: p.preview.id });
    const listed = await listOrderBillingDocuments(order.order.id);
    expect(listed.documents.map((d) => d.serial)).toEqual(
      expect.arrayContaining([rv1!.serial, rv2!.serial, invoices[0]!.serial])
    );
  });

  it("a book bought with the second voucher cites it, not the refunded first", async () => {
    const p = await pending("rebuybook");
    const firstPay = await capture(p, "rebuybook1");
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: { status: "REFUNDED", refundedAt: new Date() },
    });
    await prisma.paidPreviewRefund.create({
      data: {
        paidPreviewId: p.preview.id,
        razorpayOrderId: p.preview.razorpayOrderId,
        razorpayPaymentId: firstPay,
        razorpayRefundId: `rfnd_${MARK}${RUN}rebuybook`,
        amount: 4900,
        currency: "INR",
        status: "PROCESSED",
      },
    });
    const secondOrder = `order_${MARK}${RUN}rebuybook2`;
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: {
        status: "PENDING",
        razorpayOrderId: secondOrder,
        paidAt: null,
        expiresAt: null,
        refundedAt: null,
        receiptDocumentId: null,
      },
    });
    await applyPreviewPayment(
      p.preview.id,
      secondOrder,
      `pay_${MARK}${RUN}rebuybook2`,
      paymentAt(new Date("2023-03-01T15:00:00+05:30"))
    );
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    const order = await newOrder(p.session.id, "rebuybookord", {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: p.preview.id,
    });
    await pay(order.id, new Date("2023-03-20T10:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    expect(bos!.linkedDocumentId).toBe(row.receiptDocumentId);
    expect(bos!.advanceAdjusted.toString()).toBe("49");
    await settled(bos!.id);
  });
});

/** Refunds the fee of a purchase at Razorpay (paid out), and has the customer buy it again: a second payment. */
async function refundAndBuyAgain(
  p: { preview: { id: string; razorpayOrderId: string } },
  paidWith: string,
  label: string,
  at: Date
) {
  const row = await prisma.paidPreview.findUniqueOrThrow({
    where: { id: p.preview.id },
  });
  await prisma.paidPreview.update({
    where: { id: p.preview.id },
    data: { status: "REFUNDED", refundedAt: new Date() },
  });
  await prisma.paidPreviewRefund.create({
    data: {
      paidPreviewId: p.preview.id,
      razorpayOrderId: row.razorpayOrderId,
      razorpayPaymentId: paidWith,
      razorpayRefundId: `rfnd_${MARK}${RUN}${label}`,
      amount: 4900,
      currency: "INR",
      status: "PROCESSED",
    },
  });
  const nextOrder = `order_${MARK}${RUN}${label}`;
  await prisma.paidPreview.update({
    where: { id: p.preview.id },
    data: {
      status: "PENDING",
      razorpayOrderId: nextOrder,
      paidAt: null,
      expiresAt: null,
      refundedAt: null,
      receiptDocumentId: null,
      supersededRazorpayOrderIds: {
        push: [row.razorpayOrderId, `pay:${paidWith}`],
      },
    },
  });
  const nextPay = `pay_${MARK}${RUN}${label}`;
  await applyPreviewPayment(p.preview.id, nextOrder, nextPay, paymentAt(at));
  return nextPay;
}

const voucherOf = (razorpayPaymentId: string) =>
  prisma.billingDocument.findFirstOrThrow({
    where: { docType: "RV", razorpayPaymentId },
  });

describe("a fee bought again twice", () => {
  beforeAll(() => flag(true));

  it("shows every voucher to the customer and the admin, and takes a Refund Voucher against the second", async () => {
    const p = await pending("rebuy3");
    const pay1 = await capture(p, "rebuy3a");
    const rv1 = await voucherOf(pay1);
    const pay2 = await refundAndBuyAgain(p, pay1, "rebuy3b", new Date("2023-03-01T12:00:00+05:30"));
    const rv2 = await voucherOf(pay2);
    const pay3 = await refundAndBuyAgain(p, pay2, "rebuy3c", new Date("2023-03-01T14:00:00+05:30"));
    const rv3 = await voucherOf(pay3);
    expect(rv1.paidPreviewId).toBe(p.preview.id);
    expect(rv2.paidPreviewId).toBeNull();
    expect(rv3.paidPreviewId).toBeNull();
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    // Only the third is the purchase's voucher now: the second was found by nothing but the book it was made for.
    expect(row.receiptDocumentId).toBe(rv3.id);

    // A Refund Voucher against the second voucher: the purchase is not touched (its advance is the third's).
    const rfv2 = await issueRefundVoucher({
      originalId: rv2.id,
      reason: "Refunded by hand",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    expect(rfv2.linkedDocumentId).toBe(rv2.id);
    expect(rfv2.paidPreviewId).toBeNull();
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("PAID");

    // The customer sees all three vouchers and the Refund Voucher, and can open each of them.
    const mine = await listCustomerBillingDocuments(userId);
    const group = mine.paidPreviews.find((g) => g.paidPreviewId === p.preview.id);
    expect(group?.documents.map((d) => d.serial)).toEqual([
      rv1.serial,
      rv2.serial,
      rv3.serial,
      rfv2.serial,
    ]);
    for (const id of [rv1.id, rv2.id, rv3.id, rfv2.id]) {
      await expect(getCustomerBillingDocument(id, userId)).resolves.toMatchObject({ id });
      await expect(getCustomerBillingDocument(id, "someone-else")).rejects.toThrow(
        "Document not found"
      );
    }
    // Another customer's list has none of them.
    const other = await listCustomerBillingDocuments("someone-else");
    expect(other.paidPreviews).toHaveLength(0);

    // The admin sees them all on the order that used the purchase.
    const order = await directOrder("rebuy3order", { paidPreviewId: p.preview.id });
    const listed = await listOrderBillingDocuments(order.order.id);
    expect(listed.documents.map((d) => d.serial)).toEqual(
      expect.arrayContaining([rv1.serial, rv2.serial, rv3.serial, rfv2.serial])
    );

    // The offer ends: the invoice cites the third voucher. A Refund Voucher against the first is still allowed (that
    // payment was refunded at Razorpay and only the paper is left), but not against the third, which the invoice
    // settled.
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    const inv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "INV", paidPreviewId: p.preview.id },
    });
    expect(inv.linkedDocumentId).toBe(rv3.id);
    await expect(
      issueRefundVoucher({
        originalId: rv1.id,
        reason: "Paper for the first payment",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).resolves.toMatchObject({ docType: "RFV", linkedDocumentId: rv1.id });
    await expect(
      issueRefundVoucher({
        originalId: rv3.id,
        reason: "x",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow("invoiced as Tax Invoice");
  });
});

describe("a Refund Voucher on a fee that is still PAID", () => {
  beforeAll(() => flag(true));

  it("ends the purchase as refunded, with one refund row already paid out, and no invoice follows", async () => {
    const p = await pending("rfvlapse");
    const paid = await capture(p, "rfvlapse");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await settled(rv.id);

    const rfv = await issueRefundVoucher({
      originalId: rv.id,
      reason: "Refunded by hand",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    expect(rfv.docType).toBe("RFV");
    const ended = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(ended.status).toBe("REFUNDED");
    expect(ended.refundedAt).not.toBeNull();
    expect(ended.heldOrderId).toBeNull();
    // Paper only, but the purchase is not stranded: its refund is recorded as paid out, so nothing is sent to
    // Razorpay (a row still to be requested would be sent by the sweep) and the customer is not mailed.
    const rows = await prisma.paidPreviewRefund.findMany({
      where: { paidPreviewId: p.preview.id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      razorpayPaymentId: paid,
      razorpayOrderId: p.preview.razorpayOrderId,
      razorpayRefundId: null,
      amount: 4900,
      currency: "INR",
      status: "PROCESSED",
    });
    expect(rows[0]!.notifiedAt).not.toBeNull();
    expect(
      await prisma.paidPreviewRefund.count({
        where: {
          paidPreviewId: p.preview.id,
          status: { in: ["REQUESTED", "PENDING"] },
        },
      })
    ).toBe(0);

    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    const after = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(after.status).toBe("REFUNDED");
    expect(after.invoiceNumber).toBeNull();
    expect(
      await prisma.billingDocument.count({
        where: { docType: "INV", paidPreviewId: p.preview.id },
      })
    ).toBe(0);
  });

  it("is refused when it is for less than the whole advance, and nothing changes", async () => {
    const p = await pending("rfvpartial");
    await capture(p, "rfvpartial");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await expect(
      issueRefundVoucher({
        originalId: rv.id,
        amount: "20.00",
        reason: "x",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow("A Refund Voucher for an advance covers the whole advance");
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("PAID");
    expect(
      await prisma.billingDocument.count({
        where: { docType: "RFV", paidPreviewId: p.preview.id },
      })
    ).toBe(0);
    // The whole advance, given in full, is issued.
    await expect(
      issueRefundVoucher({
        originalId: rv.id,
        amount: "49.00",
        reason: "x",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).resolves.toMatchObject({ docType: "RFV" });
  });

  it("leaves a purchase that already ended another way as it is, and allows less than the whole there", async () => {
    const p = await pending("rfvended");
    const paid = await capture(p, "rfvended");
    const rv = await voucherOf(paid);
    // Refunded at Razorpay before the paper was made.
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: { status: "REFUNDED", refundedAt: new Date("2023-03-05T10:00:00Z") },
    });
    await expect(
      issueRefundVoucher({
        originalId: rv.id,
        amount: "20.00",
        reason: "Part of it was refunded",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).resolves.toMatchObject({ docType: "RFV" });
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("REFUNDED");
    expect(row.refundedAt?.toISOString()).toBe("2023-03-05T10:00:00.000Z");
  });

  it("makes the credit gone: a book bought with it is cancelled and refunded, with no bill", async () => {
    const p = await pending("rfvbook");
    await capture(p, "rfvbook");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await issueRefundVoucher({
      originalId: rv.id,
      reason: "Refunded by hand",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    const order = await newOrder(p.session.id, "rfvbookord", {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: p.preview.id,
    });
    await pay(order.id, new Date("2023-03-20T10:00:00+05:30"));
    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe("CANCELLED");
    expect(await bosOf(order.id)).toHaveLength(0);
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("REFUNDED");
  });

  it("makes the credit gone also for a purchase an earlier Refund Voucher left PAID", async () => {
    const p = await pending("rfvlegacy");
    await capture(p, "rfvlegacy");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await issueRefundVoucher({
      originalId: rv.id,
      reason: "Refunded by hand",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    // How such a purchase was left before a Refund Voucher ended it: still PAID, and no refund row.
    await prisma.paidPreviewRefund.deleteMany({
      where: { paidPreviewId: p.preview.id },
    });
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: { status: "PAID", refundedAt: null },
    });
    const order = await newOrder(p.session.id, "rfvlegacyord", {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: p.preview.id,
    });
    await pay(order.id, new Date("2023-03-20T10:00:00+05:30"));
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status
    ).toBe("CANCELLED");
    expect(await bosOf(order.id)).toHaveLength(0);

    // And the lapse of such a purchase still makes no invoice.
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(row.status).toBe("LAPSED");
    expect(row.invoiceNumber).toBeNull();
    expect(
      await prisma.billingDocument.count({
        where: { docType: "INV", paidPreviewId: p.preview.id },
      })
    ).toBe(0);
  });

  it("and a lapse racing it end with exactly one of the two documents, over several rounds", async () => {
    const won = { RFV: 0, INV: 0 };
    for (const label of ["race1", "race2", "race3", "race4", "race5", "race6"]) {
      const p = await pending(label);
      await capture(p, label);
      const rv = await prisma.billingDocument.findFirstOrThrow({
        where: { docType: "RV", paidPreviewId: p.preview.id },
      });
      await withMadePage(p.session.id, p.preview.id);
      const [refund] = await Promise.allSettled([
        issueRefundVoucher({
          originalId: rv.id,
          reason: "Refunded by hand",
          adminUserId: ADMIN,
          issuedAt: REFUND_AT,
        }),
        sweepPaidPreviews(SWEEP_AFTER_YEAR_END, [p.session.id]),
      ]);
      const made = await prisma.billingDocument.findMany({
        where: {
          docType: { in: ["RFV", "INV"] },
          OR: [{ paidPreviewId: p.preview.id }, { linkedDocumentId: rv.id }],
        },
        select: { docType: true },
      });
      // The invariant: exactly one of the two documents, never both and never none.
      expect(made).toHaveLength(1);
      const kind = made[0]!.docType as "RFV" | "INV";
      won[kind] += 1;
      const status = (
        await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } })
      ).status;
      const rows = await prisma.paidPreviewRefund.count({
        where: { paidPreviewId: p.preview.id },
      });
      // The purchase and its refund row agree with the document that was made.
      if (kind === "RFV") {
        expect(refund!.status).toBe("fulfilled");
        expect(status).toBe("REFUNDED");
        expect(rows).toBe(1);
      } else {
        expect(refund!.status).toBe("rejected");
        expect(status).toBe("LAPSED");
        expect(rows).toBe(0);
      }
    }
    expect(won.RFV + won.INV).toBe(6);
  });

  it("cannot be issued once the advance is settled by a Tax Invoice or a Bill of Supply", async () => {
    const lapsed = await pending("rfvinv");
    await capture(lapsed, "rfvinv");
    await withMadePage(lapsed.session.id, lapsed.preview.id);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    const rvLapsed = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: lapsed.preview.id },
    });
    await expect(
      issueRefundVoucher({
        originalId: rvLapsed.id,
        reason: "x",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow("invoiced as Tax Invoice");

    const used = await pending("rfvbos");
    await capture(used, "rfvbos");
    const order = await newOrder(used.session.id, "rfvbosord", {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: used.preview.id,
    });
    await pay(order.id, new Date("2023-03-20T10:00:00+05:30"));
    const rvUsed = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: used.preview.id },
    });
    await expect(
      issueRefundVoucher({
        originalId: rvUsed.id,
        reason: "x",
        adminUserId: ADMIN,
        issuedAt: REFUND_AT,
      })
    ).rejects.toThrow("used for Bill of Supply");
  });
});

describe("a Refund Voucher that ends an unused fee: what follows", () => {
  beforeAll(() => flag(true));

  /** What the customer's book page shows of the purchase. */
  async function customerView(sessionId: string) {
    const session = await prisma.orderSession.findUniqueOrThrow({
      where: { id: sessionId },
      include: { order: { select: { status: true } }, paidPreview: true },
    });
    return getSessionPreviewView(session as never, []);
  }

  async function paidWithVoucher(label: string) {
    const p = await pending(label);
    const paid = await capture(p, label);
    return { ...p, paid, rv: await voucherOf(paid) };
  }

  const voucher = (originalId: string, over: Record<string, unknown> = {}) =>
    issueRefundVoucher({
      originalId,
      reason: "Refunded by hand",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
      ...over,
    });

  it("shows the customer a fee that is refunded, which can be bought again, and the admin a refunded fee", async () => {
    const p = await paidWithVoucher("rfvview");
    await voucher(p.rv.id);

    const view = await customerView(p.session.id);
    expect(view.paidPreview).toMatchObject({
      status: "REFUNDED",
      canBuyAgain: true,
      refund: { state: "PAID_OUT" },
    });
    // The same guard checkout uses to let the preview be bought again.
    expect(
      await prisma.paidPreview.count({ where: { id: p.preview.id, ...rebuyGuard } })
    ).toBe(1);

    const listed = await listPaidPreviews({ page: 1, pageSize: 100, status: "REFUNDED" });
    const entry = listed.entries.find((e) => e.id === p.preview.id);
    expect(entry?.feeRefund).toBe("DONE");
  });

  it("is refused while the fee payment is in a dispute, with its own message, and changes nothing", async () => {
    const p = await paidWithVoucher("rfvdispute");
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: { disputeId: `disp_${MARK}${RUN}`, disputeStatus: "open" },
    });
    await expect(voucher(p.rv.id)).rejects.toThrow(
      "This fee payment is in a dispute and cannot be refunded yet"
    );
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("PAID");
    expect(
      await prisma.billingDocument.count({
        where: { docType: "RFV", linkedDocumentId: p.rv.id },
      })
    ).toBe(0);
    expect(
      await prisma.paidPreviewRefund.count({ where: { paidPreviewId: p.preview.id } })
    ).toBe(0);

    // A dispute that is over (won) no longer stops it.
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: { disputeStatus: "won" },
    });
    await expect(voucher(p.rv.id)).resolves.toMatchObject({ docType: "RFV" });
  });

  it("is refused with the book payment message only while a book payment holds the credit", async () => {
    const p = await paidWithVoucher("rfvheld");
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: { heldAt: new Date() },
    });
    await expect(voucher(p.rv.id)).rejects.toThrow(
      "A book payment using this credit may be in progress"
    );
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("PAID");
    expect(
      await prisma.paidPreviewRefund.count({ where: { paidPreviewId: p.preview.id } })
    ).toBe(0);
  });

  it("goes through a purchase bought again: its second voucher can end it too, with a refund id typed twice", async () => {
    const p = await paidWithVoucher("rfvrebuy");
    const ref = `rfnd_${MARK}${RUN}rfvrebuy`;
    await voucher(p.rv.id, { refundRef: ref });
    const first = await prisma.paidPreviewRefund.findFirstOrThrow({
      where: { paidPreviewId: p.preview.id },
    });
    expect(first.razorpayRefundId).toBe(ref);
    expect(first.status).toBe("PROCESSED");

    // The customer buys it again: the same row goes back to unpaid with a new Razorpay order, as checkout does.
    const secondOrder = `order_${MARK}${RUN}rfvrebuy2`;
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: {
        status: "PENDING",
        razorpayOrderId: secondOrder,
        paidAt: null,
        expiresAt: null,
        refundedAt: null,
        receiptDocumentId: null,
        supersededRazorpayOrderIds: {
          push: [p.preview.razorpayOrderId, `pay:${p.paid}`],
        },
      },
    });
    const secondPay = `pay_${MARK}${RUN}rfvrebuy2`;
    await applyPreviewPayment(
      p.preview.id,
      secondOrder,
      secondPay,
      paymentAt(new Date("2023-03-01T15:00:00+05:30"))
    );
    const rv2 = await voucherOf(secondPay);
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("PAID");

    // The same reference typed again does not break the second voucher: the unique column is left empty.
    await expect(voucher(rv2.id, { refundRef: ref })).resolves.toMatchObject({
      docType: "RFV",
      linkedDocumentId: rv2.id,
    });
    const rows = await prisma.paidPreviewRefund.findMany({
      where: { paidPreviewId: p.preview.id },
      orderBy: { createdAt: "asc" },
    });
    expect(rows.map((r) => r.razorpayPaymentId)).toEqual([p.paid, secondPay]);
    expect(rows.map((r) => r.status)).toEqual(["PROCESSED", "PROCESSED"]);
    expect(rows[1]!.razorpayRefundId).toBeNull();
    const ended = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: p.preview.id },
    });
    expect(ended.status).toBe("REFUNDED");
    // The customer sees the second refund as paid out, and the first one's row is untouched.
    expect(await customerView(p.session.id)).toMatchObject({
      paidPreview: { canBuyAgain: true, refund: { state: "PAID_OUT" } },
    });
  });

  it("is not undone or doubled by a later message from Razorpay about the same payment", async () => {
    const { recordPreviewRefundEvent } = await vi.importActual<
      typeof import("../../src/services/paidPreviewRefund.service.js")
    >("../../src/services/paidPreviewRefund.service.js");
    const p = await paidWithVoucher("rfvevent");
    const ref = `rfnd_${MARK}${RUN}rfvevent`;
    await voucher(p.rv.id, { refundRef: ref });
    const before = await prisma.paidPreviewRefund.findFirstOrThrow({
      where: { paidPreviewId: p.preview.id },
    });

    // The team also refunded the money in the Razorpay dashboard (a refund with no receipt of ours), and the same
    // refund is reported again under the id that was typed on the voucher, in each state it passes through.
    const outside = { id: `rfnd_${MARK}${RUN}dash`, amount: 4900, receipt: null, status: "processed" };
    await expect(recordPreviewRefundEvent(p.paid, outside, "PROCESSED")).resolves.toBe(true);
    for (const status of ["PENDING", "PROCESSED", "FAILED"] as const) {
      await expect(
        recordPreviewRefundEvent(p.paid, { ...outside, id: ref }, status)
      ).resolves.toBe(true);
    }
    const after = await prisma.paidPreviewRefund.findMany({
      where: { paidPreviewId: p.preview.id },
    });
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: before.id,
      status: "PROCESSED",
      razorpayRefundId: ref,
      failureReason: before.failureReason,
      notifiedAt: before.notifiedAt,
    });
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("REFUNDED");
    // And no mail went to the customer for any of it, beyond the voucher's own.
    expect(store.mails.filter((m) => /refund/i.test(m.subject) && !/voucher/i.test(m.subject))).toHaveLength(0);
  });

  it("cannot be cancelled once it ended the purchase, and a voucher that did not end one still can", async () => {
    const p = await paidWithVoucher("rfvcancel");
    const rfv = await voucher(p.rv.id);
    await expect(
      cancelBillingDocument(rfv.id, "Issued by mistake", ADMIN)
    ).rejects.toThrow(
      "This Refund Voucher ended the paid preview and cannot be cancelled"
    );
    expect(
      (await prisma.billingDocument.findUniqueOrThrow({ where: { id: rfv.id } })).status
    ).toBe("ISSUED");
    expect(
      await prisma.billingDocumentCancellation.count({ where: { documentId: rfv.id } })
    ).toBe(0);
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("REFUNDED");

    // A purchase refunded at Razorpay first: the voucher is paper only and may be cancelled as before.
    const q = await paidWithVoucher("rfvcancelpaper");
    await prisma.paidPreview.update({
      where: { id: q.preview.id },
      data: { status: "REFUNDED", refundedAt: new Date() },
    });
    const paper = await voucher(q.rv.id);
    await expect(
      cancelBillingDocument(paper.id, "Issued by mistake", ADMIN)
    ).resolves.toMatchObject({ status: "CANCELLED" });
  });
});

describe("sub-admins and the new bills", () => {
  /** The handler with a pretend request, answering what it sent or the error it passed on. */
  async function download(orderId: string, role: string) {
    const sent: { status?: number; body?: Buffer } = {};
    return new Promise<{ sent: typeof sent; error?: unknown }>((resolve) => {
      const res = {
        setHeader: () => res,
        status: (code: number) => {
          sent.status = code;
          return res;
        },
        send: (body: Buffer) => {
          sent.body = body;
          resolve({ sent });
          return res;
        },
      };
      (
        getBillOfSupplyHandler as unknown as (
          req: unknown,
          res: unknown,
          next: (err?: unknown) => void
        ) => void
      )({ params: { orderId }, user: { role } }, res, (error) =>
        resolve({ sent, error })
      );
    });
  }

  it("get 403 for a bill in the new numbering, and the Master admin still gets the file", async () => {
    await flag(true);
    const { order } = await directOrder("subnew");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    await settled(bos!.id);

    const sub = await download(order.id, "SUB_ADMIN");
    expect(sub.error).toBeInstanceOf(ForbiddenError);
    expect(sub.sent.body).toBeUndefined();

    const master = await download(order.id, "ADMIN");
    expect(master.error).toBeUndefined();
    expect(master.sent.status).toBe(200);
    expect(master.sent.body?.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("see an old style bill as before", async () => {
    await flag(false);
    const { order } = await directOrder("subold");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    expect(await bosOf(order.id)).toHaveLength(0);
    const sub = await download(order.id, "SUB_ADMIN");
    expect(sub.error).toBeUndefined();
    expect(sub.sent.status).toBe(200);
    await flag(true);
  });

  it("get no bill, file name or Credit Note flag in the order detail; the Master admin keeps them", async () => {
    await flag(true);
    const { order } = await directOrder("subdetail");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    await settled(bos!.id);

    const master = await getAdminOrderDetail(order.id);
    expect(master.bill).toMatchObject({
      billNumber: bos!.serial,
      fileName: bos!.pdfFilename,
      creditNoteDue: false,
    });
    const sub = await getAdminOrderDetail(order.id, true);
    expect(sub.bill).toBeNull();
    expect(JSON.stringify(sub)).not.toContain(bos!.serial);
    expect(JSON.stringify(sub)).not.toContain("creditNoteDue");
  });
});

describe("the sweep and the downloads work from the documents themselves", () => {
  beforeAll(() => flag(true));

  it("finishes a document that was left undrawn even when the switch is off", async () => {
    const { order } = await directOrder("settleoff");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    await settled(bos!.id);
    // As if the draw and the mail were lost.
    await prisma.billingDocument.update({
      where: { id: bos!.id },
      data: { pdfKey: null, pdfSha256: null, emailedAt: null },
    });
    store.files.clear();
    store.mails.length = 0;

    await flag(false);
    try {
      await sweepPaidPreviews(new Date(Date.now() + 3 * 60_000), ours);
    } finally {
      await flag(true);
    }
    const done = await prisma.billingDocument.findUniqueOrThrow({
      where: { id: bos!.id },
    });
    expect(done.pdfSha256).not.toBeNull();
    expect(done.emailedAt).not.toBeNull();
    expect(sentFiles()).toContain(done.pdfFilename);
  });

  it("mails a document that was stored but never mailed on the next normal sweep, with no far-future clock", async () => {
    const { order } = await directOrder("storedunmailed");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    await settled(bos!.id);
    // As if the mail step was skipped or its claim was lost after the file was stored.
    await prisma.billingDocument.update({
      where: { id: bos!.id },
      data: { emailedAt: null },
    });
    store.mails.length = 0;

    await settleBillingDocuments(new Date(), [bos!.id]);

    const done = await prisma.billingDocument.findUniqueOrThrow({
      where: { id: bos!.id },
    });
    expect(done.emailedAt).not.toBeNull();
    expect(sentFiles()).toContain(done.pdfFilename);
  });

  it("answers a download of a document being drawn from its frozen content, not from the live order", async () => {
    const { order } = await directOrder("claimed");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    await settled(bos!.id);
    await prisma.billingDocument.update({
      where: { id: bos!.id },
      data: {
        pdfKey: `${bos!.pdfKey}#claimed:${Date.now()}`,
        pdfSha256: null,
      },
    });
    // The live order changes after the bill was issued: the bill must not.
    await prisma.order.update({
      where: { id: order.id },
      data: { shippingName: `${MARK} Someone Else`, shippingCity: "Pune" },
    });

    const file = await loadStoredBillOfSupply(order.id);
    expect(file?.source).toBe("rendered");
    expect(file?.fileName).toBe(bos!.pdfFilename);
    expect(Buffer.from(file!.bytes).subarray(0, 5).toString()).toBe("%PDF-");
    if (hasPdftotext) {
      const text = textOf(Buffer.from(file!.bytes));
      expect(text).toContain("Asha");
      expect(text).not.toContain("Someone Else");
      expect(text).not.toContain("Pune");
    }
    // The Master's own download of the document by id does the same.
    const row = await getAdminBillingDocument(bos!.id);
    expect(row.pdfSha256).toBeNull();
  });

  it("gives back a claim that is old counted from the claim, and leaves a live one on an old document", async () => {
    const { order } = await directOrder("stale");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    await settled(bos!.id);
    const later = new Date(Date.now() + 20 * 60_000);
    const plain = bos!.pdfKey!.split("#")[0]!;

    // Claimed two minutes before the sweep: a live draw (the document itself is far older than 15 minutes).
    await prisma.billingDocument.update({
      where: { id: bos!.id },
      data: {
        pdfKey: `${plain}#claimed:${later.getTime() - 2 * 60_000}`,
        pdfSha256: null,
      },
    });
    await settleBillingDocuments(later, [bos!.id]);
    expect(
      (await prisma.billingDocument.findUniqueOrThrow({ where: { id: bos!.id } }))
        .pdfKey
    ).toContain("#claimed:");

    // Claimed sixteen minutes before: lost, so it is given back and the same sweep draws the file.
    await prisma.billingDocument.update({
      where: { id: bos!.id },
      data: {
        pdfKey: `${plain}#claimed:${later.getTime() - 16 * 60_000}`,
        pdfSha256: null,
      },
    });
    await settleBillingDocuments(later, [bos!.id]);
    const done = await prisma.billingDocument.findUniqueOrThrow({
      where: { id: bos!.id },
    });
    expect(done.pdfKey).toBe(plain);
    expect(done.pdfSha256).not.toBeNull();
  });

  it("does not try a document with no email address again every tick", async () => {
    const { order } = await directOrder("norecipient", {
      notificationEmail: null,
    });
    await prisma.orderSession.updateMany({
      where: { id: order.orderSessionId },
      data: { notificationEmail: null },
    });
    const said = vi.spyOn(logger, "warn");
    try {
      await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
      const [bos] = await bosOf(order.id);
      const skipped = () =>
        said.mock.calls.filter(
          ([data]) =>
            (data as { event?: string; documentId?: string }).event ===
              "billing_email_skipped_no_recipient" &&
            (data as { documentId?: string }).documentId === bos!.id
        ).length;
      // The file is stored and the "no address" decision is made: said once, and the claim of the send stays.
      await vi.waitFor(
        async () => {
          const doc = await prisma.billingDocument.findUniqueOrThrow({
            where: { id: bos!.id },
          });
          expect(doc.pdfSha256).not.toBeNull();
          expect(skipped()).toBe(1);
        },
        { timeout: 15_000, interval: 200 }
      );
      const claimed = (
        await prisma.billingDocument.findUniqueOrThrow({ where: { id: bos!.id } })
      ).emailedAt;
      expect(claimed).not.toBeNull();

      // Two more sweeps: nothing is tried again, nothing is said again, nothing is sent, the claim is untouched.
      await settleBillingDocuments(new Date(), [bos!.id]);
      await settleBillingDocuments(new Date(Date.now() + 60_000), [bos!.id]);
      expect(skipped()).toBe(1);
      expect(sentFiles()).not.toContain(bos!.pdfFilename);
      expect(
        (await prisma.billingDocument.findUniqueOrThrow({ where: { id: bos!.id } }))
          .emailedAt
      ).toEqual(claimed);
      expect(await emailDocument(bos!.id)).toBe(false);
    } finally {
      said.mockRestore();
    }
  });
});

describe("a returned credit", () => {
  it("ends at the end of the India day with the new billing on, and after exact days with it off", async () => {
    const make = async (label: string) => {
      const p = await pending(label);
      await capture(p, label);
      const order = await newOrder(p.session.id, label, {
        amount: 1000,
        listAmount: 1200,
        discountAmount: 0,
        previewAdvance: 49,
        previewDiscount: 151,
        paidPreviewId: p.preview.id,
      });
      // The order holds the credit, as a paid order does.
      await prisma.paidPreview.update({
        where: { id: p.preview.id },
        data: {
          status: "APPLIED",
          heldOrderId: order.id,
          heldAt: new Date(),
          expiresAt: new Date("2023-03-31T18:29:59.999Z"),
        },
      });
      return { p, order };
    };

    await flag(true);
    const on = await make("retcreditOn");
    const t0 = Date.now();
    await prisma.$transaction((tx) => returnUsedCreditInTx(tx, on.order.id));
    const t1 = Date.now();
    const onRow = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: on.p.preview.id },
    });
    expect(onRow.status).toBe("PAID");
    const days = 30 * 86_400_000;
    const candidates = [t0, t1].map((t) => endOfIstDay(new Date(t + days)).getTime());
    expect(candidates).toContain(onRow.expiresAt!.getTime());
    expect(onRow.expiresAt!.getTime() % 1000).toBe(999);

    await flag(false);
    const off = await make("retcreditOff");
    const o0 = Date.now();
    await prisma.$transaction((tx) => returnUsedCreditInTx(tx, off.order.id));
    const o1 = Date.now();
    const offRow = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: off.p.preview.id },
    });
    expect(offRow.expiresAt!.getTime()).toBeGreaterThanOrEqual(o0 + days);
    expect(offRow.expiresAt!.getTime()).toBeLessThanOrEqual(o1 + days);
    await flag(true);
  });
});

describe("Razorpay's fee", () => {
  beforeAll(() => flag(true));

  it("is saved on the document after the capture, split from its GST", async () => {
    store.fee = { fee: 2360, tax: 360 };
    const { order } = await directOrder("feebook");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    await vi.waitFor(
      async () => {
        const doc = await prisma.billingDocument.findUniqueOrThrow({
          where: { id: bos!.id },
        });
        expect(doc.razorpayFee?.toString()).toBe("20");
        expect(doc.razorpayFeeGst?.toString()).toBe("3.6");
      },
      { timeout: 15_000, interval: 200 }
    );
  });

  it("of nothing on a captured payment is saved as 0.00 and not asked for again", async () => {
    // Razorpay's own time of the payment: two hours ago, so a fee of nothing is believed.
    store.fee = { fee: 0, tax: 0, created_at: Math.floor(Date.now() / 1000) - 2 * 3600 };
    const { order } = await directOrder("feezero");
    await pay(order.id, new Date("2023-03-15T11:00:00+05:30"));
    const [bos] = await bosOf(order.id);
    await vi.waitFor(
      async () => {
        const doc = await prisma.billingDocument.findUniqueOrThrow({
          where: { id: bos!.id },
        });
        expect(doc.razorpayFee?.toString()).toBe("0");
        expect(doc.razorpayFeeGst?.toString()).toBe("0");
      },
      { timeout: 15_000, interval: 200 }
    );
    // Saved, so it is no longer a candidate of the backfill.
    expect(await recordRazorpayFee(bos!.id)).toBe(false);
  });

  it("of nothing on a payment that is only minutes old is left empty, and saved once it is older", async () => {
    store.fee = { fee: 0, tax: 0, created_at: Math.floor(Date.now() / 1000) - 5 * 60 };
    const p = await pending("feeyoung");
    await capture(p, "feeyoung");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await settled(rv.id);
    expect(await recordRazorpayFee(rv.id)).toBe(false);
    expect(
      (await prisma.billingDocument.findUniqueOrThrow({ where: { id: rv.id } }))
        .razorpayFee
    ).toBeNull();
    store.fee = { fee: 0, tax: 0, created_at: Math.floor(Date.now() / 1000) - 2 * 3600 };
    expect(await recordRazorpayFee(rv.id)).toBe(true);
    expect(
      (await prisma.billingDocument.findUniqueOrThrow({ where: { id: rv.id } }))
        .razorpayFee?.toString()
    ).toBe("0");
  });

  it("is left empty when Razorpay has none yet, and filled in by the sweep later", async () => {
    store.fee = null;
    const p = await pending("feervd");
    await capture(p, "feervd");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await settled(rv.id);
    expect(
      (await prisma.billingDocument.findUniqueOrThrow({ where: { id: rv.id } }))
        .razorpayFee
    ).toBeNull();

    store.fee = { fee: 118, tax: 18 };
    // The later try (the sweep's backfill does this for every document of the last 30 days; here for this one only,
    // because the test database is shared and the stub must not write a fee on anyone else's document).
    expect(await recordRazorpayFee(rv.id)).toBe(true);
    const after = await prisma.billingDocument.findUniqueOrThrow({
      where: { id: rv.id },
    });
    expect(after.razorpayFee?.toString()).toBe("1");
    expect(after.razorpayFeeGst?.toString()).toBe("0.18");
    // Written once: a second answer does not change it.
    store.fee = { fee: 999, tax: 99 };
    expect(await recordRazorpayFee(rv.id)).toBe(false);
    expect(
      (await prisma.billingDocument.findUniqueOrThrow({ where: { id: rv.id } }))
        .razorpayFee?.toString()
    ).toBe("1");
  });
});

describe("the admin settings", () => {
  it("say the tax fields are fixed by the billing only while the switch is on", async () => {
    await flag(true);
    expect((await getAdminPaidPreviewSettings()).taxFixedByBilling).toBe(true);
    await flag(false);
    expect((await getAdminPaidPreviewSettings()).taxFixedByBilling).toBe(false);
    await flag(true);
  });
});

describe("the old paid preview tax screens include the new Tax Invoices", () => {
  beforeAll(() => flag(true));

  it("shows the invoice in the tax report and in the money tiles", async () => {
    const before = await getPaidPreviewMoney(null);
    const p = await pending("financeinv", {
      placeOfSupplyState: "Uttar Pradesh",
      placeOfSupplyStateCode: "09",
    });
    await capture(p, "financeinv");
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    const inv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "INV", paidPreviewId: p.preview.id },
    });

    const csv = await exportPreviewTaxReportCsv("2023-03-31", "2023-03-31");
    expect(csv).toContain(
      `${inv.serial},Tax invoice,2023-03-31,Uttar Pradesh,,41.53,3.74,3.74,0.00,-0.01,49.00`
    );
    // The row adds up: taxable value, the three taxes and the round off give the total, read from the row itself.
    const cells = csv
      .split("\n")
      .find((line) => line.startsWith(inv.serial))!
      .split(",");
    const [taxable, cgst, sgst, igst, roundOff, total] = cells.slice(5, 11).map(Number);
    expect(taxable! + cgst! + sgst! + igst! + roundOff!).toBeCloseTo(total!, 2);

    const after = await getPaidPreviewMoney(null);
    const diff = (a: { toString(): string }, b: { toString(): string }) =>
      (Number(a.toString()) - Number(b.toString())).toFixed(2);
    expect(
      diff(after.lifetime.taxable.taxableValue, before.lifetime.taxable.taxableValue)
    ).toBe("41.53");
    expect(diff(after.lifetime.taxable.gst, before.lifetime.taxable.gst)).toBe(
      "7.48"
    );
  });
});

describe("the old paid preview screens and a Refund Voucher", () => {
  beforeAll(() => flag(true));

  const diff = (a: { toString(): string }, b: { toString(): string }) =>
    (Number(a.toString()) - Number(b.toString())).toFixed(2);

  it("count a fee given back by a Refund Voucher as refunded, never as a kept, taxable fee or a refund still pending", async () => {
    const before = await getPaidPreviewMoney(null);
    const p = await pending("financerfv");
    await capture(p, "financerfv");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await issueRefundVoucher({
      originalId: rv.id,
      reason: "Refunded by hand",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    const after = await getPaidPreviewMoney(null);
    expect(after.lifetime.taxable.count - before.lifetime.taxable.count).toBe(0);
    expect(after.lifetime.held.count - before.lifetime.held.count).toBe(0);
    expect(
      after.lifetime.refundPending.count - before.lifetime.refundPending.count
    ).toBe(0);
    expect(after.lifetime.refunded.count - before.lifetime.refunded.count).toBe(1);
    expect(diff(after.lifetime.refunded.amount, before.lifetime.refunded.amount)).toBe(
      "49.00"
    );

    // The record list of the revenue screen has it as a refunded fee, with the note of the voucher.
    const records = await listPaidPreviewRecords(
      "preview-refunds",
      "all",
      undefined,
      "refunded",
      { page: 1, pageSize: 100 }
    );
    const row = records.rows.find((r) => r.previewId === p.preview.id);
    expect(row).toMatchObject({ bucket: "refunded", amount: "49.00" });
    expect(row?.refund?.status).toBe("PROCESSED");
  });

  it("do the same for a purchase that lapsed after its Refund Voucher (one an earlier version left PAID)", async () => {
    const p = await pending("financelegacy");
    await capture(p, "financelegacy");
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    await issueRefundVoucher({
      originalId: rv.id,
      reason: "Refunded by hand",
      adminUserId: ADMIN,
      issuedAt: REFUND_AT,
    });
    await prisma.paidPreviewRefund.deleteMany({
      where: { paidPreviewId: p.preview.id },
    });
    await prisma.paidPreview.update({
      where: { id: p.preview.id },
      data: { status: "PAID", refundedAt: null },
    });
    await withMadePage(p.session.id, p.preview.id);
    const before = await getPaidPreviewMoney(null);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("LAPSED");
    const after = await getPaidPreviewMoney(null);
    // It left "held" and went to "refund pending", and is not in "taxable".
    expect(after.lifetime.taxable.count - before.lifetime.taxable.count).toBe(0);
    expect(after.lifetime.held.count - before.lifetime.held.count).toBe(-1);
    expect(
      after.lifetime.refundPending.count - before.lifetime.refundPending.count
    ).toBe(1);

    // The record list of the revenue screen puts it in the same bucket.
    const records = await listPaidPreviewRecords(
      "preview-refunds",
      "all",
      { from: "2099-01-01", to: "2099-01-03" },
      "refundPending",
      { page: 1, pageSize: 100 }
    );
    expect(records.rows.map((r) => r.previewId)).toContain(p.preview.id);
    const taxable = await listPaidPreviewRecords(
      "preview-revenue",
      "all",
      { from: "2099-01-01", to: "2099-01-03" },
      "taxable",
      { page: 1, pageSize: 100 }
    );
    expect(taxable.rows.map((r) => r.previewId)).not.toContain(p.preview.id);
  });
});

describe("the revenue records of a lapsed fee in the new numbering", () => {
  beforeAll(() => flag(true));

  it("show the Tax Invoice's own number, taxable value and GST", async () => {
    const p = await pending("recordsinv", {
      placeOfSupplyState: "Uttar Pradesh",
      placeOfSupplyStateCode: "09",
    });
    await capture(p, "recordsinv");
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    const inv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "INV", paidPreviewId: p.preview.id },
    });

    const records = await listPaidPreviewRecords(
      "preview-revenue",
      "all",
      { from: "2099-01-01", to: "2099-01-03" },
      "taxable",
      { page: 1, pageSize: 100 }
    );
    const row = records.rows.find((r) => r.previewId === p.preview.id);
    expect(row).toMatchObject({
      bucket: "taxable",
      invoiceNumber: inv.serial,
      taxableValue: "41.53",
      gst: "7.48",
    });
    // The tile of the same bucket agrees with the list.
    const tile = records.totals.find((t) => t.key === "taxable");
    expect(tile!.count).toBeGreaterThanOrEqual(1);
  });
});

describe("a retry of a payment already recorded", () => {
  beforeAll(() => flag(true));

  it("after the offer ended and across 1 April changes nothing: no cancel, no new number, no new date", async () => {
    // The offer runs to 31 March 2023; the book is paid at 23:50 India time that day with the credit.
    const p = await pending("retry");
    await capture(p, "retry");
    const order = await newOrder(p.session.id, "retry", {
      amount: 1000,
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: p.preview.id,
    });
    const paidAt = new Date("2023-03-31T23:50:00+05:30");
    const full = await pay(order.id, paidAt);
    const [bos] = await bosOf(order.id);
    expect(bos!.financialYear).toBe(2022);
    expect(bos!.issueDateIst.toISOString().slice(0, 10)).toBe("2023-03-31");
    const seq = await counterOf("BOS", 2022);

    // The retry runs long after (now is past the offer and past 1 April), without the payment time, as the
    // retry, recovery and confirmation paths call it for an order that is already PAID.
    await applyCapturedPayment(
      full,
      full.razorpayOrderId!,
      `pay_${MARK}${RUN}${order.id.slice(0, 8)}a`,
      null
    );

    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe("PAID");
    expect(row.billNumber).toBe(bos!.serial);
    expect(
      (await prisma.paidPreview.findUniqueOrThrow({ where: { id: p.preview.id } }))
        .status
    ).toBe("APPLIED");
    expect(await bosOf(order.id)).toHaveLength(1);
    expect(await counterOf("BOS", 2022)).toBe(seq);
    expect(await counterOf("BOS", 2023)).toBe(0);
  });
});

describe("the financial year changes at the India midnight of 31 March", () => {
  beforeAll(() => flag(true));

  it("an invoice dated 31 March swept after 1 April takes the old year's serial", async () => {
    const p = await pending("fyinv");
    await capture(p, "fyinv");
    await withMadePage(p.session.id, p.preview.id);
    await sweepPaidPreviews(SWEEP_AFTER_YEAR_END, ours);
    const inv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "INV", paidPreviewId: p.preview.id },
    });
    expect(inv.financialYear).toBe(2022);
    expect(inv.serial).toMatch(/^INV-22-23-\d{5}$/);
    expect(inv.issueDateIst.toISOString().slice(0, 10)).toBe("2023-03-31");
    expect(await counterOf("INV", 2023)).toBe(0);
  });

  it("a receipt voucher at 23:59 India time on 31 March is in the old year", async () => {
    const p = await pending("fyrv");
    await capture(p, "fyrv", new Date("2023-03-31T23:59:00+05:30"));
    const rv = await prisma.billingDocument.findFirstOrThrow({
      where: { docType: "RV", paidPreviewId: p.preview.id },
    });
    expect(rv.financialYear).toBe(2022);
    expect(rv.serial).toMatch(/^RV-22-23-\d{5}$/);
    expect(rv.issueDateIst.toISOString().slice(0, 10)).toBe("2023-03-31");
  });

  it("a book paid through the capture path at 00:15 on 1 April starts the new year at 00001", async () => {
    const lastYear = await directOrder("fybos1");
    await pay(lastYear.order.id, new Date("2023-03-31T23:50:00+05:30"));
    const [before] = await bosOf(lastYear.order.id);
    expect(before!.financialYear).toBe(2022);
    expect(before!.serial).toMatch(/^BOS-22-23-\d{5}$/);

    const newYear = await directOrder("fybos2");
    await pay(newYear.order.id, new Date("2023-04-01T00:15:00+05:30"));
    const [first] = await bosOf(newYear.order.id);
    expect(first!.financialYear).toBe(2023);
    expect(first!.serial).toBe("BOS-23-24-00001");
    expect(first!.issueDateIst.toISOString().slice(0, 10)).toBe("2023-04-01");

    const next = await directOrder("fybos3");
    await pay(next.order.id, new Date("2023-04-01T09:00:00+05:30"));
    const [second] = await bosOf(next.order.id);
    expect(second!.serial).toBe("BOS-23-24-00002");
  });
});

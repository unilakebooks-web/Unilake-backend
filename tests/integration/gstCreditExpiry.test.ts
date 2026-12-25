// The paid preview credit ends at its valid till time (the end of the India day). With the new billing on a book
// paid after it gets no credit and no discount is offered past it; with the switch off nothing changed. They run
// against the Neon TEST branch only: the setup import below refuses any other database. Stored files and emails are
// replaced by in-memory stand-ins; no Razorpay call is made.
//
// Every row is made in financial year 2099, so no number of a real series is used. A billing document can never be
// deleted, so the clean-up switches the guard off for its own statement on this test database only.
import "../setup/env.js";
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
import { findUsableCredit } from "../../src/services/paidPreviewCredit.service.js";
import { GST_BILLING_FLAG_KEY } from "../../src/config/billing.js";
import { deleteTestBillingDocuments } from "../setup/billingCleanup.js";

const MARK = "__vitest_gstcredit__";
const RUN = Math.random().toString(36).slice(2, 8);
const FEE_PAID_AT = new Date("2099-06-15T10:00:00+05:30");
// 30 days later, the whole India day: the last valid moment is 23:59:59.999 India time on 15 July 2099.
const VALID_TILL = new Date("2099-07-15T23:59:59.999+05:30");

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

/** A paid preview, its fee captured with the switch on (so the end is the whole India day), and a book order
 *  priced with its credit: list 1200, offer 200 (49 advance and 151 extra), to pay 1000. */
async function creditedOrder(label: string) {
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
  await flag(true);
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
  const order = await prisma.order.create({
    data: {
      orderSessionId: session.id,
      amount: 1000,
      currency: "INR",
      countryCode: "IN",
      coverType: "HARDCOVER",
      listAmount: 1200,
      discountAmount: 0,
      previewAdvance: 49,
      previewDiscount: 151,
      paidPreviewId: preview.id,
      notificationEmail: session.notificationEmail,
      shippingName: `${MARK} Asha`,
      shippingLine1: "12 Park Road",
      shippingCity: "Bengaluru",
      shippingState: "Karnataka",
      shippingZip: "560001",
      shippingCountry: "IN",
      shippingPhone: "9876543210",
      razorpayOrderId: `order_${MARK}${RUN}book${id}`,
    },
  });
  // The order holds the credit, as the checkout that priced it does.
  await prisma.paidPreview.update({
    where: { id: preview.id },
    data: { heldOrderId: order.id, heldAt: new Date() },
  });
  return { session, preview, order, id };
}

async function pay(orderId: string, paidAt: Date) {
  const full = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { orderSession: true },
  });
  await applyCapturedPayment(
    full,
    full.razorpayOrderId!,
    `pay_${MARK}${RUN}${orderId.slice(0, 8)}`,
    null,
    paidAt
  );
}

const state = async (previewId: string, orderId: string) => ({
  preview: await prisma.paidPreview.findUniqueOrThrow({
    where: { id: previewId },
  }),
  order: await prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
  bos: await prisma.billingDocument.count({
    where: { docType: "BOS", orderId },
  }),
});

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

describe("the end of the offer, with the new billing on", () => {
  it("the fee capture gives the whole India day: the last valid moment is 23:59:59.999", async () => {
    const { preview } = await creditedOrder("end");
    const row = await prisma.paidPreview.findUniqueOrThrow({
      where: { id: preview.id },
    });
    expect(row.expiresAt).toEqual(VALID_TILL);
  });

  it("a book paid in the last second of the offer gets the credit", async () => {
    const { preview, order } = await creditedOrder("last");
    await pay(order.id, new Date("2099-07-15T23:59:59+05:30"));
    const done = await state(preview.id, order.id);
    expect(done.order.status).toBe("PAID");
    expect(done.preview.status).toBe("APPLIED");
    expect(done.bos).toBe(1);
  });

  it("a book paid at India midnight, after the offer ended, gets no credit and no bill: it is cancelled and refunded", async () => {
    const { preview, order } = await creditedOrder("late");
    await pay(order.id, new Date("2099-07-16T00:00:00+05:30"));
    const done = await state(preview.id, order.id);
    expect(done.order.status).toBe("CANCELLED");
    expect(done.order.billNumber).toBeNull();
    expect(done.bos).toBe(0);
    // The credit was not used, so the sweep can still lapse it and invoice the fee: a bill and an invoice never both.
    expect(done.preview.status).toBe("PAID");
    expect(
      await prisma.orderRefund.count({ where: { orderId: order.id } })
    ).toBe(1);
  });

  it("a buyer is shown no discount after the end, even on the order that held the credit", async () => {
    const { session, order, preview } = await creditedOrder("shown");
    const owner = { id: session.id, userId, comicId };
    const inside = new Date("2099-07-15T23:59:58+05:30");
    const after = new Date("2099-07-16T00:00:10+05:30");
    expect((await findUsableCredit(owner, inside, order.id))?.id).toBe(
      preview.id
    );
    // The hold was just made, so the old grace would still have honoured it.
    expect(await findUsableCredit(owner, after, order.id)).toBeNull();
    expect(await findUsableCredit(owner, after)).toBeNull();
  });
});

describe("the end of the offer, with the new billing off", () => {
  /** The order's credit window opened before the end, so the old grace still honours a payment a moment after it. */
  async function paidAfterTheEnd(label: string, withoutVoucher: boolean) {
    const { session, preview, order } = await creditedOrder(label);
    if (withoutVoucher) {
      // As a purchase paid before the new documents started: it has no voucher.
      await prisma.paidPreview.update({
        where: { id: preview.id },
        data: { receiptDocumentId: null },
      });
    }
    await flag(false);
    try {
      const owner = { id: session.id, userId, comicId };
      await prisma.paidPreview.update({
        where: { id: preview.id },
        data: { heldAt: new Date("2099-07-15T23:59:00+05:30") },
      });
      expect(
        (
          await findUsableCredit(
            owner,
            new Date("2099-07-16T00:00:10+05:30"),
            order.id
          )
        )?.id
      ).toBe(preview.id);
      await pay(order.id, new Date("2099-07-16T00:00:10+05:30"));
    } finally {
      await flag(true);
    }
    return state(preview.id, order.id);
  }

  it("nothing changed for a purchase with no voucher: a book paid after the end still gets the credit and the old bill number", async () => {
    const done = await paidAfterTheEnd("off", true);
    expect(done.order.status).toBe("PAID");
    expect(done.preview.status).toBe("APPLIED");
    expect(done.order.billNumber).toMatch(/^BOS-\d{2}-\d{5}$/);
    expect(done.bos).toBe(0);
  });

  it("a purchase that has a voucher keeps the new bill when the switch is turned off after the fee was paid", async () => {
    const done = await paidAfterTheEnd("offvoucher", false);
    expect(done.order.status).toBe("PAID");
    expect(done.preview.status).toBe("APPLIED");
    expect(done.bos).toBe(1);
    expect(done.order.billNumber).toMatch(/^BOS-\d{2}-\d{2}-\d{5}$/);
  });
});

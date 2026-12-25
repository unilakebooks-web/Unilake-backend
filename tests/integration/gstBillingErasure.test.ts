// A person's data erasure keeps the billing documents: the rows stay as issued, the stored file stays, and
// erasure only ever deletes a book's own folder. They run against the Neon TEST branch only: the setup import
// below refuses any other database. The storage of billing files and the mail are in-memory stand-ins; the
// storage reads and deletes of the erasure itself go to the local test storage, on a folder made for this test.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  deletedPrefixes: [] as string[],
  deletedKeys: [] as string[],
}));

vi.mock("../../src/lib/r2.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/lib/r2.js")>();
  return {
    ...real,
    uploadFile: async (_bucket: string, key: string, body: Buffer) => {
      store.files.set(key, Buffer.from(body));
    },
    downloadFileToBuffer: async (_bucket: string, key: string) => {
      const file = store.files.get(key);
      if (!file) throw new Error("no such file");
      return file;
    },
    deletePrefix: async (bucket: "public" | "private", prefix: string) => {
      store.deletedPrefixes.push(prefix);
      return real.deletePrefix(bucket, prefix);
    },
    deleteKeyChecked: async (bucket: "public" | "private", key: string) => {
      store.deletedKeys.push(key);
      return (
        real as unknown as {
          deleteKeyChecked: (b: string, k: string) => Promise<unknown>;
        }
      ).deleteKeyChecked(bucket, key);
    },
  };
});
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
  sendEmail: async () => ({ messageId: "test" }),
}));
vi.mock("../../src/services/session.service.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/services/session.service.js")
  >()),
  enqueuePaidGenerationJobs: async () => 0,
  maybeMarkPaidReady: async () => "pending",
}));

import { prisma } from "../../src/lib/prisma.js";
import { applyCapturedPayment } from "../../src/services/webhook.service.js";
import { runErasure } from "../../src/services/dataErasure.service.js";
import { settleBillingDocuments } from "../../src/services/billing/billingDocument.service.js";
import { GST_BILLING_FLAG_KEY } from "../../src/config/billing.js";
import { deleteTestBillingDocuments } from "../setup/billingCleanup.js";

const MARK = "__vitest_gsterase__";
const RUN = Math.random().toString(36).slice(2, 8);
const PAID_AT = new Date("2099-06-20T11:30:00+05:30");

let userId = "";
let comicId = "";
let flagBefore: string | null = null;

async function cleanUp() {
  const bySession = {
    orderSession: { comic: { title: { startsWith: MARK } } },
  };
  const orders = await prisma.order.findMany({
    where: bySession,
    select: { id: true },
  });
  const orderIds = orders.map((o) => o.id);
  await deleteTestBillingDocuments({ orderId: { in: orderIds } });
  await prisma.webhookEvent.deleteMany({
    where: { orderId: { in: orderIds } },
  });
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.orderSession.deleteMany({
    where: { comic: { title: { startsWith: MARK } } },
  });
  await prisma.comic.deleteMany({ where: { title: { startsWith: MARK } } });
  const users = await prisma.user.findMany({
    where: {
      OR: [{ id: { startsWith: MARK } }, { name: { startsWith: MARK } }],
    },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  await prisma.dataRequest.deleteMany({ where: { userId: { in: ids } } });
  await prisma.emailOptOut.deleteMany({
    where: { email: { in: ids.map((id) => `deleted-${id}@erased.invalid`) } },
  });
  await prisma.emailOptOut.deleteMany({
    where: { email: { startsWith: "deleted-" + MARK } },
  });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(async () => {
  await cleanUp();
  flagBefore =
    (
      await prisma.systemConfig.findUnique({
        where: { key: GST_BILLING_FLAG_KEY },
      })
    )?.value ?? null;
  await prisma.systemConfig.upsert({
    where: { key: GST_BILLING_FLAG_KEY },
    create: { key: GST_BILLING_FLAG_KEY, value: "on" },
    update: { value: "on" },
  });
  userId = `${MARK}${RUN}`;
  await prisma.user.create({
    data: {
      id: userId,
      name: `${MARK} user`,
      email: `${MARK}${RUN}@example.test`,
    },
  });
  comicId = (
    await prisma.comic.create({
      data: {
        title: `${MARK} Little Book of Profession`,
        pageCount: 1,
        freePreviewPages: 0,
      },
    })
  ).id;
});

afterAll(async () => {
  await cleanUp();
  if (flagBefore === null) {
    await prisma.systemConfig.deleteMany({
      where: { key: GST_BILLING_FLAG_KEY },
    });
  } else {
    await prisma.systemConfig.update({
      where: { key: GST_BILLING_FLAG_KEY },
      data: { value: flagBefore },
    });
  }
  await prisma.$disconnect();
});

describe("data erasure and the billing documents", () => {
  it("erases the person from the order but leaves the Bill of Supply row and its stored file as issued", async () => {
    const email = `${MARK}${RUN}@example.test`;
    const session = await prisma.orderSession.create({
      data: {
        comicId,
        userId,
        status: "AWAITING_PAYMENT",
        coverType: "HARDCOVER",
        rawPhotoUrls: [],
        expiresAt: new Date("2100-01-01T00:00:00Z"),
        childName: `${MARK}Kiansh`,
        notificationEmail: email,
        shippingName: `${MARK} Asha`,
        shippingLine1: "12 Park Road",
        shippingCity: "Bengaluru",
        shippingState: "Karnataka",
        shippingZip: "560001",
        shippingCountry: "IN",
        shippingPhone: "9876543210",
      },
    });
    const order = await prisma.order.create({
      data: {
        orderSessionId: session.id,
        amount: 1100,
        currency: "INR",
        countryCode: "IN",
        coverType: "HARDCOVER",
        listAmount: 1200,
        discountAmount: 100,
        notificationEmail: email,
        shippingName: `${MARK} Asha`,
        shippingLine1: "12 Park Road",
        shippingCity: "Bengaluru",
        shippingState: "Karnataka",
        shippingZip: "560001",
        shippingCountry: "IN",
        shippingPhone: "9876543210",
        razorpayOrderId: `order_${MARK}${RUN}`,
      },
    });
    const full = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { orderSession: true },
    });
    await applyCapturedPayment(
      full,
      full.razorpayOrderId!,
      `pay_${MARK}${RUN}`,
      null,
      PAID_AT
    );
    const [doc] = await prisma.billingDocument.findMany({
      where: { orderId: order.id },
    });
    expect(doc!.docType).toBe("BOS");
    await vi.waitFor(
      async () => {
        const row = await prisma.billingDocument.findUniqueOrThrow({
          where: { id: doc!.id },
        });
        expect(row.pdfSha256).not.toBeNull();
      },
      { timeout: 20_000, interval: 200 }
    );
    // Delivered: the address is no longer needed, so the erasure may run.
    await prisma.order.update({
      where: { id: order.id },
      data: { status: "DELIVERED", deliveredAt: new Date() },
    });
    const before = await prisma.billingDocument.findUniqueOrThrow({
      where: { id: doc!.id },
    });
    const fileBefore = store.files.get(before.pdfKey!)!;
    expect(fileBefore).toBeDefined();

    const request = await prisma.dataRequest.create({
      data: {
        userId,
        emailAtRequest: email,
        emailConfirmed: true,
        type: "ERASE",
        status: "SCHEDULED",
        dueAt: new Date(Date.now() + 86_400_000),
        runAfter: new Date(Date.now() - 1000),
      },
    });
    const outcome = await runErasure(request.id, {
      now: () => new Date(),
      rzp: {
        fetchPayments: async () => ({ items: [], count: 0 }),
        fetchOrder: async () => ({}),
      },
    });
    expect(outcome.status).toBe("DONE");

    // The person is gone from the order and the account...
    const orderAfter = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(orderAfter.shippingName).toBeNull();
    expect(orderAfter.shippingPhone).toBeNull();
    expect(orderAfter.notificationEmail).toBeNull();
    // ...the bill number stays with the order, as it did before...
    expect(orderAfter.billNumber).toBe(before.serial);

    // ...and the billing document is exactly as it was issued, its file untouched.
    const after = await prisma.billingDocument.findUniqueOrThrow({
      where: { id: doc!.id },
    });
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(after.customerName).toBe(`${MARK} Asha`);
    expect(store.files.get(after.pdfKey!)).toBe(fileBefore);

    // Erasure deleted this book's folder and never a billing path.
    expect(store.deletedPrefixes.length).toBeGreaterThan(0);
    for (const prefix of store.deletedPrefixes) {
      expect(prefix).toBe(`sessions/${session.id}/`);
    }
    for (const key of store.deletedKeys) {
      expect(key.startsWith("billing/")).toBe(false);
    }

    // The sweep that finishes documents does not delete or redraw it either.
    await settleBillingDocuments(new Date(), [doc!.id]);
    expect(
      (
        await prisma.billingDocument.findUniqueOrThrow({
          where: { id: doc!.id },
        })
      ).pdfSha256
    ).toBe(before.pdfSha256);
  });
});

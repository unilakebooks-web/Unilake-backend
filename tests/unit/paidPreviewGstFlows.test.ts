// The paid preview with the new GST billing on and off: the state asked at checkout, the days copied onto the
// purchase, the whole-day "valid till", and the Receipt Voucher made when (and only when) the fee is recorded.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const db = vi.hoisted(() => ({
  paidPreviewSetting: { findUnique: vi.fn(), upsert: vi.fn() },
  paidPreview: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
  },
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  siteSetting: { findUnique: vi.fn() },
  pageVersion: { findMany: vi.fn() },
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  flag: vi.fn(),
  issueReceipt: vi.fn(),
  finish: vi.fn(),
  createOrder: vi.fn(),
  extra: vi.fn(),
  credit: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock("../../src/utils/sharedThrottle.js", () => ({
  claimShared: async () => null,
  countShared: async () => null,
  isHeldShared: async () => null,
  holdShared: () => {},
  releaseShared: () => {},
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { razorpay: { razorpayKeyId: "key" } },
}));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: { orders: { create: mocks.createOrder } },
  toSmallestUnit: (n: number) => Math.round(n * 100),
}));
vi.mock("../../src/services/session.service.js", () => ({
  assertNotExpired: vi.fn(),
  assertFilesNotDeleted: vi.fn(),
  attachUserToSession: vi.fn(),
  enqueuePaidGenerationJobs: mocks.enqueue,
  EXPIRY_EXEMPT_STATUSES: ["AWAITING_PAYMENT"],
}));
vi.mock("../../src/services/paidPreviewRefund.service.js", () => ({
  refundExtraPreviewPayment: mocks.extra,
  refundPreviewFee: vi.fn(),
}));
vi.mock("../../src/services/paidPreviewCredit.service.js", () => ({
  findMovableCredit: vi.fn(),
  findUsableCredit: mocks.credit,
  notDisputed: {},
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyTeamPreviewPagesFailed: vi.fn(),
  notifyPreviewFeeReceived: vi.fn(async () => ({ sent: true })),
}));
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: mocks.flag,
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  finishBillingDocument: mocks.finish,
  settleBillingDocuments: vi.fn(),
}));
vi.mock("../../src/services/billing/previewDocuments.service.js", () => ({
  issueReceiptVoucherInTx: mocks.issueReceipt,
  issueTaxInvoiceInTx: vi.fn(),
}));

import {
  applyPreviewPayment,
  checkoutPaidPreview,
  getAdminPaidPreviewSettings,
  getPublicPaidPreviewSettings,
  updatePaidPreviewSettings,
} from "../../src/services/paidPreview.service.js";
import { ValidationError } from "../../src/utils/errors.js";

const D = (n: number) => new Prisma.Decimal(n);
const settings = {
  id: "singleton",
  enabled: true,
  fee: D(49),
  softcoverAdjustment: D(49),
  hardcoverAdjustment: D(150),
  previewPercent: 75,
  validDays: 45,
  heading: "h",
  description: "d",
  buttonLabel: "b",
  termsText: "t {days}",
  gstin: "09AYYPG0946P1ZG",
  sacCode: "998439",
  gstRatePercent: D(18),
  updatedAt: new Date(0),
};
const session = {
  id: "s1",
  userId: "u1",
  comicId: "c1",
  isSample: false,
  status: "PREVIEW_READY",
  shippingCountry: null,
  notificationEmail: "a@example.test",
  order: null,
  sessionPages: Array.from({ length: 8 }, (_, i) => ({
    pageId: `p${i + 1}`,
    isPreviewPage: i < 2,
    page: { pageNumber: i + 1 },
  })),
};

function arrangeCheckout() {
  db.paidPreviewSetting.findUnique.mockResolvedValue(settings);
  db.orderSession.findUnique.mockResolvedValue(session);
  db.siteSetting.findUnique.mockResolvedValue({ acceptingOrders: true });
  db.paidPreview.findUnique.mockResolvedValue(null);
  mocks.createOrder.mockResolvedValue({ id: "rzp_new" });
  mocks.credit.mockResolvedValue(null);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.flag.mockResolvedValue(true);
});

describe("the state asked at checkout", () => {
  it.each([undefined, "", "99", "ZZ", "9", "Karnataka"])(
    "is required and checked while the new billing is on (%s)",
    async (stateCode) => {
      arrangeCheckout();
      await expect(checkoutPaidPreview("s1", "u1", stateCode)).rejects.toThrow(
        ValidationError
      );
      // Nothing was asked of Razorpay and nothing saved, and there is no default to Uttar Pradesh.
      expect(mocks.createOrder).not.toHaveBeenCalled();
      expect(db.paidPreview.create).not.toHaveBeenCalled();
    }
  );

  it("saves the place of supply, the days and the tax codes on the purchase", async () => {
    arrangeCheckout();
    await checkoutPaidPreview("s1", "u1", "29");
    expect(db.paidPreview.create.mock.calls[0]![0].data).toMatchObject({
      orderSessionId: "s1",
      fee: D(49),
      validDays: 45,
      placeOfSupplyState: "Karnataka",
      placeOfSupplyStateCode: "29",
      snapSacCode: "998391",
      snapGstRateBps: 1800,
      snapGstin: "09AYYPG0946P1ZG",
    });
  });

  it("accepts Uttar Pradesh as an ordinary choice", async () => {
    arrangeCheckout();
    await checkoutPaidPreview("s1", "u1", "09");
    expect(db.paidPreview.create.mock.calls[0]![0].data).toMatchObject({
      placeOfSupplyState: "Uttar Pradesh",
      placeOfSupplyStateCode: "09",
    });
  });

  it("is not asked, and nothing about it is saved, while the new billing is off", async () => {
    mocks.flag.mockResolvedValue(false);
    arrangeCheckout();
    await checkoutPaidPreview("s1", "u1", "29");
    const data = db.paidPreview.create.mock.calls[0]![0].data;
    expect(data).not.toHaveProperty("placeOfSupplyState");
    expect(data).not.toHaveProperty("placeOfSupplyStateCode");
    expect(data).not.toHaveProperty("snapSacCode");
    expect(data).toMatchObject({ fee: D(49), validDays: 45 });
    await expect(checkoutPaidPreview("s1", "u1")).resolves.toBeDefined();
  });
});

describe("the days of the offer", () => {
  it("are read from the settings for the public offer text", async () => {
    mocks.flag.mockResolvedValue(false);
    db.paidPreviewSetting.findUnique.mockResolvedValue(settings);
    const offer = await getPublicPaidPreviewSettings();
    expect(offer.validDays).toBe(45);
    expect(offer.termsText).toBe("t 45");
  });

  it("start at 30 when there is no settings row", async () => {
    db.paidPreviewSetting.findUnique.mockResolvedValue(null);
    expect((await getPublicPaidPreviewSettings()).validDays).toBe(30);
  });
});

describe("the billing switch shown to the screens", () => {
  it("is in the public offer, so the state picker can be hidden while it is off", async () => {
    db.paidPreviewSetting.findUnique.mockResolvedValue(settings);
    mocks.flag.mockResolvedValue(true);
    expect((await getPublicPaidPreviewSettings()).gstBillingEnabled).toBe(true);
    mocks.flag.mockResolvedValue(false);
    expect((await getPublicPaidPreviewSettings()).gstBillingEnabled).toBe(false);
  });

  it("is in the admin settings, both when they are read and when they are saved", async () => {
    db.paidPreviewSetting.findUnique.mockResolvedValue(settings);
    db.paidPreviewSetting.upsert.mockResolvedValue(settings);
    mocks.flag.mockResolvedValue(true);
    expect((await getAdminPaidPreviewSettings()).gstBillingEnabled).toBe(true);
    expect(
      (await updatePaidPreviewSettings({ validDays: 45 } as never))
        .gstBillingEnabled
    ).toBe(true);
    mocks.flag.mockResolvedValue(false);
    expect((await getAdminPaidPreviewSettings()).gstBillingEnabled).toBe(false);
  });

  it("starts the first save of the settings with the fixed invoice code", async () => {
    mocks.flag.mockResolvedValue(false);
    db.paidPreviewSetting.upsert.mockResolvedValue(settings);
    await updatePaidPreviewSettings({ validDays: 45 } as never);
    expect(db.paidPreviewSetting.upsert.mock.calls[0]![0].create.sacCode).toBe(
      "998391"
    );
  });
});

describe("a captured fee", () => {
  // 25 Dec 2026, 18:00 India time.
  const paidAt = new Date("2026-12-25T12:30:00Z");
  const payment = {
    amount: 4900,
    currency: "INR",
    created_at: Math.floor(paidAt.getTime() / 1000),
  };
  const purchase = (changes: Record<string, unknown> = {}) => ({
    id: "pp1",
    status: "PENDING",
    fee: D(49),
    razorpayOrderId: "rzp_1",
    razorpayPaymentId: null,
    orderSessionId: "s1",
    pageIds: [],
    validDays: null,
    orderSession: {
      id: "s1",
      status: "PREVIEW_READY",
      expiresAt: new Date(Date.now() + 86_400_000),
      filesDeletedAt: null,
      photoDeletedAt: null,
      order: null,
    },
    ...changes,
  });
  function arrange(changes: Record<string, unknown> = {}) {
    db.paidPreview.findUniqueOrThrow.mockResolvedValue(purchase(changes));
    db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
    db.pageVersion.findMany.mockResolvedValue([]);
    db.$transaction.mockImplementation((work) => work(db));
    mocks.issueReceipt.mockResolvedValue({ id: "rv1", created: true });
  }

  it("with the new billing off keeps the exact 30 days and makes no voucher", async () => {
    mocks.flag.mockResolvedValue(false);
    arrange();
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    const data = db.paidPreview.updateMany.mock.calls[0]![0].data;
    expect(data.expiresAt).toEqual(
      new Date(paidAt.getTime() + 30 * 86_400_000)
    );
    expect(mocks.issueReceipt).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it("with it off uses the days saved on the purchase", async () => {
    mocks.flag.mockResolvedValue(false);
    arrange({ validDays: 7 });
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    expect(db.paidPreview.updateMany.mock.calls[0]![0].data.expiresAt).toEqual(
      new Date(paidAt.getTime() + 7 * 86_400_000)
    );
  });

  it("with it on makes the offer last to the end of the India day, 30 days on", async () => {
    arrange();
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    const { expiresAt } = db.paidPreview.updateMany.mock.calls[0]![0].data;
    // 24 Jan 2027, 23:59:59.999 India time.
    expect(expiresAt).toEqual(new Date("2027-01-24T18:29:59.999Z"));
  });

  it("with it on makes one voucher inside the same transaction, then finishes it after the commit", async () => {
    arrange();
    const order: string[] = [];
    db.$transaction.mockImplementation(async (work) => {
      const out = await work(db);
      order.push("commit");
      return out;
    });
    mocks.issueReceipt.mockImplementation(async () => {
      order.push("voucher");
      return { id: "rv1", created: true };
    });
    mocks.finish.mockImplementation(() => order.push("finish"));

    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);

    expect(mocks.issueReceipt).toHaveBeenCalledTimes(1);
    expect(mocks.issueReceipt).toHaveBeenCalledWith(db, {
      paidPreviewId: "pp1",
      razorpayPaymentId: "pay_1",
      paidAt,
      expiresAt: new Date("2027-01-24T18:29:59.999Z"),
    });
    expect(mocks.finish).toHaveBeenCalledWith("rv1");
    expect(order).toEqual(["voucher", "commit", "finish"]);
  });

  it("with it on gives the transaction the longer limits, and with it off the usual ones", async () => {
    arrange();
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    expect(db.$transaction.mock.calls[0]![1]).toEqual({
      maxWait: 15000,
      timeout: 30000,
    });
    db.$transaction.mockClear();
    mocks.flag.mockResolvedValue(false);
    arrange();
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    expect(db.$transaction.mock.calls[0]![1]).toBeUndefined();
  });

  it("makes the voucher in a savepoint and keeps the payment when the voucher fails", async () => {
    arrange();
    const statements: string[] = [];
    db.$executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      statements.push(strings.join("").trim());
      return 0;
    });
    mocks.issueReceipt.mockRejectedValue(new Error("boom"));

    await expect(
      applyPreviewPayment("pp1", "rzp_1", "pay_1", payment)
    ).resolves.toBeUndefined();

    // The flip to PAID was written, the failed step was undone alone, and no voucher is finished or promised.
    expect(db.paidPreview.updateMany.mock.calls[0]![0].data.status).toBe("PAID");
    expect(statements).toEqual([
      "SAVEPOINT billing_document",
      "ROLLBACK TO SAVEPOINT billing_document",
    ]);
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it("releases the savepoint when the voucher is made", async () => {
    arrange();
    const statements: string[] = [];
    db.$executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      statements.push(strings.join("").trim());
      return 0;
    });
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    expect(statements).toEqual([
      "SAVEPOINT billing_document",
      "RELEASE SAVEPOINT billing_document",
    ]);
  });

  it("makes no voucher when the guarded flip finds the purchase already changed", async () => {
    arrange();
    // The first flip loses (another call recorded the payment); the call then looks again and sees it recorded.
    db.paidPreview.updateMany.mockResolvedValueOnce({ count: 0 });
    db.paidPreview.findUniqueOrThrow
      .mockResolvedValueOnce(purchase())
      .mockResolvedValueOnce(
        purchase({ status: "PAID", razorpayPaymentId: "pay_1" })
      );
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    expect(mocks.issueReceipt).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it("makes no voucher for a payment recorded before (a repeated message)", async () => {
    arrange({ status: "PAID", razorpayPaymentId: "pay_1" });
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(mocks.issueReceipt).not.toHaveBeenCalled();
  });

  it("makes no voucher for a second payment or a wrong amount, which are sent back", async () => {
    arrange({ status: "PAID", razorpayPaymentId: "pay_0" });
    await applyPreviewPayment("pp1", "rzp_1", "pay_2", payment);
    arrange();
    await applyPreviewPayment("pp1", "rzp_1", "pay_3", {
      ...payment,
      amount: 100,
    });
    expect(mocks.extra).toHaveBeenCalledTimes(2);
    expect(mocks.issueReceipt).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it("does not finish a voucher that was already made", async () => {
    arrange();
    mocks.issueReceipt.mockResolvedValue({ id: "rv0", created: false });
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it("is still recorded when there is no voucher to make (a purchase from before the state was asked)", async () => {
    arrange();
    mocks.issueReceipt.mockResolvedValue(null);
    await applyPreviewPayment("pp1", "rzp_1", "pay_1", payment);
    expect(db.paidPreview.updateMany.mock.calls[0]![0].data.status).toBe(
      "PAID"
    );
    expect(mocks.finish).not.toHaveBeenCalled();
  });
});

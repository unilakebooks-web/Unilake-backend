// Holds, expiry, disputes, late messages and coupon offers around the preview credit.
import { describe, it, expect, vi, beforeEach } from "vitest";

// The new billing documents are off in these tests (the cut-over switch is off): nothing of them runs.
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: async () => false,
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  finishBillingDocument: vi.fn(),
  settleBillingDocuments: vi.fn(),
}));
vi.mock("../../src/services/billing/previewDocuments.service.js", () => ({
  issueReceiptVoucherInTx: vi.fn(),
  issueTaxInvoiceInTx: vi.fn(),
}));
import { Prisma } from "../../src/generated/prisma/client.js";

const db = vi.hoisted(() => ({
  paidPreview: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  paidPreviewRefund: { findUnique: vi.fn(async () => null) },
  pageVersion: { count: vi.fn() },
  user: { findUnique: vi.fn() },
  webhookEvent: { updateMany: vi.fn() },
  orderSession: { findUnique: vi.fn() },
  country: { findUnique: vi.fn() },
  pricingRule: { findFirst: vi.fn() },
  coupon: { findMany: vi.fn() },
  couponRedemption: { groupBy: vi.fn() },
  $transaction: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  settle: vi.fn(),
  queue: vi.fn(),
  feeRefund: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: {},
  toSmallestUnit: (n: number) => Math.round(n * 100),
  currencyExponent: () => 2,
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/utils/attemptLimiter.js", () => ({
  isCouponAttemptLimited: vi.fn(),
  recordFailedCouponAttempt: vi.fn(),
}));
vi.mock("../../src/lib/email.js", () => ({ sendEmail: vi.fn() }));
vi.mock("../../src/services/session.service.js", () => ({
  assertNotExpired: vi.fn(),
  assertFilesNotDeleted: vi.fn(),
}));
vi.mock("../../src/services/paidPreview.service.js", () => ({
  settlePreviewPageFailures: mocks.settle,
  queuePreviewPages: mocks.queue,
  getPaidPreviewSettings: async () => ({ gstin: null, gstRatePercent: null }),
}));
vi.mock("../../src/services/reminderSettings.service.js", () => ({
  getReminderSettings: async () => ({ windowStartHour: 0, windowEndHour: 0 }),
}));
vi.mock("../../src/services/emailOptOut.service.js", () => ({
  buildUnsubscribeLinks: vi.fn(),
}));
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/services/billOfSupply.service.js", () => ({}));
// The sweep's refunds are watched; the dispute tests below use the real module.
vi.mock(
  "../../src/services/paidPreviewRefund.service.js",
  async (original) => ({
    ...(await original<
      typeof import("../../src/services/paidPreviewRefund.service.js")
    >()),
    refundPreviewFee: mocks.feeRefund,
  })
);

import { sweepPaidPreviews } from "../../src/services/paidPreviewSweep.service.js";
import { recordPreviewDispute } from "../../src/services/paidPreviewRefund.service.js";
import {
  previewCreditChanged,
  returnUsedCreditInTx,
} from "../../src/services/paidPreviewCredit.service.js";
import { listCouponOffers } from "../../src/services/couponCheckout.service.js";
import { scrubIfPreviewErased } from "../../src/services/erasedMessage.service.js";

beforeEach(() => {
  vi.resetAllMocks();
  db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation((work) => work(db));
});

const DAY = 86_400_000;

describe("a resumed checkout", () => {
  it("refreshes the hold it already has, so a payment in progress keeps the credit", async () => {
    db.paidPreview.findMany.mockResolvedValue([
      { id: "pp1", orderSessionId: "s1", heldOrderId: "o1" },
    ]);
    const order = {
      id: "o1",
      currency: "INR",
      countryCode: "IN",
      paidPreviewId: "pp1",
    };
    expect(
      await previewCreditChanged(order, {
        id: "s1",
        userId: "u1",
        comicId: "c1",
      })
    ).toBe(false);
    const refresh = db.paidPreview.updateMany.mock.calls.at(-1)![0];
    expect(refresh.data).toMatchObject({ heldOrderId: "o1" });
    expect(Date.now() - refresh.data.heldAt.getTime()).toBeLessThan(5_000);
    // A credit that ran out moments ago still counts for the order holding it.
    expect(
      JSON.stringify(db.paidPreview.findMany.mock.calls[0]![0].where)
    ).toContain('"heldOrderId":"o1"');
  });
});

describe("the sweep", () => {
  const expired = {
    id: "pp1",
    orderSessionId: "s1",
    pageIds: ["p4"],
    expiresAt: new Date(Date.now() - DAY),
    heldOrderId: null,
    heldAt: null,
    disputeStatus: null,
    orderSession: { order: null, filesDeletedAt: null, photoDeletedAt: null },
  };
  const arrange = (changes: Record<string, unknown>) =>
    db.paidPreview.findMany
      .mockResolvedValueOnce([{ ...expired, ...changes }])
      .mockResolvedValue([]);

  it("checks failed pages again, also for a live purchase", async () => {
    arrange({ expiresAt: new Date(Date.now() + DAY) });
    await sweepPaidPreviews();
    expect(mocks.settle).toHaveBeenCalledWith("s1");
  });

  it("refunds instead of invoicing a customer who never got a page", async () => {
    arrange({});
    db.pageVersion.count.mockResolvedValue(0);
    mocks.feeRefund.mockResolvedValue(true);
    await sweepPaidPreviews();
    expect(mocks.feeRefund).toHaveBeenCalledWith("pp1");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("neither refunds nor lapses an expired purchase while its pages are queued", async () => {
    db.paidPreview.findMany
      .mockResolvedValueOnce([
        {
          id: "pp1",
          orderSessionId: "new",
          movedFromSessionId: "old",
          pageIds: ["p4"],
          status: "PAID",
          expiresAt: new Date(Date.now() - DAY),
          heldOrderId: null,
          heldAt: null,
          disputeStatus: null,
          orderSession: { order: null },
        },
      ])
      .mockResolvedValue([]);
    db.pageVersion.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await sweepPaidPreviews();
    expect(mocks.feeRefund).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("invoices nothing while the fee is disputed", async () => {
    arrange({ disputeStatus: "under_review" });
    await sweepPaidPreviews();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe("a dispute of the fee", () => {
  const found = (changes: Record<string, unknown> = {}) =>
    db.paidPreview.findFirst.mockResolvedValue({
      id: "pp1",
      disputeId: null,
      disputeStatus: null,
      ...changes,
    });

  it("holds the credit while open", async () => {
    found();
    expect(await recordPreviewDispute("pay_1", "rzp_1", "disp_1", "open")).toBe(
      true
    );
    expect(db.paidPreview.updateMany).toHaveBeenCalledTimes(1);
    expect(db.paidPreview.updateMany.mock.calls[0]![0].data).toEqual({
      disputeId: "disp_1",
      disputeStatus: "open",
    });
  });

  it("voids the credit and leaves the revenue when lost", async () => {
    found();
    await recordPreviewDispute("pay_1", "rzp_1", "disp_1", "lost");
    expect(db.paidPreview.updateMany.mock.calls[1]![0].data).toMatchObject({
      status: "REFUNDED",
      heldOrderId: null,
    });
  });

  it("is not reopened by a late message, and ignores payments that are not ours", async () => {
    found({ disputeId: "disp_1", disputeStatus: "won" });
    await recordPreviewDispute("pay_1", "rzp_1", "disp_1", "open");
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
    db.paidPreview.findFirst.mockResolvedValue(null);
    expect(
      await recordPreviewDispute("pay_9", undefined, "disp_2", "open")
    ).toBe(false);
  });
});

describe("a kept credit after a cancellation", () => {
  it("is handed back with time left to use it", async () => {
    await returnUsedCreditInTx(db as never, "o1");
    const [extend, release] = db.paidPreview.updateMany.mock.calls.map(
      (c) => c[0]
    );
    expect(extend.data.expiresAt.getTime() - Date.now()).toBeGreaterThan(
      29 * DAY
    );
    expect(release.data).toMatchObject({ status: "PAID", heldOrderId: null });
  });
});

describe("a late payment message", () => {
  const message = {
    payload: { payment: { entity: { id: "pay_1", email: "a@b.com" } } },
  };

  it("about a preview fee of an erased account is cut down", async () => {
    db.paidPreview.findFirst.mockResolvedValue({ userId: "u1" });
    db.user.findUnique.mockResolvedValue({ email: "x@erased.invalid" });
    const { ERASED_EMAIL_DOMAIN } =
      await import("../../src/config/dataRequests.js");
    db.user.findUnique.mockResolvedValue({ email: `x@${ERASED_EMAIL_DOMAIN}` });
    await scrubIfPreviewErased("evt_1", message, "rzp_1");
    expect(db.webhookEvent.updateMany).toHaveBeenCalled();
  });

  it("is left as it is for a live account", async () => {
    db.paidPreview.findFirst.mockResolvedValue({ userId: "u1" });
    db.user.findUnique.mockResolvedValue({ email: "parent@example.com" });
    await scrubIfPreviewErased("evt_1", message, "rzp_1");
    expect(db.webhookEvent.updateMany).not.toHaveBeenCalled();
  });
});

describe("coupon offers", () => {
  it("show the price with the preview credit taken off", async () => {
    const d = (v: number) => new Prisma.Decimal(v);
    db.orderSession.findUnique.mockResolvedValue({
      id: "s1",
      userId: "u1",
      comicId: "c1",
      status: "PREVIEW_READY",
      expiresAt: new Date(Date.now() + DAY),
      coverType: "HARDCOVER",
      shippingCountry: "IN",
      shippingPhone: null,
    });
    db.country.findUnique.mockResolvedValue({
      code: "IN",
      isActive: true,
      currencyCode: "INR",
    });
    db.pricingRule.findFirst.mockResolvedValue({ price: d(1499) });
    db.coupon.findMany.mockResolvedValue([
      {
        id: "cp1",
        code: "SAVE",
        name: "Save",
        description: null,
        isActive: true,
        discountType: "FIXED",
        percentOff: null,
        amountOff: d(150),
        maxDiscount: null,
        currency: "INR",
        startsAt: null,
        endsAt: null,
        usageLimit: null,
        perCustomerLimit: null,
        restrictedToUserId: null,
        allComics: true,
        countryCodes: [],
        coverTypes: [],
        firstOrderOnly: false,
      },
    ]);
    db.couponRedemption.groupBy.mockResolvedValue([]);
    db.paidPreview.findMany.mockResolvedValue([
      {
        id: "pp1",
        orderSessionId: "s1",
        fee: d(49),
        softcoverAdjustment: d(49),
        hardcoverAdjustment: d(150),
      },
    ]);
    const { offers } = await listCouponOffers("s1", "u1");
    expect(offers[0]).toMatchObject({
      discountAmount: "150",
      finalAmount: "1199",
      previewAdvance: "49",
      previewDiscount: "101",
    });
  });
});

// Razorpay's fee on a payment, saved on the billing document it made (no database, no network).
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  billingDocument: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
}));
const mocks = vi.hoisted(() => ({ fetchPayment: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: { payments: { fetch: mocks.fetchPayment } },
}));

import {
  backfillRazorpayFees,
  feeFromPayment,
  recordRazorpayFee,
} from "../../src/services/billing/razorpayFee.service.js";

const NOW = new Date("2026-12-30T10:00:00Z");

beforeEach(() => {
  vi.resetAllMocks();
  db.billingDocument.updateMany.mockResolvedValue({ count: 1 });
});

describe("feeFromPayment", () => {
  it("splits Razorpay's fee (GST included) into the fee and the GST on it", () => {
    // 1.18 rupees fee of which 0.18 is GST.
    expect(feeFromPayment({ fee: 118, tax: 18 })).toEqual({
      fee: "1.00",
      feeGst: "0.18",
    });
    expect(feeFromPayment({ fee: 2360, tax: 360 })).toEqual({
      fee: "20.00",
      feeGst: "3.60",
    });
  });

  it("reads a fee with no tax figure as no GST", () => {
    expect(feeFromPayment({ fee: 100 })).toEqual({
      fee: "1.00",
      feeGst: "0.00",
    });
  });

  it("accepts a fee of nothing on a captured payment, and not on one that is not captured", () => {
    expect(feeFromPayment({ fee: 0, tax: 0, status: "captured" })).toEqual({
      fee: "0.00",
      feeGst: "0.00",
    });
    expect(feeFromPayment({ fee: 0, tax: 0, status: "authorized" })).toBeNull();
    expect(feeFromPayment({ fee: 0, tax: 0 })).toBeNull();
    expect(feeFromPayment({ fee: 0, tax: 10, status: "captured" })).toBeNull();
  });

  it.each([
    [{}],
    [{ fee: null, tax: null }],
    [{ fee: "118", tax: 18 }],
    [{ fee: 0, tax: 0 }],
    [{ fee: 118.5, tax: 18 }],
    [{ fee: 100, tax: 200 }],
    [{ fee: -5, tax: 0 }],
  ])("gives nothing when Razorpay has no usable fee yet (%j)", (payment) => {
    expect(feeFromPayment(payment)).toBeNull();
  });
});

describe("recordRazorpayFee", () => {
  const doc = (changes: Record<string, unknown> = {}) => ({
    docType: "BOS",
    razorpayPaymentId: "pay_1",
    razorpayFee: null,
    ...changes,
  });

  it("fetches the payment and saves the fee once, only where none is saved", async () => {
    db.billingDocument.findUnique.mockResolvedValue(doc());
    mocks.fetchPayment.mockResolvedValue({ id: "pay_1", fee: 2360, tax: 360 });

    expect(await recordRazorpayFee("d1")).toBe(true);

    expect(mocks.fetchPayment).toHaveBeenCalledWith("pay_1");
    expect(db.billingDocument.updateMany).toHaveBeenCalledWith({
      where: { id: "d1", razorpayFee: null },
      data: { razorpayFee: "20.00", razorpayFeeGst: "3.60" },
    });
  });

  it("saves 0.00 for a captured payment that cost nothing, so it is not asked again", async () => {
    db.billingDocument.findUnique.mockResolvedValue(doc());
    mocks.fetchPayment.mockResolvedValue({ fee: 0, tax: 0, status: "captured" });
    expect(await recordRazorpayFee("d1")).toBe(true);
    expect(db.billingDocument.updateMany).toHaveBeenCalledWith({
      where: { id: "d1", razorpayFee: null },
      data: { razorpayFee: "0.00", razorpayFeeGst: "0.00" },
    });
  });

  it("leaves the fee empty, to try again later, when Razorpay has none yet", async () => {
    db.billingDocument.findUnique.mockResolvedValue(doc({ docType: "RV" }));
    mocks.fetchPayment.mockResolvedValue({ id: "pay_1", fee: null, tax: null });
    expect(await recordRazorpayFee("d1")).toBe(false);
    expect(db.billingDocument.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a Tax Invoice (its payment is the voucher's)", doc({ docType: "INV" })],
    ["a Credit Note", doc({ docType: "CN" })],
    ["a document with no payment", doc({ razorpayPaymentId: null })],
    ["a document that has its fee", doc({ razorpayFee: "1.00" })],
  ])("does not ask Razorpay for %s", async (_name, row) => {
    db.billingDocument.findUnique.mockResolvedValue(row);
    expect(await recordRazorpayFee("d1")).toBe(false);
    expect(mocks.fetchPayment).not.toHaveBeenCalled();
  });

  it("never throws when Razorpay or the database fails", async () => {
    db.billingDocument.findUnique.mockResolvedValue(doc());
    mocks.fetchPayment.mockRejectedValue(new Error("Razorpay down"));
    await expect(recordRazorpayFee("d1")).resolves.toBe(false);
    db.billingDocument.findUnique.mockRejectedValue(new Error("db down"));
    await expect(recordRazorpayFee("d1")).resolves.toBe(false);
  });
});

describe("backfillRazorpayFees", () => {
  it("asks for the documents of the last 30 days that have no fee, a capped few at a time", async () => {
    db.billingDocument.findMany.mockResolvedValue([]);
    await backfillRazorpayFees(NOW, 3);
    const query = db.billingDocument.findMany.mock.calls[0]![0];
    expect(query.where).toMatchObject({
      docType: { in: ["RV", "BOS"] },
      razorpayFee: null,
      razorpayPaymentId: { not: null },
    });
    expect(query.where.createdAt.gt).toEqual(
      new Date(NOW.getTime() - 30 * 86_400_000)
    );
  });

  it("saves what Razorpay has, skips what it has not, and stops at the cap", async () => {
    const later = new Date(NOW.getTime() + 24 * 3_600_000);
    db.billingDocument.findMany.mockResolvedValue(
      ["a", "b", "c", "d", "e"].map((id) => ({ id: `bf-${id}` }))
    );
    db.billingDocument.findUnique.mockImplementation(async ({ where }) => ({
      docType: "RV",
      razorpayPaymentId: `pay_${where.id}`,
      razorpayFee: null,
    }));
    mocks.fetchPayment.mockImplementation(async (id: string) =>
      id === "pay_bf-b" ? { fee: null } : { fee: 118, tax: 18 }
    );

    // Three are asked (a, b, c): two get a fee, b has none yet.
    expect(await backfillRazorpayFees(later, 3)).toBe(2);
    expect(mocks.fetchPayment).toHaveBeenCalledTimes(3);
  });

  it("does not ask again within hours for a document Razorpay had no fee for", async () => {
    const start = new Date(NOW.getTime() + 2 * 24 * 3_600_000);
    db.billingDocument.findMany.mockResolvedValue([{ id: "bf-x" }]);
    db.billingDocument.findUnique.mockResolvedValue({
      docType: "BOS",
      razorpayPaymentId: "pay_x",
      razorpayFee: null,
    });
    mocks.fetchPayment.mockResolvedValue({ fee: null });
    await backfillRazorpayFees(start, 5);
    await backfillRazorpayFees(new Date(start.getTime() + 60_000), 5);
    expect(mocks.fetchPayment).toHaveBeenCalledTimes(1);
    await backfillRazorpayFees(new Date(start.getTime() + 4 * 3_600_000), 5);
    expect(mocks.fetchPayment).toHaveBeenCalledTimes(2);
  });

  it("stops asking once its time is up, whatever is left", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      const later = new Date(NOW.getTime() + 24 * 3_600_000);
      db.billingDocument.findMany.mockResolvedValue(
        ["a", "b", "c", "d"].map((id) => ({ id: `bt-${id}` }))
      );
      db.billingDocument.findUnique.mockResolvedValue({
        docType: "RV",
        razorpayPaymentId: "pay_t",
        razorpayFee: null,
      });
      // Every answer takes ten seconds of the clock.
      mocks.fetchPayment.mockImplementation(async () => {
        vi.setSystemTime(new Date(Date.now() + 10_000));
        return { fee: 118, tax: 18 };
      });
      // The default time is 30 seconds: three answers fit, the fourth is not asked.
      expect(await backfillRazorpayFees(later, 20)).toBe(3);
      expect(mocks.fetchPayment).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never throws", async () => {
    db.billingDocument.findMany.mockRejectedValue(new Error("db down"));
    await expect(backfillRazorpayFees(NOW)).resolves.toBe(0);
  });
});

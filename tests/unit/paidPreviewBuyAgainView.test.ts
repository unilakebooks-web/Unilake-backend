// What the customer's preview page is told about a refunded fee.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const db = vi.hoisted(() => ({
  paidPreview: { count: vi.fn(), findMany: vi.fn() },
  paidPreviewRefund: { findMany: vi.fn() },
  orderSession: { findUnique: vi.fn() },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/services/paidPreviewCredit.service.js", () => ({
  findCreditCandidates: vi.fn(async () => []),
  pickUsableCredit: vi.fn(() => null),
  pickMovableCredit: vi.fn(() => null),
}));

import { getSessionPreviewView } from "../../src/services/paidPreviewView.service.js";
import { rebuyGuard } from "../../src/utils/paidPreview.js";

const session = {
  id: "s1",
  userId: "u1",
  comicId: "c1",
  status: "PREVIEW_READY",
  isSample: false,
  shippingCountry: null,
  filesDeletedAt: null,
  photoDeletedAt: null,
  expiresAt: new Date("2027-02-01T00:00:00Z"),
  order: null,
};
const purchase = (over: Record<string, unknown> = {}) =>
  ({
    id: "pp1",
    status: "REFUNDED",
    fee: new Prisma.Decimal(49),
    softcoverAdjustment: new Prisma.Decimal(49),
    hardcoverAdjustment: new Prisma.Decimal(150),
    expiresAt: null,
    pageIds: [],
    razorpayPaymentId: "pay_1",
    disputeStatus: null,
    refundedAt: new Date("2027-01-05T00:00:00Z"),
    ...over,
  }) as never;
const view = async (
  p: unknown,
  count: number,
  refunds: { razorpayPaymentId: string; status: string; createdAt: Date; failureReason?: string | null }[]
) => {
  db.paidPreview.count.mockResolvedValue(count);
  db.paidPreviewRefund.findMany.mockResolvedValue(refunds);
  return (await getSessionPreviewView({ ...session, paidPreview: p as never }, [])).paidPreview!;
};
const day = new Date("2027-01-04T00:00:00Z");

beforeEach(() => vi.resetAllMocks());

describe("a refunded fee on the preview page", () => {
  it("can be bought again when the checkout guard says so, with the refund paid out", async () => {
    const block = await view(purchase(), 1, [{ razorpayPaymentId: "pay_1", status: "PROCESSED", createdAt: day }]);
    expect(block).toMatchObject({ canBuyAgain: true, refund: { state: "PAID_OUT", startedAt: day } });
    // The same guard the checkout uses, asked about this purchase.
    expect(db.paidPreview.count.mock.calls[0]![0].where).toEqual({ id: "pp1", ...rebuyGuard });
  });

  it("cannot while the refund is on its way or only requested, and says when it started", async () => {
    for (const status of ["PENDING", "REQUESTED"]) {
      const block = await view(purchase(), 0, [{ razorpayPaymentId: "pay_1", status, createdAt: day }]);
      expect(block).toMatchObject({ canBuyAgain: false, refund: { state: "ON_ITS_WAY", startedAt: day } });
    }
  });

  it("promises no date for a failed refund", async () => {
    const block = await view(purchase(), 0, [{ razorpayPaymentId: "pay_1", status: "FAILED", createdAt: day }]);
    expect(block).toMatchObject({ canBuyAgain: false, refund: { state: "LOOKING_INTO" } });
  });

  it("counts the days from the retry, not from the first request", async () => {
    const retried = "Retry asked for on 2027-01-12T10:00:00.000Z (earlier refund rfnd_old).";
    const block = await view(purchase(), 0, [
      { razorpayPaymentId: "pay_1", status: "PENDING", createdAt: day, failureReason: retried },
    ]);
    expect(block.refund).toMatchObject({ state: "ON_ITS_WAY", startedAt: new Date("2027-01-12T10:00:00.000Z") });
  });

  it("cannot after a lost dispute", async () => {
    const block = await view(purchase({ disputeStatus: "lost" }), 0, []);
    expect(block).toMatchObject({ canBuyAgain: false, refund: { state: "LOST" } });
  });

  it("asks nothing about a purchase that is not refunded", async () => {
    const block = await view(purchase({ status: "PAID" }), 0, []);
    expect(block).not.toHaveProperty("canBuyAgain");
    expect(db.paidPreview.count).not.toHaveBeenCalled();
  });

  it("is not made to look paid out by an earlier refund of an earlier payment", async () => {
    const block = await view(purchase({ razorpayPaymentId: "pay_new" }), 0, [
      { razorpayPaymentId: "pay_old", status: "PROCESSED", createdAt: day },
      { razorpayPaymentId: "pay_new", status: "REQUESTED", createdAt: new Date("2027-01-09T00:00:00Z") },
    ]);
    expect(block.refund).toMatchObject({ state: "ON_ITS_WAY", startedAt: new Date("2027-01-09T00:00:00Z") });
  });
});

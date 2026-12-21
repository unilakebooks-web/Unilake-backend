// Staff starting the refund of a preview fee again: what is sent to Razorpay, and what is never
// sent twice.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  paidPreview: { findUnique: vi.fn() },
  paidPreviewRefund: { findUnique: vi.fn(), updateMany: vi.fn() },
}));
const rz = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: {},
  toSmallestUnit: (n: number) => Math.round(n * 100),
}));
vi.mock("../../src/lib/razorpayRefunds.js", () => ({
  createRazorpayRefund: rz.create,
  listPaymentRefunds: rz.list,
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyPreviewRefund: vi.fn(async () => ({ sent: true })),
  notifyTeamPreviewRefundStuck: vi.fn(async () => ({ sent: true })),
}));
vi.mock("../../src/services/refund.service.js", () => ({
  fromSmallestUnit: (n: number) => n / 100,
  refundStatusOf: (s: string) =>
    s === "processed" ? "PROCESSED" : s === "failed" ? "FAILED" : "PENDING",
  refundMove: (_row: unknown, status: string, id: string) => ({ status, razorpayRefundId: id }),
}));
vi.mock("../../src/services/paidPreviewCredit.service.js", () => ({ notDisputed: {} }));

import { retryFailedFeeRefund } from "../../src/services/paidPreviewRefund.service.js";

const row = (status: string) => ({
  id: "r1",
  paidPreviewId: "pp1",
  razorpayPaymentId: "pay_1",
  razorpayOrderId: "rzp_1",
  razorpayRefundId: "rfnd_old",
  amount: 4900,
  currency: "INR",
  status,
  createdAt: new Date("2027-01-05T00:00:00Z"),
  notifiedAt: null,
});

function arrange(status: string, purchaseStatus = "REFUNDED") {
  db.paidPreview.findUnique.mockResolvedValue({ status: purchaseStatus, razorpayPaymentId: "pay_1" });
  db.paidPreviewRefund.findUnique.mockResolvedValue(row(status));
  db.paidPreviewRefund.updateMany.mockResolvedValue({ count: 1 });
  rz.list.mockResolvedValue([
    { id: "rfnd_old", receipt: "r1", status: "failed", amount: 4900 },
  ]);
  rz.create.mockResolvedValue({
    kind: "accepted",
    refund: { id: "rfnd_new", status: "pending", amount: 4900 },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("retrying the refund of a fee", () => {
  it("sends the rest again with its own receipt after the first refund failed", async () => {
    arrange("FAILED");
    await retryFailedFeeRefund("pp1");
    // Claimed with a guarded write.
    expect(db.paidPreviewRefund.updateMany.mock.calls[0]![0]).toEqual({
      where: { id: "r1", status: "FAILED" },
      data: { status: "REQUESTED", failureReason: null },
    });
    expect(rz.create).toHaveBeenCalledTimes(1);
    const [paymentId, body, key] = rz.create.mock.calls[0]!;
    expect(paymentId).toBe("pay_1");
    expect(body).toMatchObject({ amount: 4900, receipt: "r1-2" });
    expect(key).toBe("r1-4900-1");
    // The new refund is recorded on the row.
    expect(db.paidPreviewRefund.updateMany.mock.calls[1]![0].data).toMatchObject({
      status: "PENDING",
      razorpayRefundId: "rfnd_new",
    });
  });

  it("sends nothing when the second click finds the refund already claimed", async () => {
    arrange("FAILED");
    db.paidPreviewRefund.updateMany.mockResolvedValue({ count: 0 });
    await expect(retryFailedFeeRefund("pp1")).rejects.toThrow("changed");
    expect(rz.create).not.toHaveBeenCalled();
    expect(rz.list).not.toHaveBeenCalled();
  });

  it("never sends a refund that is pending or paid out", async () => {
    for (const status of ["PENDING", "PROCESSED", "REQUESTED"]) {
      arrange(status);
      await expect(retryFailedFeeRefund("pp1")).rejects.toThrow();
      expect(db.paidPreviewRefund.updateMany).not.toHaveBeenCalled();
      expect(rz.create).not.toHaveBeenCalled();
    }
  });

  it("does not send again when Razorpay already holds a live refund for the payment", async () => {
    arrange("FAILED");
    rz.list.mockResolvedValue([
      { id: "rfnd_old", receipt: "r1", status: "failed", amount: 4900 },
      { id: "rfnd_dash", receipt: "from-dashboard", status: "processed", amount: 4900 },
    ]);
    await retryFailedFeeRefund("pp1");
    expect(rz.create).not.toHaveBeenCalled();
    expect(db.paidPreviewRefund.updateMany.mock.calls[1]![0].data).toMatchObject({
      status: "PROCESSED",
      razorpayRefundId: "rfnd_dash",
    });
  });

  it("takes a refund of its own that is already live as the answer", async () => {
    arrange("FAILED");
    rz.list.mockResolvedValue([
      { id: "rfnd_old", receipt: "r1", status: "failed", amount: 4900 },
      { id: "rfnd_2", receipt: "r1-2", status: "pending", amount: 4900 },
    ]);
    await retryFailedFeeRefund("pp1");
    expect(rz.create).not.toHaveBeenCalled();
  });

  it("refuses a purchase that is not refunded or has no refund of its fee", async () => {
    arrange("FAILED", "PAID");
    await expect(retryFailedFeeRefund("pp1")).rejects.toThrow("no refund");
    db.paidPreview.findUnique.mockResolvedValue({ status: "REFUNDED", razorpayPaymentId: "pay_1" });
    db.paidPreviewRefund.findUnique.mockResolvedValue(null);
    await expect(retryFailedFeeRefund("pp1")).rejects.toThrow("no refund");
    expect(rz.create).not.toHaveBeenCalled();
  });
});

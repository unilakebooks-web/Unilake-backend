// A dispute of a fee payment after the purchase was refunded and bought again.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  paidPreviewRefund: { findUnique: vi.fn() },
  paidPreview: { findFirst: vi.fn(), updateMany: vi.fn() },
}));
const log = vi.hoisted(() => ({ error: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: log.error, debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: {},
  toSmallestUnit: (n: number) => Math.round(n * 100),
}));
vi.mock("../../src/lib/razorpayRefunds.js", () => ({
  createRazorpayRefund: vi.fn(),
  listPaymentRefunds: vi.fn(),
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyPreviewRefund: vi.fn(),
  notifyTeamPreviewRefundStuck: vi.fn(),
}));
vi.mock("../../src/services/refund.service.js", () => ({
  fromSmallestUnit: (n: number) => n / 100,
  refundMove: vi.fn(),
  refundStatusOf: vi.fn(),
}));
vi.mock("../../src/services/paidPreviewCredit.service.js", () => ({ notDisputed: {} }));

import { recordPreviewDispute } from "../../src/services/paidPreviewRefund.service.js";

const refundRow = (paidPreview: Record<string, unknown>) => ({
  paidPreview: { id: "pp1", ...paidPreview },
});

beforeEach(() => {
  vi.resetAllMocks();
  log.error.mockReset();
  db.paidPreview.findFirst.mockResolvedValue({ id: "pp1", disputeId: null, disputeStatus: null });
  db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
});

describe("a dispute of an earlier payment of a preview bought again", () => {
  it("is not written to a reopened, unpaid purchase", async () => {
    db.paidPreviewRefund.findUnique.mockResolvedValue(
      refundRow({ status: "PENDING", razorpayPaymentId: "pay_old" })
    );
    expect(await recordPreviewDispute("pay_old", "rzp_old", "d1", "open")).toBe(true);
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
    expect(log.error.mock.calls[0]![1]).toContain("bought again");
  });

  it("is not written to a purchase whose current payment is another one", async () => {
    db.paidPreviewRefund.findUnique.mockResolvedValue(
      refundRow({ status: "PAID", razorpayPaymentId: "pay_new" })
    );
    expect(await recordPreviewDispute("pay_old", undefined, "d1", "lost")).toBe(true);
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
    expect(db.paidPreview.findFirst).not.toHaveBeenCalled();
  });

  it("is still recorded on the purchase when the refunded payment is its own", async () => {
    db.paidPreviewRefund.findUnique.mockResolvedValue(
      refundRow({ status: "REFUNDED", razorpayPaymentId: "pay_1" })
    );
    expect(await recordPreviewDispute("pay_1", "rzp_1", "d1", "lost")).toBe(true);
    expect(db.paidPreview.updateMany).toHaveBeenCalled();
  });

  it("is recorded as before when the payment has no refund row", async () => {
    db.paidPreviewRefund.findUnique.mockResolvedValue(null);
    expect(await recordPreviewDispute("pay_2", undefined, "d1", "open")).toBe(true);
    expect(db.paidPreview.updateMany).toHaveBeenCalled();
  });
});

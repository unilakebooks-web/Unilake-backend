// Staff starting the refund of a preview fee again: what is sent to Razorpay, and what is never
// sent twice.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  paidPreview: { findUnique: vi.fn() },
  paidPreviewRefund: { findUnique: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
}));
const rz = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }));
const team = vi.hoisted(() => ({ stuck: vi.fn(async () => ({ sent: true })) }));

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
  notifyTeamPreviewRefundStuck: team.stuck,
}));
vi.mock("../../src/services/refund.service.js", () => ({
  fromSmallestUnit: (n: number) => n / 100,
  refundStatusOf: (s: string) =>
    s === "processed" ? "PROCESSED" : s === "failed" ? "FAILED" : "PENDING",
  refundMove: (_row: unknown, status: string, id: string) => ({ status, razorpayRefundId: id }),
}));
vi.mock("../../src/services/paidPreviewCredit.service.js", () => ({ notDisputed: {} }));

import {
  recordPreviewRefundEvent,
  retryFailedFeeRefund,
  sweepPreviewRefunds,
} from "../../src/services/paidPreviewRefund.service.js";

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
  team.stuck.mockResolvedValue({ sent: true });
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
      data: {
        status: "REQUESTED",
        // The retry is written on the row: when, and which refund it replaces.
        failureReason: expect.stringMatching(/^Retry asked for on \S+ \(earlier refund rfnd_old\)\./),
      },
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

const note = "Retry asked for on 2027-01-12T10:00:00.000Z (earlier refund rfnd_old).";
const retryRow = (over: Record<string, unknown> = {}) => ({
  ...row("REQUESTED"),
  failureReason: note,
  updatedAt: new Date("2027-01-12T10:00:00Z"),
  ...over,
});

describe("a retry that did not get an answer", () => {
  it("is sent by the sweep, once, with the same receipt and key as the first attempt", async () => {
    arrange("FAILED");
    rz.create.mockResolvedValueOnce({ kind: "unknown", reason: "timed out" });
    await retryFailedFeeRefund("pp1");
    const first = rz.create.mock.calls[0]!;
    // The row stays REQUESTED, with the note kept and the answer added.
    const kept = db.paidPreviewRefund.updateMany.mock.calls[1]![0];
    expect(kept.where).toEqual({ id: "r1", status: "REQUESTED" });
    expect(kept.data.failureReason).toContain("Last answer: timed out");
    expect(kept.data.failureReason.startsWith("Retry asked for on")).toBe(true);
    expect(kept.data).not.toHaveProperty("status");

    // The sweep finds the row: the only refund at Razorpay is the failed first one.
    db.paidPreviewRefund.findMany.mockResolvedValue([retryRow({ failureReason: kept.data.failureReason })]);
    rz.create.mockResolvedValueOnce({
      kind: "accepted",
      refund: { id: "rfnd_new", status: "pending", amount: 4900 },
    });
    await sweepPreviewRefunds(new Date("2027-01-12T11:00:00Z"));
    expect(rz.create).toHaveBeenCalledTimes(2);
    expect(rz.create.mock.calls[1]![1].receipt).toBe(first[1].receipt);
    expect(rz.create.mock.calls[1]![2]).toBe(first[2]);
    // The row was not put back to FAILED and the team heard nothing.
    const writes = db.paidPreviewRefund.updateMany.mock.calls.map((c) => c[0].data.status);
    expect(writes).not.toContain("FAILED");
    expect(team.stuck).not.toHaveBeenCalled();
  });

  it("is not sent again by the sweep when the retry refund already exists", async () => {
    arrange("FAILED");
    db.paidPreviewRefund.findMany.mockResolvedValue([retryRow()]);
    rz.list.mockResolvedValue([
      { id: "rfnd_old", receipt: "r1", status: "failed", amount: 4900 },
      { id: "rfnd_new", receipt: "r1-2", status: "pending", amount: 4900 },
    ]);
    await sweepPreviewRefunds(new Date("2027-01-12T11:00:00Z"));
    expect(rz.create).not.toHaveBeenCalled();
    const moved = db.paidPreviewRefund.updateMany.mock.calls.find((c) => c[0].data.status === "PENDING");
    expect(moved![0].data.razorpayRefundId).toBe("rfnd_new");
    // The retry note stays, so the real start is still known.
    expect(moved![0].data.failureReason).toBe(note);
  });

  it("ends as failed at once, with the reason kept, when Razorpay refuses the retry", async () => {
    arrange("FAILED");
    rz.create.mockResolvedValue({ kind: "rejected", reason: "The payment has been fully refunded" });
    await retryFailedFeeRefund("pp1");
    const ended = db.paidPreviewRefund.updateMany.mock.calls[1]![0];
    expect(ended.where).toEqual({ id: "r1", status: "REQUESTED" });
    expect(ended.data.status).toBe("FAILED");
    expect(ended.data.failureReason).toContain("Razorpay refused it: The payment has been fully refunded");
    expect(ended.data.failureReason).toContain("earlier refund rfnd_old");
    expect(team.stuck).toHaveBeenCalledTimes(1);
  });

  it("tells the team once for a failure, not again when the same word arrives twice", async () => {
    arrange("FAILED");
    rz.create.mockResolvedValue({
      kind: "accepted",
      refund: { id: "rfnd_new", status: "failed", amount: 4900 },
    });
    await retryFailedFeeRefund("pp1");
    expect(team.stuck).toHaveBeenCalledTimes(1);
    // The same failed answer again finds the row already moved: no second alert.
    team.stuck.mockClear();
    db.paidPreviewRefund.updateMany.mockResolvedValue({ count: 0 });
    db.paidPreviewRefund.findUnique.mockResolvedValue({ ...retryRow(), status: "REQUESTED" });
    await recordPreviewRefundEvent("pay_1", { id: "rfnd_old", receipt: "r1", amount: 4900 } as never, "FAILED");
    expect(team.stuck).not.toHaveBeenCalled();
  });
});

describe("a late word about the first refund", () => {
  const event = (id: string) => ({ id, receipt: "r1", amount: 4900 }) as never;

  it("does not mark a refund that was sent again as failed", async () => {
    db.paidPreviewRefund.findUnique.mockResolvedValue({ ...row("PENDING"), razorpayRefundId: "rfnd_new" });
    expect(await recordPreviewRefundEvent("pay_1", event("rfnd_old"), "FAILED")).toBe(true);
    expect(db.paidPreviewRefund.updateMany).not.toHaveBeenCalled();
  });

  it("does not mark a retry that is still being sent as failed", async () => {
    db.paidPreviewRefund.findUnique.mockResolvedValue(retryRow());
    await recordPreviewRefundEvent("pay_1", event("rfnd_old"), "FAILED");
    expect(db.paidPreviewRefund.updateMany).not.toHaveBeenCalled();
  });

  it("still takes a failed word about the current refund", async () => {
    db.paidPreviewRefund.findUnique.mockResolvedValue({ ...row("PENDING"), razorpayRefundId: "rfnd_new" });
    db.paidPreviewRefund.updateMany.mockResolvedValue({ count: 1 });
    await recordPreviewRefundEvent("pay_1", { id: "rfnd_new", receipt: "r1-2", amount: 4900 } as never, "FAILED");
    expect(db.paidPreviewRefund.updateMany.mock.calls[0]![0].data.status).toBe("FAILED");
  });
});

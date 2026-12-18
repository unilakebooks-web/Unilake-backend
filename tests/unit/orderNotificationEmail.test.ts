import { describe, it, expect, vi, beforeEach } from "vitest";

const tx = {
  order: { findUnique: vi.fn(), updateMany: vi.fn() },
  orderSession: { update: vi.fn() },
};
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  },
}));

import { changeOrderNotificationEmail } from "../../src/services/orderNotificationEmail.service.js";
import { changeNotificationEmailBodySchema } from "../../src/validators/order.schema.js";

describe("changeOrderNotificationEmail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tx.order.findUnique.mockResolvedValue({
      id: "o1",
      orderSessionId: "s1",
      status: "PAID",
    });
    tx.order.updateMany.mockResolvedValue({ count: 1 });
  });

  it("writes the order and the session together", async () => {
    const result = await changeOrderNotificationEmail("o1", {
      email: "a@b.com",
    });
    expect(tx.order.updateMany).toHaveBeenCalledWith({
      where: { id: "o1", status: "PAID" },
      data: { notificationEmail: "a@b.com" },
    });
    expect(tx.orderSession.update).toHaveBeenCalledWith({
      where: { id: "s1" },
      data: { notificationEmail: "a@b.com" },
    });
    expect(result).toEqual({ orderId: "o1", notificationEmail: "a@b.com" });
  });

  it("hands the previous address to the caller only after the change is saved", async () => {
    tx.order.findUnique.mockResolvedValue({
      id: "o1",
      orderSessionId: "s1",
      status: "PAID",
      notificationEmail: "old@b.com",
    });
    const seen = vi.fn();
    await changeOrderNotificationEmail("o1", { email: "a@b.com" }, seen);
    expect(seen).toHaveBeenCalledWith("old@b.com");
    tx.order.findUnique.mockResolvedValue(null);
    seen.mockClear();
    await expect(
      changeOrderNotificationEmail("o1", { email: "a@b.com" }, seen)
    ).rejects.toThrow();
    expect(seen).not.toHaveBeenCalled();
  });

  it("refuses a missing order", async () => {
    tx.order.findUnique.mockResolvedValue(null);
    await expect(
      changeOrderNotificationEmail("o1", { email: "a@b.com" })
    ).rejects.toThrow("Order not found");
    expect(tx.orderSession.update).not.toHaveBeenCalled();
  });

  it("refuses a cancelled order and writes nothing", async () => {
    tx.order.findUnique.mockResolvedValue({
      id: "o1",
      orderSessionId: "s1",
      status: "CANCELLED",
    });
    await expect(
      changeOrderNotificationEmail("o1", { email: "a@b.com" })
    ).rejects.toThrow("cancelled");
    expect(tx.order.updateMany).not.toHaveBeenCalled();
    expect(tx.orderSession.update).not.toHaveBeenCalled();
  });

  it("does not touch the session when the guarded write matches nothing", async () => {
    tx.order.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      changeOrderNotificationEmail("o1", { email: "a@b.com" })
    ).rejects.toThrow("changed while");
    expect(tx.orderSession.update).not.toHaveBeenCalled();
  });
});

describe("changeNotificationEmailBodySchema", () => {
  it("trims and lower-cases", () => {
    expect(
      changeNotificationEmailBodySchema.parse({ email: "  Mom@Example.COM " })
        .email
    ).toBe("mom@example.com");
  });

  it("refuses bad and placeholder addresses", () => {
    expect(
      changeNotificationEmailBodySchema.safeParse({ email: "nope" }).success
    ).toBe(false);
    expect(
      changeNotificationEmailBodySchema.safeParse({ email: "1@facebook.local" })
        .success
    ).toBe(false);
    expect(changeNotificationEmailBodySchema.safeParse({}).success).toBe(false);
  });
});

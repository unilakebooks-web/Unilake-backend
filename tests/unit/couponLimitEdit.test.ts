// Editing a coupon that holds more uses than its limit, which a payment made within its hold
// and processed late can cause.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  existing: vi.fn(),
  count: vi.fn(),
  update: vi.fn(async () => ({ id: "c1" })),
}));

vi.mock("../../src/lib/prisma.js", () => {
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "c1" }]),
    coupon: { findUniqueOrThrow: db.existing, update: db.update },
    couponRedemption: { count: db.count },
  };
  return {
    prisma: {
      $transaction: async (run: (client: unknown) => unknown) => run(tx),
      couponRedemption: { groupBy: vi.fn(async () => []) },
    },
  };
});
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { updateCoupon } from "../../src/services/coupon.service.js";
import { Prisma } from "../../src/generated/prisma/client.js";

const coupon = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  code: "ONCE",
  kind: "GENERIC",
  discountType: "PERCENT",
  percentOff: new Prisma.Decimal(10),
  amountOff: null,
  maxDiscount: null,
  currency: null,
  countryCodes: [],
  startsAt: null,
  endsAt: null,
  usageLimit: 1,
  perCustomerLimit: null,
  allComics: true,
  comics: [],
  restrictedToUserId: null,
  showAtCheckout: false,
  firstOrderOnly: false,
  ...over,
});

beforeEach(() => {
  db.existing.mockReset().mockResolvedValue(coupon());
  db.count.mockReset().mockResolvedValue(2);
  db.update.mockClear();
});

describe("the total limit of a coupon used more often than it", () => {
  it("saves an edit that sends the same limit", async () => {
    await updateCoupon("c1", { name: "New name", usageLimit: 1 }, "admin-1");
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it("refuses a lowered limit below the uses", async () => {
    db.existing.mockResolvedValue(coupon({ usageLimit: 5 }));
    await expect(
      updateCoupon("c1", { usageLimit: 1 }, "admin-1")
    ).rejects.toThrow("cannot be lower than 2");
    expect(db.update).not.toHaveBeenCalled();
  });

  it("refuses a first limit below the uses", async () => {
    db.existing.mockResolvedValue(coupon({ usageLimit: null }));
    await expect(
      updateCoupon("c1", { usageLimit: 1 }, "admin-1")
    ).rejects.toThrow("cannot be lower than 2");
  });
});

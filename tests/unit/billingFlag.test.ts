// The cut-over switch is off unless the team set it to "on".
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  systemConfig: { findUnique: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));

import type { Prisma } from "../../src/generated/prisma/client.js";
import {
  countOrdersBilledTheOldWay,
  isGstBillingEnabled,
} from "../../src/services/billing/billingFlag.js";

beforeEach(() => vi.clearAllMocks());

describe("isGstBillingEnabled", () => {
  it("is off when the key is missing", async () => {
    db.systemConfig.findUnique.mockResolvedValue(null);
    expect(await isGstBillingEnabled()).toBe(false);
    expect(db.systemConfig.findUnique).toHaveBeenCalledWith({
      where: { key: "gst_billing_enabled" },
      select: { value: true },
    });
  });

  it("is on only for the value on", async () => {
    db.systemConfig.findUnique.mockResolvedValueOnce({ value: "on" });
    expect(await isGstBillingEnabled()).toBe(true);
    for (const value of ["off", "true", "1", "ON", ""]) {
      db.systemConfig.findUnique.mockResolvedValueOnce({ value });
      expect(await isGstBillingEnabled()).toBe(false);
    }
  });

  it("reads through the transaction client when one is given", async () => {
    const tx = {
      systemConfig: { findUnique: vi.fn().mockResolvedValue({ value: "on" }) },
    };
    expect(
      await isGstBillingEnabled(tx as unknown as Prisma.TransactionClient)
    ).toBe(true);
    expect(tx.systemConfig.findUnique).toHaveBeenCalledTimes(1);
    expect(db.systemConfig.findUnique).not.toHaveBeenCalled();
  });
});

describe("countOrdersBilledTheOldWay", () => {
  const ON_SINCE = new Date("2026-12-26T06:00:00Z");

  it("is zero, and asks nothing more, while the switch is off", async () => {
    db.systemConfig.findUnique.mockResolvedValue({ value: "off", updatedAt: ON_SINCE });
    expect(await countOrdersBilledTheOldWay()).toBe(0);
    db.systemConfig.findUnique.mockResolvedValue(null);
    expect(await countOrdersBilledTheOldWay()).toBe(0);
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("counts the orders billed after the switch was turned on that have an old style number and no new bill", async () => {
    db.systemConfig.findUnique.mockResolvedValue({ value: "on", updatedAt: ON_SINCE });
    db.$queryRaw.mockResolvedValue([{ count: 3 }]);
    expect(await countOrdersBilledTheOldWay()).toBe(3);
    const [strings, since] = db.$queryRaw.mock.calls[0]!;
    const sql = (strings as TemplateStringsArray).join("?");
    expect(since).toEqual(ON_SINCE);
    // Old numbers are BOS-26-00001 and new ones BOS-26-27-00001: only the first kind is counted.
    expect(sql).toContain("'^BOS-[0-9]{2}-[0-9]{5}$'");
    expect(sql).toContain('o."billIssuedAt" >=');
    expect(sql).toContain("NOT EXISTS");
    expect(sql).toContain("o.\"currency\" = 'INR'");
    // Only the last 30 days, and not a book bought with a credit paid before the switch (no voucher), which keeps
    // the old bill on purpose.
    expect(sql).toContain("NOW() - INTERVAL '30 days'");
    expect(sql).toContain('p."receiptDocumentId" IS NOT NULL');
    expect(sql).toContain('o."paidPreviewId" IS NULL');
  });
});

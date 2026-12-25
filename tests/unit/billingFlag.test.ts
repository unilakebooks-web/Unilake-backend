// The cut-over switch is off unless the team set it to "on".
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({ systemConfig: { findUnique: vi.fn() } }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));

import type { Prisma } from "../../src/generated/prisma/client.js";
import { isGstBillingEnabled } from "../../src/services/billing/billingFlag.js";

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

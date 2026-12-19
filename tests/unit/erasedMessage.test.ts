import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    order: { findFirst: db.find },
    webhookEvent: { updateMany: db.update },
  },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { warn: vi.fn() },
}));

import { scrubIfOrderErased } from "../../src/services/erasedMessage.service.js";

const payload = {
  event: "payment.captured",
  payload: { payment: { entity: { id: "pay_1", email: "p@example.com" } } },
};

beforeEach(() => vi.clearAllMocks());

describe("scrubIfOrderErased", () => {
  it("cuts down a message about an erased order", async () => {
    db.find.mockResolvedValue({ id: "order-1" });
    await scrubIfOrderErased("evt", payload, { id: "order-1" });
    expect(JSON.stringify(db.update.mock.calls[0]![0])).not.toContain(
      "p@example.com"
    );
  });

  it("leaves any other message alone", async () => {
    db.find.mockResolvedValue(null);
    await scrubIfOrderErased("evt", payload, { id: "order-1" });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("never fails the webhook", async () => {
    db.find.mockRejectedValue(new Error("db"));
    await expect(
      scrubIfOrderErased("evt", payload, { id: "order-1" })
    ).resolves.toBeUndefined();
  });
});

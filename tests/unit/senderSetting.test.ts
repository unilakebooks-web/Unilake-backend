// The promotions sender may not be the address orders and reminders go from.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  senderSetting: { findUnique: vi.fn(), upsert: vi.fn() },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/config/env.js", () => ({
  config: { email: { fromAddress: "NoReply@UnilakeKids.com" } },
}));

import { updateSenderSettings } from "../../src/services/senderSetting.service.js";

describe("updateSenderSettings", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.senderSetting.findUnique.mockResolvedValue(null);
  });

  it("refuses the transactional sender address, whatever its capitals", async () => {
    await expect(
      updateSenderSettings({
        fromAddress: "noreply@unilakekids.com",
        fromName: "X",
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(db.senderSetting.upsert).not.toHaveBeenCalled();
  });

  it("saves another address on a verified domain", async () => {
    await updateSenderSettings({
      fromAddress: "hello@news.unilakekids.com",
      fromName: "Offers",
    });
    expect(db.senderSetting.upsert).toHaveBeenCalledTimes(1);
  });
});

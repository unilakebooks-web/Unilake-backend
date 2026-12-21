// The audience of a started broadcast comes from its saved recipients, never from a fresh count.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({ broadcast: { findUnique: vi.fn() } }));
const resolve = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/services/broadcast.service.js", () => ({
  resolveBroadcastRecipients: resolve,
  getAllSegmentCounts: vi.fn(),
  getBroadcast: vi.fn(),
  requireDraft: vi.fn(),
}));
vi.mock("../../src/services/broadcastWaiting.service.js", () => ({
  getWaitingReason: vi.fn(),
}));
vi.mock("../../src/services/reminderSettings.service.js", () => ({
  getReminderSettings: async () => ({ dailyBudget: 130, reminderReserve: 30 }),
}));

import { getBroadcastAudience } from "../../src/services/campaign.service.js";

const row = (over = {}) => ({
  status: "DRAFT",
  recipientCount: 0,
  approvedCount: null,
  sendStartedAt: null,
  ...over,
});

describe("getBroadcastAudience", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resolve.mockResolvedValue(["a", "b", "c"]);
  });

  it("counts a draft and a scheduled broadcast now", async () => {
    db.broadcast.findUnique.mockResolvedValue(row());
    expect(await getBroadcastAudience("x")).toMatchObject({
      count: 3,
      source: "LIVE",
    });
    db.broadcast.findUnique.mockResolvedValue(
      row({ status: "SCHEDULED", approvedCount: 2 })
    );
    expect(await getBroadcastAudience("x")).toMatchObject({
      count: 3,
      source: "LIVE",
    });
  });

  it("answers a sent, sending or cancelled-after-start broadcast from the saved recipient count, without a fresh count", async () => {
    for (const status of ["SENDING", "SENT", "CANCELLED"]) {
      db.broadcast.findUnique.mockResolvedValue(
        row({ status, recipientCount: 40, sendStartedAt: new Date() })
      );
      expect(await getBroadcastAudience("x")).toMatchObject({
        count: 40,
        source: "SNAPSHOT",
        warning: null,
      });
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it("a scheduled broadcast cancelled before it started shows the count the admin approved", async () => {
    db.broadcast.findUnique.mockResolvedValue(
      row({ status: "CANCELLED", approvedCount: 17 })
    );
    expect(await getBroadcastAudience("x")).toMatchObject({
      count: 17,
      source: "SNAPSHOT",
    });
    expect(resolve).not.toHaveBeenCalled();
  });
});

// A database error while looking for due scheduled broadcasts must not stop the rest of the sweep.
import { describe, it, expect, vi } from "vitest";

const db = vi.hoisted(() => ({
  broadcast: { findMany: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
}));
const news = vi.hoisted(() => ({
  sendMissingConfirmations: vi.fn(),
  sweepNewsletterSignups: vi.fn(),
}));
const settingsFn = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "https://shop.example.test" },
}));
vi.mock("../../src/lib/email.js", () => ({
  devAllowedRecipients: () => null,
  EmailGuardRefusal: class {},
  EmailSendError: class {},
  htmlToPlainText: (h: string) => h,
  sendEmail: vi.fn(),
}));
vi.mock("../../src/services/notification.service.js", () => ({
  renderBroadcastEmail: vi.fn(),
}));
vi.mock("../../src/services/reminder.service.js", () => ({
  capErrorName: vi.fn(),
  classifyResendError: vi.fn(),
  isTrouble: vi.fn(),
  withSendTimeout: vi.fn(),
  countBudgetUsed: vi.fn(),
  SPENT_STATUSES: [],
}));
vi.mock("../../src/services/emailOptOut.service.js", () => ({
  buildUnsubscribeLinks: vi.fn(),
  isTrustedAddressUser: vi.fn(),
  TRUSTED_ADDRESS_USER: {},
}));
vi.mock("../../src/services/reminderSettings.service.js", () => ({
  getReminderSettings: settingsFn,
}));
vi.mock("../../src/services/newsletter.service.js", () => news);
vi.mock("../../src/services/broadcastWaiting.service.js", () => ({
  getWaitingReason: vi.fn(),
}));
vi.mock("../../src/services/senderSetting.service.js", () => ({
  formatFrom: vi.fn(),
  getSender: vi.fn(),
}));

import {
  startDueScheduledBroadcasts,
  sweepBroadcasts,
} from "../../src/services/broadcast.service.js";

const settings = { dailyBudget: 100, reminderReserve: 10 } as never;

describe("startDueScheduledBroadcasts", () => {
  it("answers 0 instead of throwing when the database cannot be read", async () => {
    db.broadcast.findMany.mockRejectedValue(new Error("db down"));
    await expect(
      startDueScheduledBroadcasts(new Date(), settings)
    ).resolves.toBe(0);
  });

  it("does nothing when none is due", async () => {
    db.broadcast.findMany.mockResolvedValue([]);
    await expect(
      startDueScheduledBroadcasts(new Date(), settings)
    ).resolves.toBe(0);
    expect(db.broadcast.updateMany).not.toHaveBeenCalled();
  });
});

describe("the confirmation mails in the broadcast sweep", () => {
  const window = {
    windowStartHour: 9,
    windowEndHour: 20,
    dailyBudget: 100,
    reminderReserve: 10,
  };
  const INSIDE = new Date("2026-11-10T06:00:00Z"); // 11:30 India
  const OUTSIDE = new Date("2026-11-10T17:00:00Z"); // 22:30 India

  it("run after the broadcasts, with their own time budget, also when the window is closed", async () => {
    vi.clearAllMocks();
    news.sweepNewsletterSignups.mockResolvedValue(0);
    news.sendMissingConfirmations.mockResolvedValue(0);
    settingsFn.mockResolvedValue(window);
    db.broadcast.findMany.mockResolvedValue([]);
    db.broadcast.count.mockResolvedValue(0);
    for (const now of [OUTSIDE, INSIDE]) {
      news.sendMissingConfirmations.mockClear();
      db.broadcast.findMany.mockClear();
      await sweepBroadcasts(now);
      expect(news.sendMissingConfirmations).toHaveBeenCalledWith(now, 25_000);
      const lastBroadcastRead = Math.max(
        ...db.broadcast.findMany.mock.invocationCallOrder
      );
      expect(
        news.sendMissingConfirmations.mock.invocationCallOrder[0]
      ).toBeGreaterThan(lastBroadcastRead);
    }
  });

  it("run even when the broadcast part fails, and a failure of their own does not escape", async () => {
    vi.clearAllMocks();
    news.sweepNewsletterSignups.mockResolvedValue(0);
    settingsFn.mockRejectedValue(new Error("db down"));
    db.broadcast.findMany.mockResolvedValue([]);
    news.sendMissingConfirmations.mockRejectedValue(new Error("mail down"));
    await expect(sweepBroadcasts(INSIDE)).rejects.toThrow("db down");
    expect(news.sendMissingConfirmations).toHaveBeenCalledTimes(1);
  });
});

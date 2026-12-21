// A database error while looking for due scheduled broadcasts must not stop the rest of the sweep.
import { describe, it, expect, vi } from "vitest";

const db = vi.hoisted(() => ({
  broadcast: { findMany: vi.fn(), updateMany: vi.fn() },
}));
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
  getReminderSettings: vi.fn(),
}));
vi.mock("../../src/services/newsletter.service.js", () => ({
  sendMissingConfirmations: vi.fn(),
  sweepNewsletterSignups: vi.fn(),
}));
vi.mock("../../src/services/broadcastWaiting.service.js", () => ({
  getWaitingReason: vi.fn(),
}));
vi.mock("../../src/services/senderSetting.service.js", () => ({
  formatFrom: vi.fn(),
  getSender: vi.fn(),
}));

import { startDueScheduledBroadcasts } from "../../src/services/broadcast.service.js";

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

// The reminders of a paid preview are worked out from the days of each purchase, not from 30.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const db = vi.hoisted(() => ({
  paidPreview: { findMany: vi.fn(), updateMany: vi.fn() },
  emailOptOut: { findFirst: vi.fn() },
}));
const mocks = vi.hoisted(() => ({
  render: vi.fn(),
  send: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/lib/razorpay.js", () => ({
  razorpay: {},
  toSmallestUnit: (n: number) => Math.round(n * 100),
  currencyExponent: () => 2,
}));
vi.mock("../../src/lib/email.js", () => ({ sendEmail: mocks.send }));
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: async () => false,
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  finishBillingDocument: vi.fn(),
  settleBillingDocuments: vi.fn(),
}));
vi.mock("../../src/services/billing/previewDocuments.service.js", () => ({
  issueReceiptVoucherInTx: vi.fn(),
  issueTaxInvoiceInTx: vi.fn(),
}));
vi.mock("../../src/services/paidPreview.service.js", () => ({
  settlePreviewPageFailures: vi.fn(),
  queuePreviewPages: vi.fn(),
  getPaidPreviewSettings: async () => ({ gstin: null, gstRatePercent: null }),
}));
vi.mock("../../src/services/reminderSettings.service.js", () => ({
  getReminderSettings: async () => ({ windowStartHour: 0, windowEndHour: 24 }),
}));
vi.mock("../../src/services/emailOptOut.service.js", () => ({
  buildUnsubscribeLinks: async () => ({
    stopUrl: "https://stop.test",
    headers: {},
  }),
}));
vi.mock("../../src/services/notification.service.js", () => ({
  renderPreviewReminderEmail: mocks.render,
  renderPreviewInvoiceEmail: vi.fn(),
}));
vi.mock("../../src/services/billOfSupply.service.js", () => ({}));

import { sweepPaidPreviews } from "../../src/services/paidPreviewSweep.service.js";

const DAY = 86_400_000;
const NOW = new Date("2099-07-10T10:00:00Z");

const purchase = (
  ageDays: number,
  validDays: number | null,
  reminderDay = 0
) => ({
  id: "pp1",
  status: "PAID",
  fee: new Prisma.Decimal(49),
  softcoverAdjustment: new Prisma.Decimal(49),
  hardcoverAdjustment: new Prisma.Decimal(150),
  paidAt: new Date(NOW.getTime() - ageDays * DAY),
  expiresAt: new Date(NOW.getTime() + 3 * DAY),
  validDays,
  reminderDay,
  notificationEmail: "buyer@example.test",
  orderSession: {
    id: "s1",
    notificationEmail: null,
    childName: "Aarav",
    filesDeletedAt: null,
    photoDeletedAt: null,
    order: null,
  },
});

/** The first read of the sweep is the open purchases, the second the reminders; every other read is empty. */
function arrange(row: ReturnType<typeof purchase>) {
  db.paidPreview.findMany.mockImplementation(async (args: any) =>
    args?.where?.reminderDay ? [row] : []
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
  db.emailOptOut.findFirst.mockResolvedValue(null);
  mocks.render.mockReturnValue({ subject: "s", html: "h" });
  mocks.send.mockResolvedValue({ messageId: "m" });
});

describe("the reminders of a paid preview", () => {
  it("send day 25 of a 30 day purchase, as before", async () => {
    arrange(purchase(25.2, 30));
    await sweepPaidPreviews(NOW);
    expect(mocks.render).toHaveBeenCalledWith(
      expect.objectContaining({ day: 25, validDays: 30 })
    );
  });

  it("move the last reminder with the days: day 40 of a 45 day purchase, nothing on day 25", async () => {
    arrange(purchase(25.2, 45, 7));
    await sweepPaidPreviews(NOW);
    expect(mocks.render).not.toHaveBeenCalled();

    arrange(purchase(40.2, 45, 7));
    await sweepPaidPreviews(NOW);
    expect(mocks.render).toHaveBeenCalledWith(
      expect.objectContaining({ day: 40, validDays: 45 })
    );
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("send a last reminder before a short offer ends: day 2 of a 7 day purchase", async () => {
    arrange(purchase(2.1, 7, 1));
    await sweepPaidPreviews(NOW);
    expect(mocks.render).toHaveBeenCalledWith(
      expect.objectContaining({ day: 2, validDays: 7 })
    );
  });

  it("use 30 days for a purchase made before the days were saved", async () => {
    arrange(purchase(7.1, null, 1));
    await sweepPaidPreviews(NOW);
    expect(mocks.render).toHaveBeenCalledWith(
      expect.objectContaining({ day: 7, validDays: 30 })
    );
  });

  it("send nothing once every reminder of the purchase has gone", async () => {
    arrange(purchase(26, 30, 25));
    await sweepPaidPreviews(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

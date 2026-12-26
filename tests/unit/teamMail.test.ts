// The team's alert mails, with the database and the mail client mocked: off without addresses, no
// customer details, the daily limit, and one summary per India day from 10 am.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
  order: { findUnique: vi.fn(), count: vi.fn() },
  pageVersion: { count: vi.fn() },
  bookReview: { count: vi.fn() },
  contactEnquiry: { count: vi.fn() },
  systemConfig: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
    deleteMany: vi.fn(),
  },
}));
const settings = vi.hoisted(() => ({
  teamAlertEmails: [] as string[],
  frontendUrl: "https://shop.example.test",
}));
const sendEmail = vi.hoisted(() => vi.fn());
const attention = vi.hoisted(() => vi.fn());
const refundAttention = vi.hoisted(() => vi.fn());
const used = vi.hoisted(() => vi.fn());
const txRaw = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/reminder.service.js", () => ({
  countBudgetUsed: used,
}));
vi.mock("../../src/services/reminderSettings.service.js", () => ({
  getReminderSettings: async () => ({ dailyBudget: 30, reminderReserve: 10 }),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: settings }));
vi.mock("../../src/lib/email.js", () => ({
  sendEmail,
  emailDomain: () => "example.test",
}));
vi.mock("../../src/services/orderAttention.service.js", () => ({
  countOrdersNeedingAttention: attention,
}));
vi.mock("../../src/services/refundAttention.service.js", () => ({
  REFUND_ATTENTION_KEYS: [
    "cancelUnfinished",
    "courierBookingLive",
    "refundMissing",
    "refundWaiting",
    "outsideRefund",
    "disputeOpen",
  ],
  countRefundAttention: refundAttention,
}));

import {
  notifyTeamLowRunpodBalance,
  notifyTeamNewEnquiry,
  notifyTeamRunpodWorkersLow,
  notifyTeamNewOrder,
  sendDailyTeamSummary,
} from "../../src/services/teamMail.service.js";
import { countTeamMail } from "../../src/services/teamMailCount.service.js";

const firstMail = () => sendEmail.mock.calls[0]?.[0];
// 10:30 in India on 20 December.
const MORNING = new Date("2026-12-20T05:00:00Z");

const order = {
  id: "0f0e0d0c-0000-4000-8000-000000000001",
  amount: { toString: () => "799.00" },
  currency: "INR",
  coverType: "HARDCOVER",
  couponCode: null,
  countryCode: "IN",
  paidAfterDeletionAt: null,
  orderSession: { comic: { title: "Space <Hero>" } },
};

beforeEach(() => {
  vi.clearAllMocks();
  settings.teamAlertEmails = ["a@example.test", "b@example.test"];
  sendEmail.mockResolvedValue({ messageId: "m" });
  db.$executeRaw.mockResolvedValue(1);
  // The lock statement is kept apart, so db.$executeRaw counts the counter writes only.
  db.$transaction.mockImplementation(async (run) => {
    let locked = false;
    return run({
      ...db,
      $executeRaw: (...args: unknown[]) => {
        if (locked) return db.$executeRaw(...args);
        locked = true;
        return txRaw(...args);
      },
    });
  });
  used.mockResolvedValue({ reminders: 0, broadcast: 0, team: 0 });
  db.order.findUnique.mockResolvedValue(order);
  db.order.count.mockResolvedValue(0);
  db.contactEnquiry.count.mockResolvedValue(0);
  db.systemConfig.updateMany.mockResolvedValue({ count: 1 });
  db.systemConfig.createMany.mockResolvedValue({ count: 0 });
  db.systemConfig.deleteMany.mockResolvedValue({ count: 0 });
  attention.mockResolvedValue({ stuckOrders: 0 });
  refundAttention.mockResolvedValue({
    cancelUnfinished: 0,
    courierBookingLive: 0,
    refundMissing: 0,
    refundWaiting: 0,
    outsideRefund: 0,
    disputeOpen: 0,
  });
  db.pageVersion.count.mockResolvedValue(0);
  db.bookReview.count.mockResolvedValue(0);
  db.systemConfig.findUnique.mockResolvedValue(null);
});

describe("without team addresses", () => {
  it("sends nothing and reads nothing", async () => {
    settings.teamAlertEmails = [];
    expect(await notifyTeamNewOrder(order.id)).toBe(0);
    expect(await notifyTeamNewEnquiry()).toBe(0);
    expect(await sendDailyTeamSummary(MORNING)).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.order.findUnique).not.toHaveBeenCalled();
    expect(db.systemConfig.updateMany).not.toHaveBeenCalled();
  });
});

describe("new order", () => {
  it("mails each address the order facts, escaped, with no customer fields asked for", async () => {
    expect(await notifyTeamNewOrder(order.id, MORNING)).toBe(2);
    expect(sendEmail.mock.calls.map((c) => c[0].to)).toEqual(
      settings.teamAlertEmails
    );
    const { html, subject } = firstMail();
    expect(subject).toBe("New paid order");
    expect(html).toContain("Space &lt;Hero&gt;");
    expect(html).toContain("INR 799.00");
    expect(html).toContain(
      `https://shop.example.test/admin/orders/${order.id}`
    );
    const selected = JSON.stringify(
      db.order.findUnique.mock.calls[0]?.[0].select
    );
    expect(selected).not.toMatch(/shipping|notificationEmail|childName|user/);
  });

  it("flags an order paid after its files were deleted", async () => {
    db.order.findUnique.mockResolvedValue({
      ...order,
      paidAfterDeletionAt: new Date(),
    });
    await notifyTeamNewOrder(order.id, MORNING);
    expect(firstMail().html).toContain("Action needed");
  });

  it("sends nothing once the daily limit is reached", async () => {
    db.$executeRaw.mockResolvedValue(0);
    expect(await notifyTeamNewOrder(order.id, MORNING)).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("never takes the reminder reserve or passes the daily budget", async () => {
    used.mockResolvedValue({ reminders: 0, broadcast: 19, team: 0 });
    expect(await notifyTeamNewOrder(order.id, MORNING)).toBe(0);
    used.mockResolvedValue({ reminders: 25, broadcast: 0, team: 4 });
    expect(await notifyTeamNewOrder(order.id, MORNING)).toBe(0);
    expect(db.$executeRaw).not.toHaveBeenCalled();
    used.mockResolvedValue({ reminders: 0, broadcast: 18, team: 0 });
    expect(await notifyTeamNewOrder(order.id, MORNING)).toBe(2);
  });

  it("gives up on a send that never answers", async () => {
    vi.useFakeTimers();
    sendEmail.mockReturnValue(new Promise(() => {}));
    const sending = notifyTeamNewOrder(order.id, MORNING);
    await vi.advanceTimersByTimeAsync(2 * 8_000);
    await expect(sending).resolves.toBe(0);
    vi.useRealTimers();
  });

  it("does not throw when the mail service fails", async () => {
    sendEmail.mockRejectedValue(new Error("quota"));
    await expect(notifyTeamNewOrder(order.id, MORNING)).resolves.toBe(0);
  });
});

describe("new enquiry", () => {
  it("says only that there is one", async () => {
    expect(await notifyTeamNewEnquiry(MORNING)).toBe(2);
    expect(firstMail().html).toContain("/admin/contact-enquiries");
    expect(db.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it("stops at its own limit without using the shared one", async () => {
    db.$executeRaw.mockResolvedValueOnce(0);
    expect(await notifyTeamNewEnquiry(MORNING)).toBe(0);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe("daily summary", () => {
  it("waits until 10 am India time, after the quiet hours", async () => {
    expect(await sendDailyTeamSummary(new Date("2026-12-20T04:29:00Z"))).toBe(
      0
    );
    expect(db.systemConfig.updateMany).not.toHaveBeenCalled();
  });

  it("sends the counts once a day", async () => {
    db.order.count.mockResolvedValue(3);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);
    expect(db.systemConfig.updateMany.mock.calls[0]?.[0].data).toEqual({
      value: "2026-12-20",
    });
    expect(firstMail().html).toContain(
      "Paid orders placed yesterday: <strong>3</strong>"
    );
    expect(db.order.count.mock.calls[0]?.[0].where.createdAt).toEqual({
      gte: new Date("2026-12-18T18:30:00Z"),
      lt: new Date("2026-12-19T18:30:00Z"),
    });

    db.systemConfig.updateMany.mockResolvedValue({ count: 0 });
    sendEmail.mockClear();
    expect(await sendDailyTeamSummary(MORNING)).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("reports the refund counts and the pages that failed in the last day", async () => {
    refundAttention.mockResolvedValue({
      cancelUnfinished: 1,
      courierBookingLive: 0,
      refundMissing: 2,
      refundWaiting: 0,
      outsideRefund: 0,
      disputeOpen: 3,
    });
    db.pageVersion.count.mockResolvedValue(4);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);
    const { html } = firstMail();
    expect(html).toContain("Cancellations not finished: <strong>1</strong>");
    expect(html).toContain("Refunds that did not go through: <strong>2</strong>");
    expect(html).toContain("Open payment disputes: <strong>3</strong>");
    expect(html).toContain(
      "Pages that failed in the last 24 hours: <strong>4</strong>"
    );
    expect(db.pageVersion.count.mock.calls[0]?.[0].where).toEqual({
      status: "FAILED",
      updatedAt: { gte: new Date("2026-12-19T05:00:00Z") },
    });
  });

  it("a day with only a failed page is still reported", async () => {
    db.pageVersion.count.mockResolvedValue(1);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);
  });

  it("reports the book reviews waiting for approval, and a day with only those is still reported", async () => {
    db.bookReview.count.mockResolvedValue(5);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);
    expect(firstMail().html).toContain(
      "Book reviews waiting for approval: <strong>5</strong>"
    );
    expect(db.bookReview.count).toHaveBeenCalledWith({
      where: { status: "PENDING" },
    });
  });

  it("reports the orders paid with the new billing on and billed the old way, only when there are some", async () => {
    db.systemConfig.findUnique.mockResolvedValue({
      value: "on",
      updatedAt: new Date("2026-12-20T00:00:00Z"),
    });
    db.$queryRaw.mockResolvedValue([{ count: 2 }]);
    db.bookReview.count.mockResolvedValue(1);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);
    expect(firstMail().html).toContain(
      "Orders paid with the new billing on but billed the old way: <strong>2</strong>"
    );

    sendEmail.mockClear();
    db.systemConfig.findUnique.mockResolvedValue({
      value: "on",
      updatedAt: new Date("2026-12-20T00:00:00Z"),
    });
    db.$queryRaw.mockResolvedValue([{ count: 0 }]);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);
    expect(firstMail().html).not.toContain("billed the old way");
  });

  it("a day with only such an order is still reported, and a failed count never stops the summary", async () => {
    db.systemConfig.findUnique.mockResolvedValue({
      value: "on",
      updatedAt: new Date("2026-12-20T00:00:00Z"),
    });
    db.$queryRaw.mockResolvedValue([{ count: 1 }]);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);

    sendEmail.mockClear();
    db.$queryRaw.mockRejectedValue(new Error("database"));
    db.bookReview.count.mockResolvedValue(1);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);
    expect(firstMail().html).not.toContain("billed the old way");
  });

  it("the first ever day is claimed by creating the row", async () => {
    db.systemConfig.updateMany.mockResolvedValue({ count: 0 });
    db.systemConfig.createMany.mockResolvedValue({ count: 1 });
    db.contactEnquiry.count.mockResolvedValue(1);
    expect(await sendDailyTeamSummary(MORNING)).toBe(2);
  });

  it("sends nothing when there is nothing to report", async () => {
    expect(await sendDailyTeamSummary(MORNING)).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("gives the day back when the counting fails", async () => {
    attention.mockRejectedValue(new Error("database"));
    await expect(sendDailyTeamSummary(MORNING)).rejects.toThrow("database");
    expect(db.systemConfig.deleteMany).toHaveBeenLastCalledWith({
      where: { key: "team_summary_sent_on" },
    });
  });
});

describe("low image generation balance", () => {
  it("mails each address the balance in plain words, and the spend when known", async () => {
    expect(await notifyTeamLowRunpodBalance(4.2, 1.5, MORNING)).toBe(2);
    const { html, subject } = firstMail();
    expect(subject).toBe(
      "The image generation balance is $4.20. Please top up so previews and books keep working."
    );
    expect(html).toContain("Balance: <strong>$4.20</strong>");
    expect(html).toContain("Spent since yesterday: <strong>$1.50</strong>");
  });

  it("leaves the spend out when it is not known", async () => {
    await notifyTeamLowRunpodBalance(4.2, null, MORNING);
    expect(firstMail().html).not.toContain("Spent since yesterday");
  });

  it("sends nothing without team addresses or past the daily limit", async () => {
    db.$executeRaw.mockResolvedValue(0);
    expect(await notifyTeamLowRunpodBalance(4.2, null, MORNING)).toBe(0);
    settings.teamAlertEmails = [];
    expect(await notifyTeamLowRunpodBalance(4.2, null, MORNING)).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe("image generation max workers lowered", () => {
  it("mails each address both numbers in plain words", async () => {
    expect(await notifyTeamRunpodWorkersLow(2, 7, MORNING)).toBe(2);
    const { html, subject } = firstMail();
    expect(subject).toBe(
      "The image generation service allows only 2 workers at once (expected 7). Please raise max workers on the endpoint so pages are made quickly."
    );
    expect(html).toContain("Max workers now: <strong>2</strong>");
    expect(html).toContain("Expected: <strong>7</strong>");
  });

  it("says no pages can be made when no workers are allowed", async () => {
    await notifyTeamRunpodWorkersLow(0, 7, MORNING);
    expect(firstMail().subject).toBe(
      "The image generation service allows no workers (expected 7), so no pages can be made. Please raise max workers on the endpoint."
    );
  });

  it("sends nothing without team addresses", async () => {
    settings.teamAlertEmails = [];
    expect(await notifyTeamRunpodWorkersLow(2, 7, MORNING)).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe("urgent low balance mail", () => {
  const lastArg = (call: unknown[] | undefined) => call?.[call.length - 1];

  it("may go over the daily cap by two sends, an order mail may not", async () => {
    await notifyTeamNewOrder(order.id, MORNING);
    expect(lastArg(db.$executeRaw.mock.calls[0])).toBe(10);
    db.$executeRaw.mockClear();
    await notifyTeamLowRunpodBalance(4.2, null, MORNING);
    // Two addresses, so two sends above the cap are four mails.
    expect(lastArg(db.$executeRaw.mock.calls[0])).toBe(14);
  });

  it("may use what is left above an email budget that is used up, an order mail may not", async () => {
    // 30 a day, 10 kept for reminders, 20 used by the team: nothing is spare.
    used.mockResolvedValue({ reminders: 0, broadcast: 0, team: 20 });
    expect(await notifyTeamNewOrder(order.id, MORNING)).toBe(0);
    expect(await notifyTeamLowRunpodBalance(4.2, null, MORNING)).toBe(2);
  });
});

describe("count used by the email budget", () => {
  it("reads today's row, or zero", async () => {
    db.systemConfig.findUnique.mockResolvedValueOnce({ value: "7" });
    const dayStart = new Date("2026-12-19T18:30:00Z");
    expect(await countTeamMail(db as never, dayStart)).toBe(7);
    expect(db.systemConfig.findUnique.mock.calls[0]?.[0].where.key).toBe(
      "team_mail_count:2026-12-20"
    );
    db.systemConfig.findUnique.mockResolvedValueOnce(null);
    expect(await countTeamMail(db as never, dayStart)).toBe(0);
  });
});

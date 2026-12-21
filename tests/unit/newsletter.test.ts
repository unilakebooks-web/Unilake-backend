// The newsletter signup, with the database and the mail client mocked: always the same answer, no mail to a
// confirmed or fake address, a mail at most every 10 minutes, a daily limit, and consent only after the confirm.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
  newsletterSubscriber: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  emailOptOut: { deleteMany: vi.fn(), findUnique: vi.fn() },
  systemConfig: { deleteMany: vi.fn() },
}));
const sendEmail = vi.hoisted(() => vi.fn());
const used = vi.hoisted(() => vi.fn());
const confirmedToday = vi.hoisted(() => vi.fn());
const booked = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "https://shop.example.test" },
}));
vi.mock("../../src/lib/email.js", () => ({ sendEmail }));
vi.mock("../../src/services/reminder.service.js", () => ({
  countBudgetUsed: used,
  withSendTimeout: <T>(p: Promise<T>) => p,
}));
vi.mock("../../src/services/newsletterMailCount.service.js", () => ({
  countConfirmationMail: confirmedToday,
  reserveConfirmationMail: booked,
}));
vi.mock("../../src/services/reminderSettings.service.js", () => ({
  getReminderSettings: async () => ({ dailyBudget: 30, reminderReserve: 10 }),
}));

import {
  confirmSubscription,
  describeConfirmation,
  hashConfirmToken,
  sendMissingConfirmations,
  subscribeToNewsletter,
  sweepNewsletterSignups,
} from "../../src/services/newsletter.service.js";

const NOW = new Date("2026-12-21T06:00:00Z");
const TODAY = "2026-12-21";
const input = { email: "maya@example.com", sourcePage: "home-footer" } as never;
const GOOD = "A".repeat(32);
const created = (over = {}) => ({
  id: "s1",
  email: "maya@example.com",
  firstName: null,
  status: "PENDING",
  confirmSentAt: null,
  confirmMailDay: null,
  confirmMailCount: 0,
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  db.newsletterSubscriber.findUnique.mockResolvedValue(null);
  db.newsletterSubscriber.create.mockResolvedValue(created());
  db.newsletterSubscriber.update.mockResolvedValue(created());
  db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn(db)
  );
  db.$executeRaw.mockResolvedValue(1);
  db.newsletterSubscriber.updateMany.mockResolvedValue({ count: 1 });
  db.emailOptOut.findUnique.mockResolvedValue(null);
  confirmedToday.mockResolvedValue(0);
  used.mockResolvedValue({ reminders: 0, broadcast: 0, team: 0 }); // 20 spare of 30
  sendEmail.mockResolvedValue({ messageId: "m1" });
});

const sentToken = () =>
  decodeURIComponent(
    /t=([^"\s&]+)/.exec(sendEmail.mock.calls[0]![0].text)![1]!
  );

describe("subscribeToNewsletter", () => {
  it("stores the signup first, mails the confirm link, and only then stores the hash of its token", async () => {
    await subscribeToNewsletter(
      { ...(input as object), firstName: "Asha", ageBand: "3-5" } as never,
      NOW
    );
    expect(db.newsletterSubscriber.create.mock.calls[0]![0].data).toMatchObject(
      {
        email: "maya@example.com",
        firstName: "Asha",
        ageBand: "3-5",
        sourcePage: "home-footer",
        wordingVersion: "newsletter-v1",
        confirmExpiresAt: new Date("2026-12-28T06:00:00Z"),
      }
    );
    expect(
      db.newsletterSubscriber.create.mock.calls[0]![0].data.confirmTokenHash
    ).toBeUndefined();
    const mail = sendEmail.mock.calls[0]![0];
    expect(mail.to).toBe("maya@example.com");
    // The try is written down first, then the mail goes, then the link is stored.
    const tried = db.newsletterSubscriber.updateMany.mock.calls[0]![0];
    expect(tried.data).toEqual({
      confirmMailDay: TODAY,
      confirmMailCount: 1,
      confirmSentAt: NOW,
    });
    const stored = db.newsletterSubscriber.updateMany.mock.calls[1]![0];
    expect(stored.data.confirmTokenHash).toBe(hashConfirmToken(sentToken()));
    expect(stored.where).toMatchObject({
      confirmMailDay: TODAY,
      confirmMailCount: 1,
    });
    expect(
      db.newsletterSubscriber.updateMany.mock.invocationCallOrder[0]
    ).toBeLessThan(sendEmail.mock.invocationCallOrder[0]!);
    expect(JSON.stringify(db.newsletterSubscriber)).not.toContain(sentToken());
  });

  it("books the mail in the day's budget under the shared lock", async () => {
    await subscribeToNewsletter(input, NOW);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1); // the lock
    expect(booked).toHaveBeenCalledTimes(1); // then the count
  });

  it("with no spare budget the signup is kept pending without a mail, and the answer is the same", async () => {
    used.mockResolvedValue({ reminders: 0, broadcast: 0, team: 20 }); // budget 30, reserve 10, 20 used
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    expect(db.newsletterSubscriber.create).toHaveBeenCalledTimes(1);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.newsletterSubscriber.updateMany).not.toHaveBeenCalled();
    expect(booked).not.toHaveBeenCalled(); // nothing booked
  });

  it("reminders may use their reserve: spare is budget minus the larger of reserve and reminders used", async () => {
    used.mockResolvedValue({ reminders: 25, broadcast: 0, team: 0 }); // 30 - 25 = 5 spare
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    used.mockResolvedValue({ reminders: 25, broadcast: 3, team: 2 }); // 0 spare
    sendEmail.mockClear();
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("a failed send keeps the signup without a link, counts as a try, and answers normally", async () => {
    sendEmail.mockRejectedValue(new Error("refused"));
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    expect(db.newsletterSubscriber.updateMany).toHaveBeenCalledTimes(1); // the try only, never a link
    const call = db.newsletterSubscriber.updateMany.mock.calls[0]![0];
    expect(call.data.confirmMailCount).toBe(1);
    expect(call.data.confirmTokenHash).toBeUndefined();
  });

  it("sends with an idempotency key that names the try", async () => {
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail.mock.calls[0]![0].idempotencyKey).toBe(
      `nl-confirm:s1:${TODAY}:1`
    );
  });

  it("when another instance took the try (guarded update matched nothing) nothing is sent and no link is written", async () => {
    db.newsletterSubscriber.updateMany.mockResolvedValue({ count: 0 });
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.newsletterSubscriber.updateMany).toHaveBeenCalledTimes(1);
    expect(
      db.newsletterSubscriber.updateMany.mock.calls[0]![0].where
    ).toMatchObject({
      id: "s1",
      confirmMailDay: null,
      confirmMailCount: 0,
    });
  });

  it("a database error after the send is swallowed: the try was already recorded, so nothing is sent again", async () => {
    db.newsletterSubscriber.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("blip"));
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("limits confirmation mails to a share of what is left after the reminder reserve", async () => {
    // budget 30, reserve 10: pool 20, 30 percent = 6 a day
    confirmedToday.mockResolvedValue(5);
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    sendEmail.mockClear();
    confirmedToday.mockResolvedValue(6);
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.newsletterSubscriber.create).toHaveBeenCalled(); // still stored
  });

  it("never mails a confirmation to a hard-bounced or complaining address, and stores nothing new", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({ status: "SUPPRESSED" })
    );
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.newsletterSubscriber.update).not.toHaveBeenCalled();
    db.newsletterSubscriber.findUnique.mockResolvedValue(null);
    db.emailOptOut.findUnique.mockResolvedValue({ reason: "HARD_BOUNCE" });
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.newsletterSubscriber.create).not.toHaveBeenCalled();
  });

  it("lets an address that unsubscribed sign up again, still rate limited", async () => {
    db.emailOptOut.findUnique.mockResolvedValue({ reason: null });
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({ status: "UNSUBSCRIBED" })
    );
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    sendEmail.mockClear();
    db.newsletterSubscriber.update.mockResolvedValue(
      created({
        status: "UNSUBSCRIBED",
        confirmMailDay: TODAY,
        confirmMailCount: 3,
      })
    );
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("drops an expired link that was not swept yet, so it cannot be used again", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({
        confirmTokenHash: "old",
        confirmExpiresAt: new Date(NOW.getTime() - 1000),
      })
    );
    await subscribeToNewsletter(input, NOW);
    expect(
      db.newsletterSubscriber.update.mock.calls[0]![0].data.confirmTokenHash
    ).toBeNull();
  });

  it("does nothing for a confirmed address or a made-up local address", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue({
      status: "CONFIRMED",
    });
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    await expect(
      subscribeToNewsletter(
        { email: "x@facebook.local", sourcePage: "p" } as never,
        NOW
      )
    ).resolves.toBeUndefined();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.newsletterSubscriber.create).not.toHaveBeenCalled();
  });

  it("keeps a valid pending link and the stored details when the same address signs up again; no new link until a mail has gone", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({
        confirmTokenHash: "oldhash",
        confirmExpiresAt: new Date(NOW.getTime() + 86_400_000),
        confirmSentAt: new Date(NOW.getTime() - 30 * 60_000),
      })
    );
    await subscribeToNewsletter(
      {
        email: "maya@example.com",
        sourcePage: "other-page",
        firstName: "Other",
      } as never,
      NOW
    );
    expect(db.newsletterSubscriber.update).not.toHaveBeenCalled();
    // A new mail may go (30 minutes since the last): the old hash is replaced only by this successful send.
    expect(sendEmail).toHaveBeenCalledTimes(1);
    sendEmail.mockClear();
    db.newsletterSubscriber.updateMany.mockClear();
    sendEmail.mockRejectedValue(new Error("down"));
    await subscribeToNewsletter(input, NOW);
    expect(
      db.newsletterSubscriber.updateMany.mock.calls[0]![0].data.confirmTokenHash
    ).toBeUndefined();
  });

  it("takes the new details when the row holds no valid link (expired or never mailed)", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({ confirmTokenHash: null, confirmExpiresAt: null })
    );
    await subscribeToNewsletter(
      { ...(input as object), sourcePage: "blog", firstName: "Asha" } as never,
      NOW
    );
    expect(db.newsletterSubscriber.update.mock.calls[0]![0].data).toMatchObject(
      { sourcePage: "blog", firstName: "Asha" }
    );
    expect(
      db.newsletterSubscriber.update.mock.calls[0]![0].data.status
    ).toBeUndefined();
  });

  it("sends at most one mail every 10 minutes and 3 a day to one address", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({
        confirmTokenHash: "h",
        confirmExpiresAt: new Date(NOW.getTime() + 1e9),
        confirmSentAt: new Date(NOW.getTime() - 60_000),
      })
    );
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).not.toHaveBeenCalled();
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({
        confirmTokenHash: "h",
        confirmExpiresAt: new Date(NOW.getTime() + 1e9),
        confirmSentAt: new Date(NOW.getTime() - 3 * 3600_000),
        confirmMailDay: TODAY,
        confirmMailCount: 3,
      })
    );
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled(); // refused before the budget is touched
    // the next day the count starts again
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({
        confirmTokenHash: "h",
        confirmExpiresAt: new Date(NOW.getTime() + 1e9),
        confirmSentAt: new Date(NOW.getTime() - 20 * 3600_000),
        confirmMailDay: "2026-12-20",
        confirmMailCount: 3,
      })
    );
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(
      db.newsletterSubscriber.updateMany.mock.calls[0]![0].data.confirmMailCount
    ).toBe(1);
  });

  it("an address that fails keeps counting tries, so it stops after 3 and does not use the budget again and again", async () => {
    sendEmail.mockRejectedValue(new Error("bad address"));
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      created({ confirmMailDay: TODAY, confirmMailCount: 2 })
    );
    db.newsletterSubscriber.update.mockResolvedValue(
      created({ confirmMailDay: TODAY, confirmMailCount: 2 })
    );
    await subscribeToNewsletter(input, NOW);
    expect(
      db.newsletterSubscriber.updateMany.mock.calls[0]![0].data.confirmMailCount
    ).toBe(3);
    db.newsletterSubscriber.update.mockResolvedValue(
      created({ confirmMailDay: TODAY, confirmMailCount: 3 })
    );
    sendEmail.mockClear();
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe("sendMissingConfirmations", () => {
  it("mails signups without a link, oldest first, and asks only for those still within their 7 days", async () => {
    db.newsletterSubscriber.findMany.mockResolvedValue([
      created({ id: "a", email: "a@example.com" }),
      created({ id: "b", email: "b@example.com" }),
    ]);
    expect(await sendMissingConfirmations(NOW)).toBe(2);
    const q = db.newsletterSubscriber.findMany.mock.calls[0]![0];
    expect(q.where).toEqual({
      status: { notIn: ["CONFIRMED", "SUPPRESSED"] },
      confirmTokenHash: null,
      confirmExpiresAt: { gt: NOW },
    });
    expect(q.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(sendEmail.mock.calls.map((c) => c[0].to)).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
  });

  it("stops at the first run without spare budget", async () => {
    used.mockResolvedValue({ reminders: 0, broadcast: 0, team: 20 });
    db.newsletterSubscriber.findMany.mockResolvedValue([
      created({ id: "a" }),
      created({ id: "b" }),
    ]);
    expect(await sendMissingConfirmations(NOW)).toBe(0);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("never asks for a suppressed address, and refuses one handed to it", async () => {
    db.newsletterSubscriber.findMany.mockResolvedValue([]);
    await sendMissingConfirmations(NOW);
    expect(
      db.newsletterSubscriber.findMany.mock.calls[0]![0].where.status
    ).toEqual({
      notIn: ["CONFIRMED", "SUPPRESSED"],
    });
    db.newsletterSubscriber.findMany.mockResolvedValue([
      created({ status: "SUPPRESSED" }),
    ]);
    await sendMissingConfirmations(NOW);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("stops starting new sends when its own time budget is used up", async () => {
    db.newsletterSubscriber.findMany.mockResolvedValue([
      created({ id: "a" }),
      created({ id: "b" }),
    ]);
    expect(await sendMissingConfirmations(NOW, -1)).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("goes on past an address that cannot be mailed", async () => {
    sendEmail.mockRejectedValueOnce(new Error("refused"));
    db.newsletterSubscriber.findMany.mockResolvedValue([
      created({ id: "a" }),
      created({ id: "b", email: "b@example.com" }),
    ]);
    expect(await sendMissingConfirmations(NOW)).toBe(1);
  });
});

describe("confirm link", () => {
  const row = (over = {}) => ({
    id: "s1",
    email: "maya@example.com",
    status: "PENDING",
    confirmExpiresAt: new Date(NOW.getTime() + 86_400_000),
    ...over,
  });

  it("describes without changing anything", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(row());
    expect(await describeConfirmation(GOOD, NOW)).toEqual({ state: "READY" });
    expect(db.newsletterSubscriber.findUnique.mock.calls[0]![0].where).toEqual({
      confirmTokenHash: hashConfirmToken(GOOD),
    });
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      row({ status: "CONFIRMED" })
    );
    expect(await describeConfirmation(GOOD, NOW)).toEqual({
      state: "ALREADY_CONFIRMED",
    });
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      row({ confirmExpiresAt: new Date(NOW.getTime() - 1) })
    );
    expect(await describeConfirmation(GOOD, NOW)).toEqual({ state: "EXPIRED" });
    db.newsletterSubscriber.findUnique.mockResolvedValue(null);
    expect(await describeConfirmation(GOOD, NOW)).toEqual({
      state: "NOT_FOUND",
    });
    expect(await describeConfirmation("short", NOW)).toEqual({
      state: "NOT_FOUND",
    });
    expect(db.newsletterSubscriber.updateMany).not.toHaveBeenCalled();
  });

  it("deletes the opt-out only when the guarded update matched exactly one row", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(row());
    db.newsletterSubscriber.updateMany.mockResolvedValue({ count: 0 });
    await expect(confirmSubscription(GOOD, NOW)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(db.emailOptOut.deleteMany).not.toHaveBeenCalled();
  });

  it("confirming records the consent time, clears an earlier opt-out and is guarded on status and expiry", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(row());
    db.newsletterSubscriber.updateMany.mockResolvedValue({ count: 1 });
    expect(await confirmSubscription(GOOD, NOW)).toEqual({ confirmed: true });
    const call = db.newsletterSubscriber.updateMany.mock.calls[0]![0];
    expect(call.where).toEqual({
      id: "s1",
      status: { not: "CONFIRMED" },
      confirmExpiresAt: { gt: NOW },
    });
    expect(call.data).toMatchObject({
      status: "CONFIRMED",
      consentedAt: NOW,
      suppressionReason: null,
    });
    expect(db.emailOptOut.deleteMany).toHaveBeenCalledWith({
      where: { email: "maya@example.com" },
    });
  });

  it("repeating is harmless, and an expired or unknown link is a 404", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      row({ status: "CONFIRMED" })
    );
    expect(await confirmSubscription(GOOD, NOW)).toEqual({ confirmed: true });
    expect(db.newsletterSubscriber.updateMany).not.toHaveBeenCalled();
    db.newsletterSubscriber.findUnique.mockResolvedValue(
      row({ confirmExpiresAt: new Date(NOW.getTime() - 1) })
    );
    await expect(confirmSubscription(GOOD, NOW)).rejects.toMatchObject({
      statusCode: 404,
    });
    db.newsletterSubscriber.findUnique.mockResolvedValue(null);
    await expect(confirmSubscription(GOOD, NOW)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(confirmSubscription("x", NOW)).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe("sweepNewsletterSignups", () => {
  it("deletes only unconfirmed signups past their expiry, drops old links, and clears old day counters", async () => {
    db.newsletterSubscriber.deleteMany.mockResolvedValue({ count: 3 });
    expect(await sweepNewsletterSignups(NOW)).toBe(3);
    expect(db.newsletterSubscriber.deleteMany).toHaveBeenCalledWith({
      where: { status: "PENDING", confirmExpiresAt: { lt: NOW } },
    });
    expect(db.newsletterSubscriber.updateMany.mock.calls[0]![0].data).toEqual({
      confirmTokenHash: null,
      confirmExpiresAt: null,
    });
    expect(
      db.systemConfig.deleteMany.mock.calls[0]![0].where.key.startsWith
    ).toBe("newsletter_confirm_count:");
  });
});

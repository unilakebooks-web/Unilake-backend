// The newsletter signup, with the database and the mail client mocked: always the same answer, no mail to a
// confirmed or fake address, a mail at most every 10 minutes, a daily limit, and consent only after the confirm.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  newsletterSubscriber: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  emailOptOut: { deleteMany: vi.fn() },
  systemConfig: { deleteMany: vi.fn() },
}));
const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "https://shop.example.test" },
}));
vi.mock("../../src/lib/email.js", () => ({ sendEmail }));

import {
  confirmSubscription,
  describeConfirmation,
  hashConfirmToken,
  subscribeToNewsletter,
  sweepNewsletterSignups,
} from "../../src/services/newsletter.service.js";

const NOW = new Date("2026-12-21T06:00:00Z");
const input = { email: "maya@example.com", sourcePage: "home-footer" } as never;
const GOOD = "A".repeat(32);

beforeEach(() => {
  vi.resetAllMocks();
  db.newsletterSubscriber.findUnique.mockResolvedValue(null);
  db.$executeRaw.mockResolvedValue(1);
  sendEmail.mockResolvedValue({ messageId: "m1" });
});

describe("subscribeToNewsletter", () => {
  it("stores a pending signup with the wording version and a hashed token, and mails the confirm link", async () => {
    await subscribeToNewsletter(
      { ...(input as object), firstName: "Asha", ageBand: "3-5" } as never,
      NOW
    );
    const call = db.newsletterSubscriber.upsert.mock.calls[0]![0];
    expect(call.create).toMatchObject({
      email: "maya@example.com",
      firstName: "Asha",
      ageBand: "3-5",
      sourcePage: "home-footer",
      wordingVersion: "newsletter-v1",
    });
    expect(call.create.status).toBeUndefined(); // the column default (PENDING) applies
    expect(call.create.confirmExpiresAt).toEqual(
      new Date("2026-12-28T06:00:00Z")
    );
    const mail = sendEmail.mock.calls[0]![0];
    expect(mail.to).toBe("maya@example.com");
    const token = decodeURIComponent(/t=([^"\s&]+)/.exec(mail.text)![1]!);
    expect(call.create.confirmTokenHash).toBe(hashConfirmToken(token));
    expect(JSON.stringify(call)).not.toContain(token);
    expect(mail.html).toContain("Hi Asha,");
  });

  it("does nothing for a confirmed address, a made-up local address, or one mailed a moment ago, and says nothing different", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue({
      status: "CONFIRMED",
      confirmSentAt: null,
    });
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    await expect(
      subscribeToNewsletter(
        { email: "x@facebook.local", sourcePage: "p" } as never,
        NOW
      )
    ).resolves.toBeUndefined();
    db.newsletterSubscriber.findUnique.mockResolvedValue({
      status: "PENDING",
      confirmSentAt: new Date(NOW.getTime() - 60_000),
    });
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.newsletterSubscriber.upsert).not.toHaveBeenCalled();
  });

  it("sends a new link after the gap, and keeps an unsubscribed or suppressed status until the confirmation", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue({
      status: "SUPPRESSED",
      confirmSentAt: new Date(NOW.getTime() - 11 * 60_000),
    });
    await subscribeToNewsletter(input, NOW);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(
      db.newsletterSubscriber.upsert.mock.calls[0]![0].update.status
    ).toBeUndefined();
  });

  it("keeps the signup but sends no mail once today's confirmation limit is reached", async () => {
    db.$executeRaw.mockResolvedValue(0);
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    expect(db.newsletterSubscriber.upsert).toHaveBeenCalledTimes(1);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.newsletterSubscriber.updateMany).not.toHaveBeenCalled();
  });

  it("answers normally when the mail fails (the development guard, the provider), and does not mark it sent", async () => {
    sendEmail.mockRejectedValue(new Error("refused"));
    await expect(subscribeToNewsletter(input, NOW)).resolves.toBeUndefined();
    expect(db.newsletterSubscriber.updateMany).not.toHaveBeenCalled();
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

  it("confirming records the consent time, clears an earlier opt-out and is guarded on status and expiry", async () => {
    db.newsletterSubscriber.findUnique.mockResolvedValue(row());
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

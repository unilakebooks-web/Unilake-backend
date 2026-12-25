import { describe, it, expect, vi, beforeEach } from "vitest";

const S1 = "11111111-1111-4111-8111-111111111111";
const db = vi.hoisted(() => ({
  sessions: vi.fn(),
  queryRaw: vi.fn(),
  sign: vi.fn(),
  extras: vi.fn(),
}));

vi.mock("../../src/config/env.js", () => ({
  config: {
    r2: { publicUrlBase: "https://media.example.test" },
    razorpay: { razorpayKeyId: "rzp_test_fake", razorpayKeySecret: "fake" },
  },
}));
vi.mock("../../src/lib/r2.js", () => ({ getSignedDownloadUrl: db.sign }));
// Reached through the refund helpers; nothing here sends mail.
vi.mock("../../src/lib/email.js", () => ({}));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    paidPreview: { findMany: vi.fn(async () => []) },
    orderSession: { findMany: db.sessions },
    extraPaymentRefund: { findMany: db.extras },
    marketingConsent: { findUnique: vi.fn(async () => null) },
    user: {
      findUnique: vi.fn(async () => ({
        name: "Parent",
        email: "p@example.com",
        createdAt: new Date(0),
        accounts: [{ providerId: "google" }],
      })),
    },
    savedAddress: { findMany: vi.fn(async () => []) },
    couponRedemption: { findMany: vi.fn(async () => []) },
    emailOptOut: { findMany: vi.fn(async () => []) },
    newsletterSubscriber: { findMany: vi.fn(async () => []) },
    reminderSend: { findMany: vi.fn(async () => []) },
    contactEnquiry: { findMany: vi.fn(async () => []) },
    bookReview: {
      findMany: vi.fn(async () => [
        {
          rating: 5,
          text: "We love it",
          displayName: "Priya",
          status: "PUBLISHED",
          createdAt: new Date(0),
          comic: { title: "Pirate Island" },
        },
      ]),
    },
    $queryRaw: db.queryRaw,
  },
}));

import { buildDataExport } from "../../src/services/dataExport.service.js";

const session = (over: Record<string, unknown> = {}) => ({
  id: S1,
  childName: "Kid",
  photoDeletedAt: null,
  rawPhotoUrls: [
    `sessions/${S1}/photo-1.jpg`,
    "sessions/someone-else/photo-1.jpg",
  ],
  comic: { title: "Book" },
  pageVersions: [{ displayImageUrl: "d", finalImageUrl: null }],
  order: {
    id: "order-1",
    amount: { toString: () => "499.00" },
    listAmount: null,
    discountAmount: { toString: () => "0.00" },
    webhookEvents: [
      { eventType: "payment.captured", processedAt: new Date(0) },
    ],
  },
  ...over,
});

// The first call finds the person's sessions, the second reads them in full.
const answer = (row: unknown) =>
  db.sessions
    .mockReset()
    .mockResolvedValueOnce([{ id: S1 }])
    .mockResolvedValueOnce([row]);

beforeEach(() => {
  db.sign.mockReset().mockResolvedValue("signed");
  db.queryRaw.mockReset().mockResolvedValue([]);
  db.extras.mockReset().mockResolvedValue([]);
  answer(session());
});

const subject = {
  userId: "user-1",
  email: "p@example.com",
  emailConfirmed: false,
};

describe("buildDataExport", () => {
  it("signs only photos in the book's own folder, for 15 minutes", async () => {
    const now = new Date("2027-01-10T10:00:00Z");
    const out = await buildDataExport(subject, now);
    expect(db.sign).toHaveBeenCalledTimes(1);
    expect(db.sign).toHaveBeenCalledWith(`sessions/${S1}/photo-1.jpg`, 900);
    expect(out.photoLinksExpireAt).toBe("2027-01-10T10:15:00.000Z");
    expect(out.books[0]!.photoLinks).toEqual(["signed"]);
  });

  it("gives amounts as strings and payment messages as type and time", async () => {
    const out = await buildDataExport(subject);
    expect(out.books[0]!.order).toMatchObject({
      amount: "499.00",
      listAmount: null,
      paymentAndCourierEvents: [
        { eventType: "payment.captured", processedAt: new Date(0) },
      ],
    });
    expect(out.account).toMatchObject({ signInMethods: ["google"] });
    expect(JSON.stringify(out)).not.toContain("rawPhotoUrls");
    expect(out.contactMessagesIncluded).toBe(false);
  });

  it("includes the person's book reviews with their first name, and no ids", async () => {
    const out = await buildDataExport(subject);
    expect(out.bookReviews).toEqual([
      {
        book: "Pirate Island",
        rating: 5,
        text: "We love it",
        displayName: "Priya",
        status: "PUBLISHED",
        createdAt: new Date(0),
      },
    ]);
  });

  it("lists the refunds of replaced payments of the person's own orders", async () => {
    const createdAt = new Date("2027-01-05T10:00:00Z");
    db.extras.mockResolvedValue([
      {
        orderId: "order-1",
        razorpayPaymentId: "pay_old",
        amount: 79900,
        currency: "INR",
        status: "PROCESSED",
        createdAt,
        notifiedAt: createdAt,
        closedAt: null,
      },
    ]);
    const out = await buildDataExport(subject);
    expect(out.books[0]!.order!.replacedPaymentRefunds).toEqual([
      {
        razorpayPaymentId: "pay_old",
        amount: "799",
        currency: "INR",
        status: "PROCESSED",
        createdAt,
        notifiedAt: createdAt,
        closedAt: null,
      },
    ]);
    const asked = db.extras.mock.calls[0]![0];
    expect(asked.where).toEqual({ orderId: { in: ["order-1"] } });
    expect(Object.keys(asked.select)).not.toContain("failureReason");
    expect(Object.keys(asked.select)).not.toContain("closedById");
  });

  it("signs nothing once the photo is deleted", async () => {
    answer(session({ photoDeletedAt: new Date() }));
    await buildDataExport(subject);
    expect(db.sign).not.toHaveBeenCalled();
  });

  it("asks only for the caller's sessions", async () => {
    await buildDataExport(subject);
    expect(db.sessions.mock.calls[0]![0].where).toEqual({ userId: "user-1" });
    expect(db.queryRaw).not.toHaveBeenCalled();
  });
});

describe("what the copy leaves out", () => {
  it("lists no page images once the files are deleted", async () => {
    answer(session({ filesDeletedAt: new Date() }));
    const out = await buildDataExport(subject);
    expect(out.books[0]!.pageImages).toEqual([]);
  });

  it("reads nothing by address alone while the address is not verified", async () => {
    const out = await buildDataExport(subject);
    expect(out.notCovered.length).toBeGreaterThan(0);
    const { prisma } = await import("../../src/lib/prisma.js");
    expect((prisma as any).emailOptOut.findMany.mock.lastCall[0].where).toEqual(
      { email: { in: [] } }
    );
    expect(
      (prisma as any).newsletterSubscriber.findMany.mock.lastCall[0].where
    ).toEqual({ email: { in: [] } });
  });

  it("lists the newsletter signup of a verified address: status, consent time, source and wording version, no token", async () => {
    const { prisma } = await import("../../src/lib/prisma.js");
    const signup = {
      email: "p@example.com",
      status: "CONFIRMED",
      consentedAt: new Date(5),
      sourcePage: "blog",
      wordingVersion: "newsletter-v1",
      firstName: null,
      ageBand: "3-5",
      createdAt: new Date(1),
    };
    (prisma as any).newsletterSubscriber.findMany.mockResolvedValueOnce([signup]);
    const out = await buildDataExport({ ...subject, emailConfirmed: true });
    expect(out.newsletterSignups).toEqual([signup]);
    const call = (prisma as any).newsletterSubscriber.findMany.mock.lastCall[0];
    expect(call.where).toEqual({ email: { in: ["p@example.com"] } });
    expect(Object.keys(call.select)).not.toContain("confirmTokenHash");
  });
});

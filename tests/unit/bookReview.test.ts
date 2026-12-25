// Book reviews by buyers, with the database mocked: the review link (a hash is stored, 60 days, one use), what a
// bad link answers, saving a review, the minimum stars when reading, the name shown, the admin rules, the request
// rules, and the review request email.
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  bookReviewLink: { create: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
  bookReview: {
    create: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    aggregate: vi.fn(),
    count: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  $transaction: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/email.js", () => ({ sendEmail: vi.fn() }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "https://shop.example.test" },
}));

import { Prisma } from "../../src/generated/prisma/client.js";
import {
  createReviewLink,
  deleteBookReview,
  getPublishedBookReviews,
  getReviewLinkInfo,
  hashReviewToken,
  listBookReviews,
  reviewerDisplayName,
  setBookReviewStatus,
  submitBookReview,
} from "../../src/services/bookReview.service.js";
import {
  adminBookReviewQuerySchema,
  cleanReviewText,
  submitBookReviewSchema,
  updateBookReviewStatusSchema,
} from "../../src/validators/bookReview.schema.js";
import {
  BOOK_REVIEW_FALLBACK_NAME,
  BOOK_REVIEW_MIN_STARS,
  BOOK_REVIEWS_PER_BOOK,
  REVIEW_LINK_DAYS,
  REVIEW_LINK_INVALID_MESSAGE,
} from "../../src/config/reviews.js";
import { renderReminderEmail } from "../../src/services/notification.service.js";

const NOW = new Date("2026-12-25T10:00:00.000Z");
const TOKEN = "A".repeat(32);
const DAY = 24 * 60 * 60 * 1000;

function linkRow(over: Record<string, unknown> = {}) {
  return {
    id: "link-1",
    orderSessionId: "sess-1",
    tokenHash: hashReviewToken(TOKEN),
    expiresAt: new Date(NOW.getTime() + DAY),
    usedAt: null,
    orderSession: {
      id: "sess-1",
      comicId: "comic-1",
      childName: "Aarav",
      shippingName: "Priya Sharma",
      user: { name: "Priya S" },
      comic: {
        title: "Pirate Island",
        coverThumbnailUrls: [
          "https://img.test/c1.webp",
          "https://img.test/c2.webp",
        ],
      },
      order: { shippingName: "Priya Sharma" },
      bookReview: null,
    },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.$transaction.mockImplementation(
    async (fn: (tx: unknown) => unknown) => fn(prismaMock)
  );
});

describe("the review link", () => {
  it("stores only the hash of the token, valid for 60 days, and returns the page address", async () => {
    const url = await createReviewLink("sess-1", NOW);
    const data = prismaMock.bookReviewLink.create.mock.calls[0]![0].data;
    const token = decodeURIComponent(
      url.replace("https://shop.example.test/review/", "")
    );
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(data.tokenHash).toBe(hashReviewToken(token));
    expect(JSON.stringify(data)).not.toContain(token);
    expect(data.orderSessionId).toBe("sess-1");
    expect(data.expiresAt.getTime() - NOW.getTime()).toBe(
      REVIEW_LINK_DAYS * DAY
    );
    expect(REVIEW_LINK_DAYS).toBe(60);
  });

  it("makes a different token every time", async () => {
    const a = await createReviewLink("sess-1", NOW);
    const b = await createReviewLink("sess-1", NOW);
    expect(a).not.toBe(b);
  });

  it("a hash is a sha256 in hex and never the token", () => {
    expect(hashReviewToken(TOKEN)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashReviewToken(TOKEN)).not.toContain(TOKEN);
  });

  it("describes the book, the cover and the first name for a good link, and changes nothing", async () => {
    prismaMock.bookReviewLink.findUnique.mockResolvedValue(linkRow());
    const info = await getReviewLinkInfo(TOKEN, NOW);
    expect(info).toEqual({
      bookTitle: "Pirate Island",
      coverUrl: "https://img.test/c1.webp",
      displayName: "Priya",
    });
    expect(
      prismaMock.bookReviewLink.findUnique.mock.calls[0]![0].where
    ).toEqual({
      tokenHash: hashReviewToken(TOKEN),
    });
    expect(prismaMock.bookReviewLink.updateMany).not.toHaveBeenCalled();
  });

  it("answers an unknown, malformed, expired, used or already reviewed link with the same message and status", async () => {
    const cases: Array<[string, unknown]> = [
      [TOKEN, null],
      ["short", linkRow()],
      ["has spaces and <b> in it, long enough", linkRow()],
      [TOKEN, linkRow({ expiresAt: new Date(NOW.getTime() - 1) })],
      [TOKEN, linkRow({ expiresAt: NOW })],
      [TOKEN, linkRow({ usedAt: new Date(NOW.getTime() - DAY) })],
      [
        TOKEN,
        linkRow({
          orderSession: { ...linkRow().orderSession, bookReview: { id: "r1" } },
        }),
      ],
    ];
    const answers = new Set<string>();
    for (const [token, row] of cases) {
      prismaMock.bookReviewLink.findUnique.mockResolvedValue(row);
      const err = await getReviewLinkInfo(token, NOW).catch((e) => e);
      answers.add(`${err.statusCode}|${err.code}|${err.message}`);
      const err2 = await submitBookReview(
        token,
        { rating: 5, text: "Lovely book" },
        NOW
      ).catch((e) => e);
      answers.add(`${err2.statusCode}|${err2.code}|${err2.message}`);
    }
    expect([...answers]).toEqual([
      `404|NOT_FOUND|${REVIEW_LINK_INVALID_MESSAGE}`,
    ]);
    expect(prismaMock.bookReview.create).not.toHaveBeenCalled();
  });

  it("a link with no cover gives null, not an error", async () => {
    const row = linkRow();
    row.orderSession.comic.coverThumbnailUrls = [];
    prismaMock.bookReviewLink.findUnique.mockResolvedValue(row);
    expect((await getReviewLinkInfo(TOKEN, NOW)).coverUrl).toBeNull();
  });
});

describe("saving a review", () => {
  it("uses the link up and saves a PENDING review for the order's book, in one transaction", async () => {
    prismaMock.bookReviewLink.findUnique.mockResolvedValue(linkRow());
    prismaMock.bookReviewLink.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookReview.create.mockResolvedValue({});
    const result = await submitBookReview(
      TOKEN,
      { rating: 5, text: "Lovely book" },
      NOW
    );
    expect(result).toEqual({ status: "PENDING" });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.bookReviewLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", usedAt: null, expiresAt: { gt: NOW } },
      data: { usedAt: NOW },
    });
    expect(prismaMock.bookReview.create).toHaveBeenCalledWith({
      data: {
        orderSessionId: "sess-1",
        comicId: "comic-1",
        rating: 5,
        text: "Lovely book",
        displayName: "Priya",
      },
    });
    // no status is passed: the column default (PENDING) applies, so a customer can never publish
    expect(
      prismaMock.bookReview.create.mock.calls[0]![0].data
    ).not.toHaveProperty("status");
  });

  it("refuses when another send used the link first (guarded update changed nothing)", async () => {
    prismaMock.bookReviewLink.findUnique.mockResolvedValue(linkRow());
    prismaMock.bookReviewLink.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      submitBookReview(TOKEN, { rating: 4, text: "Nice story" }, NOW)
    ).rejects.toThrow(REVIEW_LINK_INVALID_MESSAGE);
    expect(prismaMock.bookReview.create).not.toHaveBeenCalled();
  });

  it("refuses with the same message when the order already has a review (unique key)", async () => {
    prismaMock.bookReviewLink.findUnique.mockResolvedValue(linkRow());
    prismaMock.bookReviewLink.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookReview.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique", {
        code: "P2002",
        clientVersion: "test",
      })
    );
    await expect(
      submitBookReview(TOKEN, { rating: 4, text: "Nice story" }, NOW)
    ).rejects.toThrow(REVIEW_LINK_INVALID_MESSAGE);
  });

  it("lets any other failure through", async () => {
    prismaMock.bookReviewLink.findUnique.mockResolvedValue(linkRow());
    prismaMock.bookReviewLink.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookReview.create.mockRejectedValue(new Error("database down"));
    await expect(
      submitBookReview(TOKEN, { rating: 4, text: "Nice story" }, NOW)
    ).rejects.toThrow("database down");
  });
});

describe("the request body", () => {
  const ok = { rating: 5, text: "We read it every night." };

  it("accepts a good review", () => {
    expect(submitBookReviewSchema.parse(ok)).toEqual(ok);
  });

  it.each([0, 6, 3.5, "5", null])("refuses the rating %s", (rating) => {
    expect(submitBookReviewSchema.safeParse({ ...ok, rating }).success).toBe(
      false
    );
  });

  it("trims the text, strips tags and control characters, and keeps line breaks", () => {
    const parsed = submitBookReviewSchema.parse({
      rating: 4,
      text: "  <script>alert(1)</script>Great <b>book</b>\u0000!\r\n\r\n\r\n\r\nThanks  ",
    });
    expect(parsed.text).toBe("alert(1)Great book!\n\nThanks");
    expect(cleanReviewText("a<img src=x onerror=1>b")).toBe("ab");
  });

  it("holds the length limits after cleaning: 10 to 1200 characters", () => {
    expect(
      submitBookReviewSchema.safeParse({ rating: 5, text: "too short" }).success
    ).toBe(false);
    expect(
      submitBookReviewSchema.safeParse({ rating: 5, text: "<b></b>        " })
        .success
    ).toBe(false);
    expect(
      submitBookReviewSchema.safeParse({ rating: 5, text: "x".repeat(1200) })
        .success
    ).toBe(true);
    expect(
      submitBookReviewSchema.safeParse({ rating: 5, text: "x".repeat(1201) })
        .success
    ).toBe(false);
    expect(
      submitBookReviewSchema.safeParse({ rating: 5, text: "x".repeat(1000000) })
        .success
    ).toBe(false);
  });

  it("ignores a name or status sent by the customer", () => {
    const parsed = submitBookReviewSchema.parse({
      ...ok,
      displayName: "Someone Else",
      status: "PUBLISHED",
    });
    expect(parsed).toEqual(ok);
  });

  it("the admin query and status body", () => {
    expect(adminBookReviewQuerySchema.parse({})).toEqual({
      page: 1,
      pageSize: 20,
    });
    expect(
      adminBookReviewQuerySchema.parse({ rating: "5", status: "PENDING" })
        .rating
    ).toBe(5);
    expect(
      adminBookReviewQuerySchema.safeParse({ status: "NOPE" }).success
    ).toBe(false);
    expect(
      adminBookReviewQuerySchema.safeParse({ pageSize: "500" }).success
    ).toBe(false);
    expect(
      updateBookReviewStatusSchema.safeParse({ status: "PUBLISHED" }).success
    ).toBe(true);
    expect(
      updateBookReviewStatusSchema.safeParse({ status: "PENDING" }).success
    ).toBe(false);
  });
});

describe("what the website shows", () => {
  it("asks for approved reviews from the minimum stars up, newest first, at most 10", async () => {
    prismaMock.bookReview.findMany.mockResolvedValue([]);
    prismaMock.bookReview.aggregate.mockResolvedValue({
      _avg: { rating: null },
      _count: { _all: 0 },
    });
    await getPublishedBookReviews("comic-1");
    const query = prismaMock.bookReview.findMany.mock.calls[0]![0];
    expect(query.where).toEqual({
      comicId: "comic-1",
      status: "PUBLISHED",
      rating: { gte: BOOK_REVIEW_MIN_STARS },
    });
    expect(BOOK_REVIEW_MIN_STARS).toBe(4);
    expect(query.take).toBe(BOOK_REVIEWS_PER_BOOK);
    expect(BOOK_REVIEWS_PER_BOOK).toBe(10);
    expect(query.orderBy).toEqual([{ publishedAt: "desc" }, { id: "desc" }]);
    // the count and the average cover all approved reviews whatever their stars, never a hidden or waiting one
    expect(prismaMock.bookReview.aggregate.mock.calls[0]![0].where).toEqual({
      comicId: "comic-1",
      status: "PUBLISHED",
    });
    // nothing about the order, the child or the address is selected
    expect(Object.keys(query.select).sort()).toEqual([
      "displayName",
      "id",
      "publishedAt",
      "rating",
      "text",
    ]);
  });

  it("gives the count and the average rounded to one decimal, or null when there are none", async () => {
    prismaMock.bookReview.findMany.mockResolvedValue([]);
    prismaMock.bookReview.aggregate.mockResolvedValue({
      _avg: { rating: 4.6666 },
      _count: { _all: 3 },
    });
    expect(await getPublishedBookReviews("comic-1")).toMatchObject({
      count: 3,
      average: 4.7,
    });
    prismaMock.bookReview.aggregate.mockResolvedValue({
      _avg: { rating: null },
      _count: { _all: 0 },
    });
    expect(await getPublishedBookReviews("comic-1")).toEqual({
      reviews: [],
      count: 0,
      average: null,
    });
  });
});

describe("the name shown with a review", () => {
  it("is the parent's first name from the delivery name", () => {
    expect(
      reviewerDisplayName({ shippingName: "Priya Sharma", childName: "Aarav" })
    ).toBe("Priya");
  });

  it("skips a title", () => {
    expect(reviewerDisplayName({ shippingName: "Mrs. Meera Rao" })).toBe(
      "Meera"
    );
  });

  it("never takes a later word when the first one is an initial", () => {
    for (const name of ["R Kumar", "A K Sharma", "A. K. Sharma", "Dr. S Rao"]) {
      expect(reviewerDisplayName({ shippingName: name })).toBe(
        BOOK_REVIEW_FALLBACK_NAME
      );
    }
    expect(
      reviewerDisplayName({ shippingName: "R Kumar", accountName: "Neha Gupta" })
    ).toBe("Neha");
  });

  it("falls back to the account name, then to a plain label", () => {
    expect(
      reviewerDisplayName({ shippingName: "", accountName: "Neha Gupta" })
    ).toBe("Neha");
    expect(reviewerDisplayName({ shippingName: null, accountName: null })).toBe(
      BOOK_REVIEW_FALLBACK_NAME
    );
    expect(reviewerDisplayName({ shippingName: "1234 ###" })).toBe(
      BOOK_REVIEW_FALLBACK_NAME
    );
  });

  it("never shows the child's name, whatever the case", () => {
    expect(
      reviewerDisplayName({ shippingName: "aarav Sharma", childName: "Aarav" })
    ).toBe(BOOK_REVIEW_FALLBACK_NAME);
    expect(
      reviewerDisplayName({
        shippingName: "Aarav",
        accountName: "Priya",
        childName: "AARAV",
      })
    ).toBe("Priya");
  });

  it("never shows a surname or markup, and is cut to 60 characters", () => {
    expect(reviewerDisplayName({ shippingName: "<b>Sam</b> Lee" })).toBe("Sam");
    expect(reviewerDisplayName({ shippingName: "A".repeat(200) }).length).toBe(
      60
    );
  });
});

describe("admin", () => {
  it("lists with filters and pages, and says which published reviews the website shows", async () => {
    prismaMock.bookReview.count.mockResolvedValue(45);
    prismaMock.bookReview.findMany.mockResolvedValue([
      { id: "a", rating: 5, status: "PUBLISHED", comic: { title: "T" } },
      { id: "b", rating: 2, status: "PUBLISHED", comic: { title: "T" } },
      { id: "c", rating: 5, status: "HIDDEN", comic: { title: "T" } },
    ]);
    const out = await listBookReviews({
      status: "PUBLISHED",
      rating: 5,
      comicId: "c1",
      page: 2,
      pageSize: 20,
    });
    const query = prismaMock.bookReview.findMany.mock.calls[0]![0];
    expect(query.where).toEqual({
      status: "PUBLISHED",
      rating: 5,
      comicId: "c1",
    });
    expect(query).toMatchObject({ skip: 20, take: 20 });
    expect(out.pagination).toEqual({
      page: 2,
      pageSize: 20,
      total: 45,
      totalPages: 3,
    });
    expect(
      out.reviews.map((r) => [r.id, r.comicTitle, r.visibleOnSite])
    ).toEqual([
      ["a", "T", true],
      ["b", "T", false],
      ["c", "T", false],
    ]);
  });

  it("shows every rating when no filter is given (nothing is filtered by stars)", async () => {
    prismaMock.bookReview.count.mockResolvedValue(0);
    prismaMock.bookReview.findMany.mockResolvedValue([]);
    await listBookReviews({ page: 1, pageSize: 20 });
    expect(prismaMock.bookReview.findMany.mock.calls[0]![0].where).toEqual({});
  });

  it("publishing sets the time with a guarded update; hiding keeps it", async () => {
    prismaMock.bookReview.findUnique.mockResolvedValue({
      id: "r1",
      status: "PENDING",
    });
    prismaMock.bookReview.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bookReview.findUniqueOrThrow.mockResolvedValue({ id: "r1" });
    await setBookReviewStatus("r1", "PUBLISHED");
    const published = prismaMock.bookReview.updateMany.mock.calls[0]![0];
    expect(published.where).toEqual({ id: "r1", status: "PENDING" });
    expect(published.data.status).toBe("PUBLISHED");
    expect(published.data.publishedAt).toBeInstanceOf(Date);

    prismaMock.bookReview.findUnique.mockResolvedValue({
      id: "r1",
      status: "PUBLISHED",
    });
    await setBookReviewStatus("r1", "HIDDEN");
    expect(prismaMock.bookReview.updateMany.mock.calls[1]![0].data).toEqual({
      status: "HIDDEN",
    });
  });

  it("changes nothing when the status is already that one, and refuses a missing review or a lost race", async () => {
    prismaMock.bookReview.findUnique.mockResolvedValue({
      id: "r1",
      status: "HIDDEN",
    });
    await setBookReviewStatus("r1", "HIDDEN");
    expect(prismaMock.bookReview.updateMany).not.toHaveBeenCalled();

    prismaMock.bookReview.findUnique.mockResolvedValue(null);
    await expect(setBookReviewStatus("nope", "HIDDEN")).rejects.toThrow(
      "Review not found"
    );

    prismaMock.bookReview.findUnique.mockResolvedValue({
      id: "r1",
      status: "PENDING",
    });
    prismaMock.bookReview.updateMany.mockResolvedValue({ count: 0 });
    await expect(setBookReviewStatus("r1", "PUBLISHED")).rejects.toThrow(
      "changed by someone else"
    );
  });

  it("deletes one review, or says it is not there", async () => {
    prismaMock.bookReview.deleteMany.mockResolvedValue({ count: 1 });
    await deleteBookReview("r1");
    prismaMock.bookReview.deleteMany.mockResolvedValue({ count: 0 });
    await expect(deleteBookReview("r1")).rejects.toThrow("Review not found");
  });
});

describe("the review request email", () => {
  const args = {
    kind: "REVIEW_REQUEST" as const,
    step: 0,
    total: 2,
    childName: "Aarav",
    bookTitle: "Pirate Island",
    coverUrl: null,
    link: "https://shop.example.test/review/tok",
    deletionDate: null,
    couponCode: null,
    stopUrl: "https://shop.example.test/unsubscribe?t=x",
  };

  it("the button goes to our review page and the Google link is offered beside it", () => {
    const { html } = renderReminderEmail({
      ...args,
      googleUrl: "https://g.page/r/abc/review",
    });
    expect(html).toContain('href="https://shop.example.test/review/tok"');
    expect(html).toContain('href="https://g.page/r/abc/review"');
    expect(html.indexOf("review/tok")).toBeLessThan(html.indexOf("g.page"));
  });

  it("shows no Google line when there is no Google link, and escapes the one given", () => {
    expect(renderReminderEmail(args).html).not.toContain("Google");
    const { html } = renderReminderEmail({
      ...args,
      googleUrl: 'https://g.page/r/a"b',
    });
    expect(html).not.toContain('a"b');
    expect(html).toContain("a&quot;b");
  });
});

import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import {
  BOOK_REVIEW_FALLBACK_NAME,
  BOOK_REVIEW_MIN_STARS,
  BOOK_REVIEW_NAME_MAX,
  BOOK_REVIEWS_PER_BOOK,
  REVIEW_LINK_DAYS,
  REVIEW_LINK_INVALID_MESSAGE,
} from "../config/reviews.js";
import { DAY_MS } from "../config/reminders.js";
import { ConflictError, NotFoundError } from "../utils/errors.js";

// ============================================================
// BOOK REVIEWS BY BUYERS
// ============================================================
//
// A customer gets one link per review request email: /review/<token> on the website. Only the hash of the token
// is stored (like the newsletter confirm token), so a copy of the database cannot be used to write a review. The
// token names the order, so a review is always by a buyer, for the book of that order, and there is one per order.
// New reviews wait for an admin (PENDING). The website's minimum stars is applied when reviews are read.

/** A token is 24 random bytes in base64url (32 characters). Anything else cannot be one of ours. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,64}$/;

export function hashReviewToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * ⚠️ The page is the frontend's /review/[token] (app/review/[token]/page.tsx); the API paths are in
 * routes/public.ts. Change them together.
 * Makes a new link for an order and returns the address to put in the email. Reminder C calls it for each send,
 * inside its prepare step, so a failure here releases the claim and nothing is sent.
 */
export async function createReviewLink(
  orderSessionId: string,
  now: Date = new Date()
): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  await prisma.bookReviewLink.create({
    data: {
      orderSessionId,
      tokenHash: hashReviewToken(token),
      expiresAt: new Date(now.getTime() + REVIEW_LINK_DAYS * DAY_MS),
    },
  });
  return `${config.frontendUrl}/review/${encodeURIComponent(token)}`;
}

/** The first word of a name: letters, apostrophes and hyphens only, cut to the name limit. Empty when nothing is left. */
function firstNameOf(raw: string | null | undefined): string {
  if (!raw) return "";
  const words = raw
    .replace(/<[^>]*>/g, " ")
    .replace(/[^\p{L}\p{M}'’\- .]/gu, " ")
    .split(/[\s.]+/)
    .filter(Boolean);
  const first = words.find(
    (w) => /\p{L}/u.test(w) && !HONORIFICS.has(w.toLowerCase())
  );
  // A lone initial is not a name worth showing, and a later word is a surname or a middle name, never the first name.
  if (!first || first.length < 2) return "";
  return first.slice(0, BOOK_REVIEW_NAME_MAX);
}

const HONORIFICS = new Set([
  "mr",
  "mrs",
  "ms",
  "miss",
  "dr",
  "shri",
  "smt",
  "sri",
]);

/**
 * The name shown with a review: the parent's first name. The delivery name is tried first, then the account
 * name. Never the child's name (a match with it is skipped), and never a surname, a photo or a city.
 */
export function reviewerDisplayName(source: {
  shippingName?: string | null;
  accountName?: string | null;
  childName?: string | null;
}): string {
  const child = firstNameOf(source.childName).toLowerCase();
  for (const candidate of [source.shippingName, source.accountName]) {
    const name = firstNameOf(candidate);
    if (name && name.toLowerCase() !== child) return name;
  }
  return BOOK_REVIEW_FALLBACK_NAME;
}

const LINK_INCLUDE = {
  orderSession: {
    select: {
      id: true,
      comicId: true,
      childName: true,
      shippingName: true,
      user: { select: { name: true } },
      comic: { select: { title: true, coverThumbnailUrls: true } },
      order: { select: { shippingName: true } },
      bookReview: { select: { id: true } },
    },
  },
} satisfies Prisma.BookReviewLinkInclude;

/** The link a token belongs to, or the one answer for every kind of unusable token. Changes nothing. */
async function loadUsableLink(token: string, now: Date) {
  if (!TOKEN_SHAPE.test(token))
    throw new NotFoundError(REVIEW_LINK_INVALID_MESSAGE);
  const link = await prisma.bookReviewLink.findUnique({
    where: { tokenHash: hashReviewToken(token) },
    include: LINK_INCLUDE,
  });
  if (
    !link ||
    link.usedAt ||
    link.expiresAt.getTime() <= now.getTime() ||
    // another email's link for this order was already used to write the review
    link.orderSession.bookReview
  ) {
    throw new NotFoundError(REVIEW_LINK_INVALID_MESSAGE);
  }
  return link;
}

function displayNameOfLink(link: Awaited<ReturnType<typeof loadUsableLink>>) {
  const s = link.orderSession;
  return reviewerDisplayName({
    shippingName: s.order?.shippingName ?? s.shippingName,
    accountName: s.user?.name,
    childName: s.childName,
  });
}

/** What the review page shows before the form: the book and the name the review will carry. */
export async function getReviewLinkInfo(token: string, now: Date = new Date()) {
  const link = await loadUsableLink(token, now);
  return {
    bookTitle: link.orderSession.comic.title,
    coverUrl: link.orderSession.comic.coverThumbnailUrls[0] ?? null,
    displayName: displayNameOfLink(link),
  };
}

/**
 * Saves the review as PENDING and uses the link up, in one transaction. The link is claimed with a guarded
 * update (only while unused and unexpired), so two quick sends of the form cannot both pass; the one-per-order
 * unique key stops a second link of the same order from being used for another review.
 */
export async function submitBookReview(
  token: string,
  data: { rating: number; text: string },
  now: Date = new Date()
): Promise<{ status: "PENDING" }> {
  const link = await loadUsableLink(token, now);
  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.bookReviewLink.updateMany({
        where: { id: link.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count !== 1)
        throw new NotFoundError(REVIEW_LINK_INVALID_MESSAGE);
      await tx.bookReview.create({
        data: {
          orderSessionId: link.orderSession.id,
          comicId: link.orderSession.comicId,
          rating: data.rating,
          text: data.text,
          displayName: displayNameOfLink(link),
        },
      });
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new NotFoundError(REVIEW_LINK_INVALID_MESSAGE);
    }
    throw err;
  }
  logger.info(
    { comicId: link.orderSession.comicId, rating: data.rating },
    "Book review received"
  );
  return { status: "PENDING" };
}

// -- Public read ------------------------------------------------

/** The reviews the website lists: approved, from the minimum stars up. The one place that rule is written. */
function shownWhere(comicId: string): Prisma.BookReviewWhereInput {
  return {
    comicId,
    status: "PUBLISHED",
    rating: { gte: BOOK_REVIEW_MIN_STARS },
  };
}

/**
 * The newest approved reviews of a book from the minimum stars up (at most BOOK_REVIEWS_PER_BOOK), with the count and
 * the average of ALL its approved reviews, whatever their stars, for a line of text such as "4.8 from 23 parents".
 * The average is text only, never markup for search engines. Backed by @@index([comicId, status, rating, publishedAt]).
 */
export async function getPublishedBookReviews(comicId: string) {
  const [rows, totals] = await Promise.all([
    prisma.bookReview.findMany({
      where: shownWhere(comicId),
      orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
      take: BOOK_REVIEWS_PER_BOOK,
      select: {
        id: true,
        rating: true,
        text: true,
        displayName: true,
        publishedAt: true,
      },
    }),
    prisma.bookReview.aggregate({
      where: { comicId, status: "PUBLISHED" },
      _avg: { rating: true },
      _count: { _all: true },
    }),
  ]);
  const average = totals._avg.rating;
  return {
    reviews: rows,
    count: totals._count._all,
    average: average === null ? null : Math.round(average * 10) / 10,
  };
}

// -- Admin ------------------------------------------------------

export async function listBookReviews(query: {
  status?: "PENDING" | "PUBLISHED" | "HIDDEN";
  rating?: number;
  comicId?: string;
  page: number;
  pageSize: number;
}) {
  const where: Prisma.BookReviewWhereInput = {
    ...(query.status && { status: query.status }),
    ...(query.rating && { rating: query.rating }),
    ...(query.comicId && { comicId: query.comicId }),
  };
  const [total, rows] = await Promise.all([
    prisma.bookReview.count({ where }),
    prisma.bookReview.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      include: { comic: { select: { title: true } } },
    }),
  ]);
  return {
    reviews: rows.map(({ comic, ...review }) => ({
      ...review,
      comicTitle: comic.title,
      // A published review below the minimum stars is kept but not on the website; the admin sees why.
      visibleOnSite:
        review.status === "PUBLISHED" && review.rating >= BOOK_REVIEW_MIN_STARS,
    })),
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.ceil(total / query.pageSize),
    },
  };
}

export async function setBookReviewStatus(
  id: string,
  status: "PUBLISHED" | "HIDDEN"
) {
  const existing = await prisma.bookReview.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("Review not found");
  if (existing.status === status) return existing;

  const { count } = await prisma.bookReview.updateMany({
    where: { id, status: existing.status },
    data: {
      status,
      ...(status === "PUBLISHED" && { publishedAt: new Date() }),
    },
  });
  if (count !== 1) {
    throw new ConflictError(
      "This review was changed by someone else. Reload and try again."
    );
  }
  logger.info({ reviewId: id, status }, "Book review status changed");
  return prisma.bookReview.findUniqueOrThrow({ where: { id } });
}

export async function deleteBookReview(id: string) {
  const { count } = await prisma.bookReview.deleteMany({ where: { id } });
  if (count !== 1) throw new NotFoundError("Review not found");
  logger.info({ reviewId: id }, "Book review deleted");
}

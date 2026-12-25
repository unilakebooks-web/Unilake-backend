// Book reviews by the customers who bought the book. Constants on purpose (see config/stats.ts): a value that can
// be misconfigured in one environment gives behaviour that is wrong but never errors.

/**
 * The website shows a review only from this many stars up. It is applied when reviews are READ: every rating
 * stays stored as given, and the admin list still shows all of them. Lower it here to show more.
 */
export const BOOK_REVIEW_MIN_STARS = 4;

/** The most reviews one book page shows. */
export const BOOK_REVIEWS_PER_BOOK = 10;

/** How long the link in a review request email works. */
export const REVIEW_LINK_DAYS = 60;

export const BOOK_REVIEW_TEXT_MIN = 10;
export const BOOK_REVIEW_TEXT_MAX = 1200;
export const BOOK_REVIEW_NAME_MAX = 60;

/** Shown when the order holds no usable first name of a parent. Never the child's name. */
export const BOOK_REVIEW_FALLBACK_NAME = "A Unilake parent";

/** One answer for a link that is unknown, expired or already used, so nobody can tell which it was. */
export const REVIEW_LINK_INVALID_MESSAGE =
  "This review link has expired or has already been used.";

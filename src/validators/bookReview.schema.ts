import { z } from "zod";
import {
  BOOK_REVIEW_TEXT_MAX,
  BOOK_REVIEW_TEXT_MIN,
} from "../config/reviews.js";

/** Tags are removed and stray control characters dropped; a line break stays. The page escapes the rest. */
export function cleanReviewText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const submitBookReviewSchema = z.object({
  rating: z
    .number({ message: "Please choose a rating" })
    .int("Rating must be a whole number")
    .min(1, "Rating must be from 1 to 5")
    .max(5, "Rating must be from 1 to 5"),
  // The first limit only keeps a huge body from being processed; the real limits apply after cleaning.
  text: z
    .string({ message: "Please write a few words" })
    .max(
      BOOK_REVIEW_TEXT_MAX * 4,
      `Review must be ${BOOK_REVIEW_TEXT_MAX} characters or less`
    )
    .transform(cleanReviewText)
    .pipe(
      z
        .string()
        .min(
          BOOK_REVIEW_TEXT_MIN,
          `Please write at least ${BOOK_REVIEW_TEXT_MIN} characters`
        )
        .max(
          BOOK_REVIEW_TEXT_MAX,
          `Review must be ${BOOK_REVIEW_TEXT_MAX} characters or less`
        )
    ),
});

export const adminBookReviewQuerySchema = z.object({
  status: z
    .enum(["PENDING", "PUBLISHED", "HIDDEN"], {
      message: "Invalid status. Must be PENDING, PUBLISHED, or HIDDEN.",
    })
    .optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  comicId: z.string().uuid("Invalid book id").optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const updateBookReviewStatusSchema = z.object({
  status: z.enum(["PUBLISHED", "HIDDEN"], {
    message: "Status must be PUBLISHED or HIDDEN",
  }),
});

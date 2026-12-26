import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { getPublicUrl, getSignedUploadUrl, deleteFile } from "../lib/r2.js";
import { config } from "../config/env.js";
import { ConflictError, NotFoundError, ValidationError } from "../utils/errors.js";
import { optimiseNewUpload, saveOptimised } from "./imageUpload.service.js";

const UPLOAD_EXPIRY_SECONDS = 30 * 60;

// Admin order first; a new review has sortOrder 0 and is the newest, so it leads.
const GOOGLE_REVIEW_ORDER_BY = [
  { sortOrder: "asc" as const },
  { createdAt: "desc" as const },
];

/** A review can only be picked for books that exist; a stale or made-up id is refused up front, not as a database error. */
async function assertComicsExist(comicIds: string[]) {
  if (comicIds.length === 0) return;
  const found = await prisma.comic.count({ where: { id: { in: comicIds } } });
  if (found !== comicIds.length) {
    throw new ValidationError("One of the chosen books no longer exists");
  }
}

/** Public URL -> R2 key. Same derivation used by teamMember/customerReview. */
function keyFromPublicUrl(url: string): string {
  const publicBase = config.r2.publicUrlBase.replace(/\/$/, "");
  return url.replace(`${publicBase}/`, "");
}

export async function getGoogleReviewUploadUrl(data: {
  fileName: string;
  contentType: string;
}) {
  const safeFileName = data.fileName.replace(/[^a-zA-Z0-9.-]/g, "_");
  const key = `google-reviews/${randomUUID()}-${safeFileName}`;

  const uploadUrl = await getSignedUploadUrl(
    "public",
    key,
    data.contentType,
    UPLOAD_EXPIRY_SECONDS
  );

  logger.info({ key }, "Generated Google review image upload URL");

  return { uploadUrl, key };
}

export async function createGoogleReview(data: {
  customerName: string;
  rating: number;
  reviewText: string;
  imageKey: string;
  imageAlt?: string | null;
  comicIds?: string[];
}) {
  await assertComicsExist(data.comicIds ?? []);
  const image = await optimiseNewUpload(data.imageKey, "google-reviews");
  const review = await saveOptimised(image, prisma.googleReview.create({
    data: {
      customerName: data.customerName,
      rating: data.rating,
      reviewText: data.reviewText,
      imageUrl: getPublicUrl(image?.key ?? data.imageKey),
      ...(data.imageAlt !== undefined && { imageAlt: data.imageAlt }),
      ...(data.comicIds?.length && {
        comics: { create: data.comicIds.map((comicId) => ({ comicId })) },
      }),
    },
  }));

  logger.info(
    { reviewId: review.id, rating: review.rating },
    "Google review created"
  );

  return review;
}

export async function updateGoogleReview(
  id: string,
  data: {
    customerName?: string;
    rating?: number;
    reviewText?: string;
    imageKey?: string;
    imageAlt?: string | null;
    comicIds?: string[];
  }
) {
  const existing = await prisma.googleReview.findUnique({ where: { id } });

  if (!existing) {
    throw new NotFoundError("Google review not found");
  }

  const updateData: Record<string, unknown> = {};

  // `!== undefined` rather than truthiness - a rating of 0 would be rejected
  // by Zod, but the same pattern keeps every field consistent.
  if (data.customerName !== undefined) updateData.customerName = data.customerName;
  if (data.rating !== undefined) updateData.rating = data.rating;
  if (data.reviewText !== undefined) updateData.reviewText = data.reviewText;
  if (data.imageAlt !== undefined) updateData.imageAlt = data.imageAlt;

  // The books list replaces the old one as a whole, in the same write as the other fields.
  if (data.comicIds !== undefined) {
    await assertComicsExist(data.comicIds);
    updateData.comics = {
      deleteMany: {},
      create: data.comicIds.map((comicId) => ({ comicId })),
    };
  }

  // Image: omitted = keep, a key = replace. There is no clear case - the
  // column is NOT NULL, which is why the validator refuses null here.
  //
  // Guard on oldUrl !== newUrl so an edit form that re-submits the SAME key
  // does not delete the file the row still points at. Same guard as
  // updateTeamMember and updatePage.
  let oldR2Key: string | null = null;
  const image = await optimiseNewUpload(data.imageKey, "google-reviews", existing.imageUrl);

  if (data.imageKey !== undefined) {
    const newImageUrl = getPublicUrl(image?.key ?? data.imageKey);
    updateData.imageUrl = newImageUrl;

    if (existing.imageUrl !== newImageUrl) {
      oldR2Key = keyFromPublicUrl(existing.imageUrl);
    }
  }

  const updated = await saveOptimised(image, prisma.googleReview.update({
    where: { id },
    data: updateData,
  }));

  // Best-effort, after the DB write succeeds. A failed delete leaves an orphan
  // file in R2, not a broken row.
  if (oldR2Key) {
    try {
      await deleteFile("public", oldR2Key);
      logger.info(
        { reviewId: id, oldR2Key },
        "Old Google review image deleted from R2"
      );
    } catch (error) {
      logger.warn(
        { error, reviewId: id, oldR2Key },
        "Google review image replaced but old R2 file cleanup failed"
      );
    }
  }

  logger.info(
    { reviewId: id, updatedFields: Object.keys(updateData) },
    "Google review updated"
  );

  return updated;
}

export async function toggleGoogleReviewStatus(id: string) {
  const existing = await prisma.googleReview.findUnique({ where: { id } });

  if (!existing) {
    throw new NotFoundError("Google review not found");
  }

  const updated = await prisma.googleReview.update({
    where: { id },
    data: { isActive: !existing.isActive },
  });

  logger.info(
    { reviewId: id, isActive: updated.isActive },
    "Google review status toggled"
  );

  return updated;
}

// Whether the review may show on the wait screen while a free preview is made. The
// value is set, not flipped, so a repeated request cannot undo the admin's choice.
// The other lists of the site are not affected.
export async function setGoogleReviewWaitScreen(id: string, showOnWaitScreen: boolean) {
  try {
    const updated = await prisma.googleReview.update({
      where: { id },
      data: { showOnWaitScreen },
    });

    logger.info(
      { reviewId: id, showOnWaitScreen },
      "Google review wait screen choice set"
    );

    return updated;
  } catch (err) {
    // P2025: no review with this id (never existed or deleted meanwhile).
    if ((err as { code?: string }).code === "P2025") {
      throw new NotFoundError("Google review not found");
    }
    throw err;
  }
}

export async function deleteGoogleReview(id: string) {
  const existing = await prisma.googleReview.findUnique({ where: { id } });

  if (!existing) {
    throw new NotFoundError("Google review not found");
  }

  const r2Key = keyFromPublicUrl(existing.imageUrl);

  // DB row first, then best-effort R2 cleanup - same ordering as
  // CustomerReview, TeamMember and Blog.
  await prisma.googleReview.delete({ where: { id } });

  try {
    await deleteFile("public", r2Key);
    logger.info({ reviewId: id, r2Key }, "Google review and R2 image deleted");
  } catch (error) {
    logger.warn(
      { error, reviewId: id, r2Key },
      "Google review deleted but R2 cleanup failed"
    );
  }
}

/** Admin list - no isActive filter, the admin needs to see hidden rows too. Each row carries the ids of the books it is picked for. */
export async function getAllGoogleReviews() {
  const reviews = await prisma.googleReview.findMany({
    orderBy: GOOGLE_REVIEW_ORDER_BY,
    include: { comics: { select: { comicId: true } } },
  });
  return reviews.map(({ comics, ...review }) => ({
    ...review,
    comicIds: comics.map((c) => c.comicId),
  }));
}

/** Public list - active only, in the admin's order (newest first among equals). Backed by @@index([isActive, createdAt]). */
export async function getActiveGoogleReviews() {
  return prisma.googleReview.findMany({
    where: { isActive: true },
    orderBy: GOOGLE_REVIEW_ORDER_BY,
  });
}

/** The active reviews the admin picked for one book, in the same order as the full list. */
export async function getActiveGoogleReviewsForComic(comicId: string) {
  return prisma.googleReview.findMany({
    where: { isActive: true, comics: { some: { comicId } } },
    orderBy: GOOGLE_REVIEW_ORDER_BY,
  });
}

export async function reorderGoogleReviews(orderedIds: string[]) {
  // The admin table shows every review, hidden ones too, so the list must be the
  // complete one. If another admin added or removed a review since the page
  // loaded, refuse and let the admin reload (same as reorderCustomerReviews).
  const existing = await prisma.googleReview.findMany({
    where: { id: { in: orderedIds } },
    select: { id: true },
  });
  const total = await prisma.googleReview.count();

  if (existing.length !== orderedIds.length || total !== orderedIds.length) {
    logger.warn(
      { expected: total, received: orderedIds.length },
      "Google review reorder refused: the list is not the current list"
    );
    throw new ConflictError(
      "The review list has changed since you opened it. Reload and try again."
    );
  }

  try {
    await prisma.$transaction(
      orderedIds.map((id, index) =>
        prisma.googleReview.update({ where: { id }, data: { sortOrder: index } })
      )
    );
  } catch (err) {
    // P2025: a review was deleted between the check above and the write. The
    // transaction rolled back, so answer the same 409.
    if ((err as { code?: string }).code === "P2025") {
      throw new ConflictError(
        "The review list has changed since you opened it. Reload and try again."
      );
    }
    throw err;
  }

  logger.info({ orderedIds }, "Google reviews reordered");

  return getAllGoogleReviews();
}

import { randomUUID } from "node:crypto";
import { getSignedUploadUrl } from "../lib/r2.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { getPublicUrl, deleteFile  } from "../lib/r2.js";
import { config } from "../config/env.js";
import { ConflictError, NotFoundError } from "../utils/errors.js";
import { assertUploadedVideo } from "./videoUpload.service.js";

const UPLOAD_EXPIRY_SECONDS = 30 * 60;

// Admin order first; a new video has sortOrder 0 and is the newest, so it leads.
const CUSTOMER_REVIEW_ORDER_BY = [
  { sortOrder: "asc" as const },
  { createdAt: "desc" as const },
];

export async function getCustomerReviewUploadUrl(data: {
  fileName: string;
  contentType: string;
}) {
  const safeFileName = data.fileName.replace(/[^a-zA-Z0-9.-]/g, "_");
  const key = `customer-reviews/${randomUUID()}-${safeFileName}`;

  const uploadUrl = await getSignedUploadUrl(
    "public",
    key,
    data.contentType,
    UPLOAD_EXPIRY_SECONDS
  );

  logger.info({ key }, "Generated customer review video upload URL");

  return { uploadUrl, key };
}


export async function createCustomerReview(data: {
  customerName: string;
  description: string;
  videoKey: string;
}) {
  await assertUploadedVideo(data.videoKey, "customer-reviews/");

  const videoUrl = getPublicUrl(data.videoKey);

  const review = await prisma.customerReview.create({
    data: {
      customerName: data.customerName,
      description: data.description,
      videoUrl,
    },
  });

  logger.info({ reviewId: review.id }, "Customer review created");

  return review;
}

export async function toggleCustomerReviewStatus(id: string) {
  const existing = await prisma.customerReview.findUnique({ where: { id } });

  if (!existing) {
    throw new NotFoundError("Customer review not found");
  }

  const updated = await prisma.customerReview.update({
    where: { id },
    data: { isActive: !existing.isActive },
  });

  logger.info({ reviewId: id, isActive: updated.isActive }, "Customer review status toggled");

  return updated;
}

// Whether the video may show on the wait screen while a free preview is made. The
// value is set, not flipped, so a repeated request cannot undo the admin's choice.
// The other lists of the site are not affected.
export async function setCustomerReviewWaitScreen(id: string, showOnWaitScreen: boolean) {
  try {
    const updated = await prisma.customerReview.update({
      where: { id },
      data: { showOnWaitScreen },
    });

    logger.info({ reviewId: id, showOnWaitScreen }, "Customer review wait screen choice set");

    return updated;
  } catch (err) {
    // P2025: no video with this id (never existed or deleted meanwhile).
    if ((err as { code?: string }).code === "P2025") {
      throw new NotFoundError("Customer review not found");
    }
    throw err;
  }
}

export async function deleteCustomerReview(id: string) {
  const existing = await prisma.customerReview.findUnique({ where: { id } });

  if (!existing) {
    throw new NotFoundError("Customer review not found");
  }
  const publicBase = config.r2.publicUrlBase.replace(/\/$/, "");
  const r2Key = existing.videoUrl.replace(`${publicBase}/`, "");

  await prisma.customerReview.delete({ where: { id } });

  try {
    await deleteFile("public", r2Key);
    logger.info({ reviewId: id, r2Key }, "Customer review and R2 asset deleted");
  } catch (error) {
    logger.warn({ error, reviewId: id, r2Key }, "Customer review deleted but R2 cleanup failed");
  }
}

export async function getAllCustomerReviews() {
  const reviews = await prisma.customerReview.findMany({
    orderBy: CUSTOMER_REVIEW_ORDER_BY,
  });

  return reviews;
}

export async function getActiveCustomerReviews() {
  const reviews = await prisma.customerReview.findMany({
    where: { isActive: true },
    orderBy: CUSTOMER_REVIEW_ORDER_BY,
  });

  return reviews;
}

export async function reorderCustomerReviews(orderedIds: string[]) {
  // The admin table shows every video, hidden ones too, so the list must be the
  // complete one. If another admin added or removed a video since the page
  // loaded, refuse and let the admin reload (same as reorderTeamMembers).
  const existing = await prisma.customerReview.findMany({
    where: { id: { in: orderedIds } },
    select: { id: true },
  });
  const total = await prisma.customerReview.count();

  if (existing.length !== orderedIds.length || total !== orderedIds.length) {
    logger.warn(
      { expected: total, received: orderedIds.length },
      "Video reorder refused: the list is not the current list"
    );
    throw new ConflictError(
      "The video list has changed since you opened it. Reload and try again."
    );
  }

  try {
    await prisma.$transaction(
      orderedIds.map((id, index) =>
        prisma.customerReview.update({ where: { id }, data: { sortOrder: index } })
      )
    );
  } catch (err) {
    // P2025: a video was deleted between the check above and the write. The
    // transaction rolled back, so answer the same 409.
    if ((err as { code?: string }).code === "P2025") {
      throw new ConflictError(
        "The video list has changed since you opened it. Reload and try again."
      );
    }
    throw err;
  }

  logger.info({ orderedIds }, "Customer reviews reordered");

  return prisma.customerReview.findMany({ orderBy: CUSTOMER_REVIEW_ORDER_BY });
}

import { MAX_VIDEO_BYTES } from "../config/videoUpload.js";
import { logger } from "../lib/logger.js";
import { deleteFile, getObjectInfo } from "../lib/r2.js";
import { ValidationError } from "../utils/errors.js";

/**
 * Checks a newly uploaded video before its address is saved. A file over the limit is deleted
 * from storage and refused. The folder check comes first: without it a wrong key sent with the
 * request could name, and so delete, any large file in the public bucket.
 */
export async function assertUploadedVideo(
  key: string,
  folder: "how-it-works/" | "customer-reviews/" | "comics/videos/"
): Promise<void> {
  if (!key.startsWith(folder)) {
    throw new ValidationError("That is not an uploaded video.");
  }

  const info = await getObjectInfo("public", key);
  if (!info) {
    throw new ValidationError(
      "The video did not upload. Please upload it again."
    );
  }

  if (info.contentLength > MAX_VIDEO_BYTES) {
    try {
      await deleteFile("public", key);
    } catch (err) {
      logger.warn({ err, key }, "Failed to delete an oversized video from R2");
    }
    throw new ValidationError(
      "Video must be under 150 MB. Please compress it and upload it again."
    );
  }
}

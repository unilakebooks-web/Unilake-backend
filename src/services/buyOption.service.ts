import { randomUUID } from "node:crypto";
import type { BuyOptionKey } from "../generated/prisma/client.js";
import { deleteFile, getPublicUrl, getSignedUploadUrl } from "../lib/r2.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { optimiseNewUpload, saveOptimised } from "./imageUpload.service.js";
import type { UpdateBuyOptionInput } from "../validators/buyOption.schema.js";

const UPLOAD_EXPIRY_SECONDS = 15 * 60;
const FOLDER = "buy-options";

/** What the Buy window shows and the admin edits: only what was saved, so a missing row is a built-in card. */
export async function getBuyOptionCards() {
  const rows = await prisma.buyOptionCard.findMany({
    select: { key: true, title: true, text: true, imageUrl: true },
  });
  return rows;
}

export async function getBuyOptionUploadUrl(data: {
  fileName: string;
  contentType: string;
}) {
  const safeFileName = data.fileName.replace(/[^a-zA-Z0-9.-]/g, "_");
  const key = `${FOLDER}/${randomUUID()}-${safeFileName}`;

  const uploadUrl = await getSignedUploadUrl(
    "public",
    key,
    data.contentType,
    UPLOAD_EXPIRY_SECONDS
  );

  logger.info({ key }, "Generated buy option picture upload URL");

  return { uploadUrl, key };
}

/**
 * Saves one card. Only the fields sent are touched; the first save creates the row.
 * The picture arrives as an R2 key and is stored as its public URL; a replaced or removed
 * picture is deleted after the row is saved (best effort, as for team member photos).
 */
export async function updateBuyOptionCard(
  key: BuyOptionKey,
  data: UpdateBuyOptionInput
) {
  const existing = await prisma.buyOptionCard.findUnique({ where: { key } });

  const fields: { title?: string | null; text?: string | null; imageUrl?: string | null } = {};
  if (data.title !== undefined) fields.title = data.title;
  if (data.text !== undefined) fields.text = data.text;

  let oldR2Key: string | null = null;
  const image = await optimiseNewUpload(data.imageKey, FOLDER, existing?.imageUrl);
  const imageKey = image?.key ?? data.imageKey;
  if (imageKey !== undefined) {
    const newImageUrl = imageKey === null ? null : getPublicUrl(imageKey);
    fields.imageUrl = newImageUrl;
    if (existing?.imageUrl && existing.imageUrl !== newImageUrl) {
      const publicBase = config.r2.publicUrlBase.replace(/\/$/, "");
      oldR2Key = existing.imageUrl.replace(`${publicBase}/`, "");
    }
  }

  const saved = await saveOptimised(
    image,
    prisma.buyOptionCard.upsert({
      where: { key },
      create: { key, ...fields },
      update: fields,
      select: { key: true, title: true, text: true, imageUrl: true },
    })
  );

  if (oldR2Key) {
    try {
      await deleteFile("public", oldR2Key);
    } catch (error) {
      logger.warn({ error, key, oldR2Key }, "Failed to delete old buy option picture from R2");
    }
  }

  logger.info({ key, updatedFields: Object.keys(fields) }, "Buy option card saved");

  return saved;
}

import { randomUUID } from "node:crypto";
import {
  deleteFile,
  getKeyFromPublicUrl,
  getPublicUrl,
  getSignedUploadUrl,
} from "../lib/r2.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { assertUploadedVideo } from "./videoUpload.service.js";
import { config } from "../config/env.js";
import {
  deleteUploadedFiles,
  optimiseUploadedImages,
} from "./imageUpload.service.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../utils/errors.js";
import type {
  AdminComicFilterQueryInput,
  ComicFilterQueryInput,
  CreateComicInput,
  GetComicVideoUploadUrlInput,
  GetLoraUploadUrlInput,
  UpdateComicPricingInput,
  UpdateComicStatusInput,
  UploadThumbnailsBatchInput,
} from "../validators/comic.schema.js";
import { Prisma } from "../generated/prisma/client.js";
import type { UpdateComicInput } from "../validators/comic.schema.js";
import { RETIRED_COMIC_MESSAGE, assertComicNotRetired } from "./retiredComicGuard.js";
import {
  findSlugOwner,
  generateFreeComicSlug,
  hasControlCharacter,
  isUuidShaped,
  normalizeSlug,
} from "../lib/comicSlug.js";
import {
  deleteEligibilityForComics,
  monthRuleReason,
  retireComic,
} from "./comicRetire.service.js";

// The order customers see on the home page, Our Books and Explore more books: the
// admin's arrangement first. createdAt and id only break ties (two comics created
// at the same moment can read the same smallest number), so the order is always
// deterministic. The admin's Arrange Books screen sorts with the same rule: keep
// both in step.
const COMIC_ORDER_BY = [
  { sortOrder: "asc" as const },
  { createdAt: "desc" as const },
  { id: "asc" as const },
];

// Where a new book appears (D-032): at the TOP, the same as the site's newest-first
// order before the admin could arrange anything. Change this one constant to put
// new books at the bottom instead.
const NEW_COMIC_POSITION: "top" | "bottom" = "top";

// A key some book already stores is not an upload: converting it would delete the
// file that book shows. Only fresh keys (never a stored URL) reach this.
async function assertNotStored(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  const stored = await prisma.comic.count({
    where: { coverThumbnailUrls: { hasSome: keys.map(getPublicUrl) } },
  });
  if (stored > 0) {
    throw new ValidationError(
      "An uploaded image is not valid. Please upload it again."
    );
  }
}

async function nextComicSortOrder(tx: Prisma.TransactionClient) {
  const edge = await tx.comic.aggregate({
    _min: { sortOrder: true },
    _max: { sortOrder: true },
  });
  if (NEW_COMIC_POSITION === "top") return (edge._min.sortOrder ?? 1) - 1;
  return (edge._max.sortOrder ?? -1) + 1;
}

/**
 * Accepts either a raw R2 key or a full public URL and always returns a key.
 *
 * Thumbnails are the only asset stored as an ARRAY, which means updating them
 * requires the client to re-send the entries it wants to KEEP. Those come back
 * from GET as full URLs, so tolerating both forms here lets the frontend send
 * exactly what it received (minus whatever it is deleting) instead of having to
 * know R2_PUBLIC_URL_BASE and reverse the conversion itself - a mismatch there
 * would silently produce doubled URLs.
 *
 * Kept local deliberately. r2.getKeyFromPublicUrl() is reserved for the SD
 * worker: it assumes its input is always a URL, whereas this one handles
 * untrusted client input that may legitimately be either form.
 */
const normalizeThumbnailInput = (input: string): string => {
  const publicBase = config.r2.publicUrlBase.replace(/\/$/, "");
  const prefix = `${publicBase}/`;

  return input.startsWith(prefix) ? input.slice(prefix.length) : input;
};

// One slug writer at a time. A comic slug must be free in two tables (comics.slug and
// comic_slug_history.oldSlug) and no database constraint spans both, so every write that takes a
// slug first takes this lock (released at commit), then checks, then writes.
const COMIC_SLUG_LOCK_KEY = "comic-slug";
const COMIC_SLUG_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 };

/** Where optimised cover thumbnails are stored, and where their raw uploads are put (see generateThumbnailUploadUrl). */
const THUMBNAIL_FOLDER = "comics/thumbnails";
const THUMBNAIL_RAW_PREFIX = "comics/temp/";

/**
 * Throws a 400 when any of the given theme ids does not exist.
 *
 * Without this, `connect` / `set` on a missing theme fails inside Prisma with
 * a P2025 that surfaces as an opaque 500. A theme can legitimately vanish
 * between the admin loading the form and saving it (deleted in another tab),
 * so this is a user-facing error, not a programming one.
 *
 * `ids` is already de-duplicated by the Zod schema, so the count comparison is
 * exact.
 */
const assertThemesExist = async (ids: string[]): Promise<void> => {
  const found = await prisma.theme.count({ where: { id: { in: ids } } });
  if (found !== ids.length) {
    throw new ValidationError(
      "One or more selected themes no longer exist. Refresh the page and pick again."
    );
  }
};

/** Shape every comic response uses for its themes - alphabetical, id + name. */
const THEMES_SELECT = {
  select: { id: true, name: true },
  orderBy: { name: "asc" },
} as const;

export const generateThumbnailUploadUrl = async (
  fileName: string,
  contentType: string
) => {
  const safeFileName = fileName.replace(/[^a-zA-Z0-9.-]/g, "_");

  const key = `comics/temp/${randomUUID()}-${safeFileName}`;

  logger.info(
    { key, contentType },
    "Requesting presigned URL for comic thumbnail"
  );

  const uploadUrl = await getSignedUploadUrl("public", key, contentType, 900);

  return { uploadUrl, key };
};

// Longer than the 15-minute thumbnail window: the admin UI caps videos at 150 MB
// and that can take a while to PUT on a slow connection. The URL only authorizes
// a single write to one UUID key, so a longer window costs nothing.
const COMIC_VIDEO_UPLOAD_EXPIRY_SECONDS = 30 * 60;

/**
 * Presigned PUT for a comic's optional promo video.
 *
 * Comic-agnostic by design, exactly like the thumbnail and LoRA equivalents:
 * the key is UUID-based, so no comicId is needed to issue it and nothing is
 * written to the DB here. The comic only learns about the file when the admin
 * PATCHes the returned key back as `videoKey`.
 */
export const generateComicVideoUploadUrl = async (
  fileName: GetComicVideoUploadUrlInput["fileName"],
  contentType: GetComicVideoUploadUrlInput["contentType"]
) => {
  const safeFileName = fileName.replace(/[^a-zA-Z0-9.-]/g, "_");

  const key = `comics/videos/${randomUUID()}-${safeFileName}`;

  logger.info(
    { key, contentType },
    "Requesting presigned URL for comic preview video"
  );

  const uploadUrl = await getSignedUploadUrl(
    "public",
    key,
    contentType,
    COMIC_VIDEO_UPLOAD_EXPIRY_SECONDS
  );

  return { uploadUrl, key };
};

/**
 * Presigned PUT for a comic's share image (the picture shown when its link is shared). Copy of
 * getBlogUploadUrl: it also returns `publicUrl`, so the admin can preview the image straight away.
 */
export const generateComicOgImageUploadUrl = async (data: {
  fileName: string;
  contentType: string;
}) => {
  const safeFileName = data.fileName.replace(/[^a-zA-Z0-9.-]/g, "_");
  const key = `comics/og/${randomUUID()}-${safeFileName}`;

  const uploadUrl = await getSignedUploadUrl(
    "public",
    key,
    data.contentType,
    900
  );

  logger.info({ key }, "Generated comic share image upload URL");

  return { uploadUrl, key, publicUrl: getPublicUrl(key) };
};

export const createComic = async (data: CreateComicInput) => {
  // Optimised files written for this request; removed again if the comic is not saved.
  let optimisedKeys: string[] = [];
  try {
    logger.info(
      { title: data.title },
      "Attempting to create new comic catalogue item..."
    );

    // themeIds is not a column - it becomes the comic <-> theme links below.
    // slug is not a plain column either: it is chosen (or generated) inside the transaction.
    const { thumbnailKeys, pricing, loraKey, themeIds, slug: requestedSlug, ...restData } = data;
    await assertThemesExist(themeIds);
    // Create only ever receives fresh keys today, but normalizing here keeps
    // create and update behaving identically for any future caller.
    // Each new thumbnail is shrunk to a web-sized WebP first (R2 work, so before
    // the transaction). The raw uploads are deleted once the comic is saved.
    await assertNotStored(thumbnailKeys.map(normalizeThumbnailInput));
    const optimised = await optimiseUploadedImages(
      thumbnailKeys.map(normalizeThumbnailInput),
      THUMBNAIL_FOLDER,
      THUMBNAIL_RAW_PREFIX
    );
    optimisedKeys = optimised.map((o) => o.key);
    const coverThumbnailUrls = optimised.map((o) => getPublicUrl(o.key));

    const newComic = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${COMIC_SLUG_LOCK_KEY}))`;
      // The admin's slug when sent (taken by a comic or an old address: 409), else made from the title.
      if (requestedSlug !== undefined && (await findSlugOwner(tx, requestedSlug))) {
        throw new ConflictError(
          "This slug is already used by another comic, or was one of its old addresses. Pick another slug."
        );
      }
      const slug = requestedSlug ?? (await generateFreeComicSlug(tx, restData.title));
      const sortOrder = await nextComicSortOrder(tx);

      const comic = await tx.comic.create({
        data: {
          ...restData,
          slug,
          sortOrder,
          coverThumbnailUrls,
          status: "DRAFT",
          themes: { connect: themeIds.map((id) => ({ id })) },
          ...(loraKey !== undefined && { loraFileUrl: loraKey }),
        },
      });

      // Step B: Bulk-insert the pricing rules linked to the new comic's ID
      await tx.pricingRule.createMany({
        data: pricing.map((p) => ({
          comicId: comic.id,
          countryId: p.countryId,
          coverType: p.coverType,
          mrp: p.mrp,
          price: p.price,
        })),
      });
      return comic;
    }, COMIC_SLUG_TRANSACTION_OPTIONS);

    await deleteUploadedFiles(optimised.map((o) => o.originalKey));

    logger.info(
      { comicId: newComic.id },
      "Successfully created draft comic with pricing rules"
    );
    return newComic;
  } catch (error: any) {
    logger.error({ err: error, data }, "Failed to create comic in database");
    await deleteUploadedFiles(optimisedKeys);

    if (error.code === "P2002") {
      throw new ConflictError(
        "A pricing rule conflict occurred, or a comic with this parameter exists."
      );
    }

    throw error;
  }
};

/**
 * Saves a comic together with a new slug. The slug it had is kept in comic_slug_history, so the old
 * address keeps working for good (it redirects to the new one). Rules, all under the slug lock:
 * a slug held by ANOTHER comic, as its slug or as an old address, is a 409 (it would take over that
 * comic's links); this comic's own old address is allowed and its history row is removed (the
 * address is current again). No Redis or R2 work in here: that is done before and after.
 */
async function updateComicWithNewSlug(
  comicId: string,
  newSlug: string,
  updateData: Prisma.ComicUpdateInput
) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${COMIC_SLUG_LOCK_KEY}))`;

    const owner = await findSlugOwner(tx, newSlug);
    if (owner && owner.comicId !== comicId) {
      throw new ConflictError(
        "This slug is already used by another comic, or was one of its old addresses. Pick another slug."
      );
    }
    if (owner?.source === "history") {
      await tx.comicSlugHistory.delete({ where: { oldSlug: newSlug } });
    }

    // Read again under the lock: the slug the comic has now is the one to remember.
    const current = await tx.comic.findUnique({
      where: { id: comicId },
      select: { slug: true },
    });
    if (current?.slug && current.slug !== newSlug) {
      await tx.comicSlugHistory.create({
        data: { oldSlug: current.slug, comicId },
      });
    }

    return tx.comic.update({
      where: { id: comicId },
      data: { ...updateData, slug: newSlug },
    });
  }, COMIC_SLUG_TRANSACTION_OPTIONS);
}

export const updateComic = async (comicId: string, data: UpdateComicInput) => {
  // Retired comics (feature 6) can no longer be changed.
  await assertComicNotRetired(comicId);
  // Optimised files written for this request; removed again if the update is not saved.
  let optimisedKeys: string[] = [];
  try {
    const comic = await prisma.comic.findUnique({ where: { id: comicId } });

    if (!comic) {
      throw new NotFoundError("Comic not found.");
    }

    // Before any other file work, so a refused video leaves the save with nothing to undo.
    if (data.videoKey && getPublicUrl(data.videoKey) !== comic.previewVideoUrl) {
      await assertUploadedVideo(data.videoKey, "comics/videos/");
    }

    const updateData: Prisma.ComicUpdateInput = {};
    let oldR2KeysToDelete: string[] = [];
    let rawUploadsToDiscard: string[] = [];

    if (data.title !== undefined) updateData.title = data.title;
    if (data.genderTags !== undefined) updateData.genderTags = data.genderTags;
    if (data.pageCount !== undefined) updateData.pageCount = data.pageCount;
    if (data.freePreviewPages !== undefined) updateData.freePreviewPages = data.freePreviewPages;
    if (data.loraStrength !== undefined) updateData.loraStrength = data.loraStrength;
    if (data.loraKey !== undefined) updateData.loraFileUrl = data.loraKey;
    // Alt text lines up with the covers by position, so it can never be longer than the covers the
    // comic will have after this save. Checked before any image work below.
    const coverCount = data.thumbnailKeys?.length ?? comic.coverThumbnailUrls.length;
    if (data.coverThumbnailAlts !== undefined) {
      if (data.coverThumbnailAlts.length > coverCount) {
        throw new ValidationError(
          `There are more alt texts (${data.coverThumbnailAlts.length}) than covers (${coverCount}).`
        );
      }
      updateData.coverThumbnailAlts = data.coverThumbnailAlts;
    } else if (comic.coverThumbnailAlts.length > coverCount) {
      // Covers were removed and no new alt list was sent: drop the alt texts left without a cover.
      updateData.coverThumbnailAlts = comic.coverThumbnailAlts.slice(0, coverCount);
    }
    if (data.thumbnailKeys !== undefined) {
      // Entries may arrive as freshly-uploaded keys OR as URLs the client is
      // re-sending to keep. Normalizing both to keys first means the diff below
      // compares like with like, so a kept thumbnail is never seen as removed.
      //
      // Only the freshly-uploaded ones (a key, not a stored URL) are optimised;
      // the ones being kept stay as they are, so a reorder or a delete does not
      // redo every thumbnail.
      //
      // An entry is "kept" when it is a URL under the current base, or exactly one of
      // the comic's stored thumbnails whatever its address (an older host, an inline
      // image): that one is neither a new upload nor ours to delete.
      const keepPrefix = `${config.r2.publicUrlBase.replace(/\/$/, "")}/`;
      const isKept = (entry: string) =>
        entry.startsWith(keepPrefix) || comic.coverThumbnailUrls.includes(entry);
      const freshKeys = [
        ...new Set(data.thumbnailKeys.filter((entry) => !isKept(entry))),
      ];
      await assertNotStored(freshKeys);
      const optimised = await optimiseUploadedImages(
        freshKeys,
        THUMBNAIL_FOLDER,
        THUMBNAIL_RAW_PREFIX
      );
      rawUploadsToDiscard = optimised.map((o) => o.originalKey);
      optimisedKeys = optimised.map((o) => o.key);
      const optimisedKeyFor = new Map(optimised.map((o) => [o.originalKey, o.key]));
      const newUrls = data.thumbnailKeys.map((entry) =>
        comic.coverThumbnailUrls.includes(entry)
          ? entry
          : getPublicUrl(optimisedKeyFor.get(entry) ?? normalizeThumbnailInput(entry))
      );
      updateData.coverThumbnailUrls = newUrls;
      if (data.coverThumbnailAlts === undefined) {
        // No alt list was sent, so each alt text follows its picture: a reorder, a delete or a
        // replaced cover must not leave the old position's text on another image. New uploads get none.
        const altByUrl = new Map<string, string>();
        comic.coverThumbnailUrls.forEach((url, i) => {
          if (!altByUrl.has(url)) altByUrl.set(url, comic.coverThumbnailAlts[i] ?? "");
        });
        const followed = newUrls.map((url) => altByUrl.get(url) ?? "");
        while (followed.length > 0 && followed[followed.length - 1] === "") followed.pop();
        updateData.coverThumbnailAlts = followed;
      }

      const publicBase = config.r2.publicUrlBase.replace(/\/$/, "");
      const removedUrls = comic.coverThumbnailUrls.filter((u) => !newUrls.includes(u));
      oldR2KeysToDelete = removedUrls
        .filter((u) => u.startsWith(`${publicBase}/`))
        .map((u) => u.replace(`${publicBase}/`, ""));
    }
    if (data.videoKey !== undefined) {
      // Scalar, so the contract is simpler than thumbnailKeys': omitted means
      // unchanged, a key means replace, null means remove. It is never asked to
      // accept a URL the client is re-sending to keep, which is why this skips
      // normalizeThumbnailInput - that helper exists only for the array's
      // send-back-what-you-keep semantics.
      const newVideoUrl =
        data.videoKey === null ? null : getPublicUrl(data.videoKey);
      updateData.previewVideoUrl = newVideoUrl;

      // The old≠new guard is load-bearing, not defensive: without it, saving the
      // same key twice would delete the very file the row still points at.
      // getKeyFromPublicUrl is safe here because its input is always a URL this
      // service wrote, never untrusted client input.
      if (comic.previewVideoUrl && comic.previewVideoUrl !== newVideoUrl) {
        oldR2KeysToDelete.push(getKeyFromPublicUrl(comic.previewVideoUrl));
      }
    }
    if (data.description !== undefined) updateData.description = data.description;
    // `!== undefined` rather than truthiness, so an explicit null clears the
    // override and the page falls back to title/description again.
    if (data.metaTitle !== undefined) updateData.metaTitle = data.metaTitle;
    if (data.metaDescription !== undefined)
      updateData.metaDescription = data.metaDescription;
    // SEO. Same rules as the meta fields above: null (or an empty string, turned into
    // null by the validator) clears the field.
    if (data.ogTitle !== undefined) updateData.ogTitle = data.ogTitle;
    if (data.ogDescription !== undefined)
      updateData.ogDescription = data.ogDescription;
    if (data.ogImageKey !== undefined) {
      // Same contract as Blog.coverImageKey: omitted = unchanged, a key = replace, null = clear.
      // The old file is deleted after the save, and only when the address really changed, so an
      // admin form that resends the stored key never deletes the live file.
      const newOgImageUrl =
        data.ogImageKey === null ? null : getPublicUrl(data.ogImageKey);
      updateData.ogImageUrl = newOgImageUrl;
      if (comic.ogImageUrl && comic.ogImageUrl !== newOgImageUrl) {
        oldR2KeysToDelete.push(getKeyFromPublicUrl(comic.ogImageUrl));
      }
    }
    // The address changes below, inside one transaction with its history row.
    const slugChange =
      data.slug !== undefined && data.slug !== comic.slug ? data.slug : undefined;
    // `set`, not `connect`: the sent list REPLACES the comic's themes, so a
    // theme the admin un-ticked is unlinked rather than kept.
    if (data.themeIds !== undefined) {
      await assertThemesExist(data.themeIds);
      updateData.themes = { set: data.themeIds.map((id) => ({ id })) };
    }
    if (data.ageGroups !== undefined) updateData.ageGroups = data.ageGroups;
    if (data.isBestseller !== undefined) updateData.isBestseller = data.isBestseller;
    // if (data.generationPrompt !== undefined)
    //   updateData.generationPrompt = data.generationPrompt;
    // if (data.generationNegativePrompt !== undefined)
    //   updateData.generationNegativePrompt = data.generationNegativePrompt;

    // A changed address is written with its history row; otherwise a plain update.
    const slugUpdated =
      slugChange !== undefined
        ? await updateComicWithNewSlug(comicId, slugChange, updateData)
        : undefined;
    const updatedComic = slugUpdated ?? await prisma.comic.update({
      where: { id: comicId },
      data: updateData,
    });

    for (const oldR2Key of oldR2KeysToDelete) {
      try {
        await deleteFile("public", oldR2Key);
        logger.info({ comicId, oldR2Key }, "Old comic thumbnail deleted from R2");
      } catch (error) {
        logger.warn({ error, comicId, oldR2Key }, "Failed to delete old comic thumbnail from R2");
      }
    }
    await deleteUploadedFiles(rawUploadsToDiscard);
    logger.info(
      { comicId, updatedFields: Object.keys(updateData) },
      "Successfully updated comic"
    );

    return updatedComic;
  } catch (error: any) {
    logger.error({ err: error, comicId }, "Failed to update comic");
    await deleteUploadedFiles(optimisedKeys);
    throw error;
  }
};

export async function deleteComic(comicId: string) {
  const comic = await prisma.comic.findUnique({
    where: { id: comicId },
    include: {
      pages: {
        select: { artworkUrl: true, maskUrl: true },
      },
      _count: {
        select: { orderSessions: true },
      },
    },
  });

  if (!comic) {
    throw new NotFoundError("Comic not found.");
  }

  if (comic.status === "PUBLISHED") {
    throw new ConflictError(
      "Cannot delete a published comic. Unpublish it first."
    );
  }

  // A sample session of any status still has its pages and files until the cleanup sweep removes
  // them, and its comic link cannot be deleted from under it.
  const [liveSamples, endedSamples] = await Promise.all([
    prisma.orderSession.count({
      where: { comicId, isSample: true, expiresAt: { gt: new Date() } },
    }),
    prisma.orderSession.count({
      where: { comicId, isSample: true, expiresAt: { lte: new Date() } },
    }),
  ]);

  if (liveSamples > 0) {
    throw new ConflictError(
      `Cannot delete this comic: ${liveSamples} sample book(s) of it are still live. Discard them on the Sample Books page, or wait until they end; their files are cleaned up a few minutes later.`
    );
  }

  if (endedSamples > 0) {
    throw new ConflictError(
      `Cannot delete this comic: ${endedSamples} sample book(s) of it are being cleaned up. Try again in a few minutes.`
    );
  }

  // Check for active (non-terminal) order sessions
  const activeSessionCount = await prisma.orderSession.count({
    where: {
      comicId,
      status: {
        notIn: ["COMPLETED", "FAILED"],
      },
      // An abandoned checkout whose files were deleted (feature 6) is no longer active: nothing can use it.
      NOT: {
        filesDeletedAt: { not: null },
        OR: [{ order: { is: null } }, { order: { is: { status: "CREATED" } } }],
      },
    },
  });

  if (activeSessionCount > 0) {
    throw new ConflictError(
      `Cannot delete this comic: it has ${activeSessionCount} active order session(s). Wait for them to complete or fail first.`
    );
  }

  // Automatic data deletion (feature 6): the 30-day rule, and retire for a comic that has sessions or orders.
  if (comic.retiredAt) {
    throw new ConflictError("This comic is already retired; its files are being deleted.");
  }
  const monthReason = monthRuleReason(comic, new Date());
  if (monthReason) {
    throw new ConflictError(`Cannot delete this comic: ${monthReason}.`);
  }
  if (comic._count.orderSessions > 0) {
    const eligibility = (
      await deleteEligibilityForComics(
        [
          {
            id: comic.id,
            status: comic.status,
            unpublishedAt: comic.unpublishedAt,
            retiredAt: comic.retiredAt,
            filesDeletedAt: comic.filesDeletedAt,
          },
        ],
        new Date()
      )
    ).get(comicId);
    if (!eligibility?.canDelete) {
      throw new ConflictError(`Cannot delete this comic: ${eligibility?.reason ?? "it is not eligible"}.`);
    }
    await retireComic(comicId, new Date());
    logger.info({ comicId }, "Comic retired; its files are deleted by the books deletion sweep");
    return;
  }

  // Collect ALL R2 keys we'll clean up BEFORE the DB delete - thumbnails plus
  // every page's artwork and mask. Nothing hits R2 yet; this is just planning.
  const publicBase = config.r2.publicUrlBase.replace(/\/$/, "");
  const thumbnailKeys = comic.coverThumbnailUrls.map((url) =>
    url.replace(`${publicBase}/`, "")
  );
  const pageAssetKeys = comic.pages.flatMap((p) =>
    [p.artworkUrl, p.maskUrl]
      .filter((url): url is string => Boolean(url))
      .map((url) => url.replace(`${publicBase}/`, ""))
  );
  // The promo video is nullable and most comics have none, so this is usually
  // empty. It still has to be swept: a video can be up to 150 MB, and nothing else
  // in the system would ever reference it again once the comic row is gone.
  const videoKeys = comic.previewVideoUrl
    ? [comic.previewVideoUrl.replace(`${publicBase}/`, "")]
    : [];
  const shareImageKeys = comic.ogImageUrl
    ? [comic.ogImageUrl.replace(`${publicBase}/`, "")]
    : [];

  // DB delete is the moment of truth. If it throws, we haven't touched R2 -
  // caller sees an error and the comic + all its assets stay intact, exactly
  // recoverable by retrying the delete. Pages cascade-delete in the DB via
  // the schema's onDelete: Cascade. (Audit 8.15 - DB first, R2 second.)
  await prisma.comic.delete({ where: { id: comicId } });

  // Best-effort R2 cleanup AFTER the DB delete succeeded. Failures here mean
  // orphaned files (wasted storage) but never rows pointing at 404s.
  for (const key of thumbnailKeys) {
    try {
      await deleteFile("public", key);
      logger.info({ comicId, key }, "Deleted comic thumbnail from R2");
    } catch (error) {
      logger.warn(
        { error, comicId, key },
        "Failed to delete comic thumbnail from R2 after DB delete, orphaned file"
      );
    }
  }

  for (const key of pageAssetKeys) {
    try {
      await deleteFile("public", key);
      logger.info({ comicId, key }, "Deleted page asset from R2");
    } catch (error) {
      logger.warn(
        { error, comicId, key },
        "Failed to delete page asset from R2 after DB delete, orphaned file"
      );
    }
  }

  for (const key of shareImageKeys) {
    try {
      await deleteFile("public", key);
      logger.info({ comicId, key }, "Deleted comic share image from R2");
    } catch (error) {
      logger.warn(
        { error, comicId, key },
        "Failed to delete comic share image from R2 after DB delete, orphaned file"
      );
    }
  }

  for (const key of videoKeys) {
    try {
      await deleteFile("public", key);
      logger.info({ comicId, key }, "Deleted comic preview video from R2");
    } catch (error) {
      logger.warn(
        { error, comicId, key },
        "Failed to delete comic preview video from R2 after DB delete, orphaned file"
      );
    }
  }

  logger.info(
    {
      comicId,
      thumbnailCount: thumbnailKeys.length,
      pageAssetCount: pageAssetKeys.length,
      videoCount: videoKeys.length,
    },
    "Comic deleted (pages + bubbles cascade-deleted, R2 assets swept)"
  );
}

export const updateComicPricing = async (
  comicId: string,
  data: UpdateComicPricingInput
) => {
  // Retired comics (feature 6) can no longer be changed.
  await assertComicNotRetired(comicId);
  try {
    logger.info(
      { comicId },
      "Executing full-replace of comic pricing rules..."
    );

    const updatedComic = await prisma.$transaction(async (tx) => {
      const existingComic = await tx.comic.findUnique({
        where: { id: comicId },
      });

      if (!existingComic) {
        throw new NotFoundError("Comic not found.");
      }

      await tx.pricingRule.deleteMany({
        where: { comicId },
      });

      await tx.pricingRule.createMany({
        data: data.pricing.map((p) => ({
          comicId,
          countryId: p.countryId,
          coverType: p.coverType,
          mrp: p.mrp,
          price: p.price,
        })),
      });

      return tx.comic.findUnique({
        where: { id: comicId },
        include: { pricingRules: true },
      });
    });

    logger.info({ comicId }, "Successfully replaced comic pricing rules");
    return updatedComic;
  } catch (error: any) {
    logger.error({ err: error, comicId }, "Failed to replace pricing rules");
    throw error;
  }
};

export const getComicPricing = async (comicId: string) => {
  try {
    logger.debug({ comicId }, "Fetching pricing rules for comic...");

    const comicExists = await prisma.comic.findUnique({
      where: { id: comicId },
      select: { id: true },
    });

    if (!comicExists) {
      throw new NotFoundError("Comic not found.");
    }

    const pricingRules = await prisma.pricingRule.findMany({
      where: { comicId },
      include: {
        country: {
          select: {
            id: true,
            name: true,
            code: true,
            currencyCode: true,
            flagUrl: true,
          },
        },
      },
      orderBy: {
        country: {
          name: "asc",
        },
      },
    });

    return pricingRules;
  } catch (error: any) {
    logger.error(
      { err: error, comicId },
      "Failed to fetch comic pricing rules"
    );
    throw error;
  }
};

export const updateComicStatus = async (
  comicId: string,
  data: UpdateComicStatusInput
) => {
  try {
    logger.info(
      { comicId, targetStatus: data.status },
      "Attempting to update comic status..."
    );

    const comic = await prisma.comic.findUnique({
      where: { id: comicId },
      include: { pricingRules: true },
    });

    if (!comic) {
      throw new NotFoundError("Comic not found.");
    }

    // Retired comics (feature 6) can no longer be changed; checked first so the reason is the real one.
    if (comic.retiredAt) {
      throw new ConflictError(RETIRED_COMIC_MESSAGE);
    }

    if (data.status === "PUBLISHED") {
      if (comic.coverThumbnailUrls.length === 0) {
        throw new ValidationError(
          "Cannot publish comic: at least one cover thumbnail is required."
        );
      }

      if (comic.pricingRules.length === 0) {
        throw new ValidationError(
          "Cannot publish comic: At least one pricing rule is required."
        );
      }
    }

    // Automatic data deletion (feature 6): `unpublishedAt` starts the 30 days after which an unpublished comic can be
    // deleted. Set when a published comic stops being published, or when a comic moves into UNPUBLISHED without a
    // date; cleared on publish; a same-status patch and any other edit never reset it. The write is guarded on
    // `retiredAt` in the same statement, so a publish racing a retire cannot win.
    const leavingPublished = comic.status === "PUBLISHED" && data.status !== "PUBLISHED";
    const intoUnpublished =
      data.status === "UNPUBLISHED" && comic.status !== "UNPUBLISHED" && comic.unpublishedAt === null;
    let unpublishedAt: Date | null | undefined; // undefined = leave as it is
    if (data.status === "PUBLISHED") unpublishedAt = null;
    else if (leavingPublished || intoUnpublished) unpublishedAt = new Date();
    const { count } = await prisma.comic.updateMany({
      where: { id: comicId, retiredAt: null },
      data: {
        status: data.status,
        ...(unpublishedAt !== undefined ? { unpublishedAt } : {}),
      },
    });
    if (count === 0) {
      throw new ConflictError(RETIRED_COMIC_MESSAGE);
    }
    const updatedComic = await prisma.comic.findUniqueOrThrow({ where: { id: comicId } });

    logger.info(
      { comicId, newStatus: updatedComic.status },
      "Successfully updated comic status"
    );
    return updatedComic;
  } catch (error: any) {
    logger.error({ err: error, comicId }, "Failed to update comic status");
    throw error;
  }
};

/**
 * Gender / age / theme filters, shared by the public and admin lists.
 *
 * Each filter is a list. Within one filter a comic matches if it has ANY of
 * the values (`hasSome` / `some`); across filters every given filter must
 * match, because they are separate keys of the same where object.
 */
const buildTagFilters = (
  filters: ComicFilterQueryInput | AdminComicFilterQueryInput
): Prisma.ComicWhereInput => {
  const where: Prisma.ComicWhereInput = {};

  if (filters.gender?.length) {
    where.genderTags = { hasSome: filters.gender };
  }

  if (filters.ageGroup?.length) {
    where.ageGroups = { hasSome: filters.ageGroup };
  }

  if (filters.themeId?.length) {
    where.themes = { some: { id: { in: filters.themeId } } };
  }

  return where;
};

export const getPublicComicsList = async (filters: ComicFilterQueryInput) => {
  const where: Prisma.ComicWhereInput = {
    status: "PUBLISHED",
    ...buildTagFilters(filters),
  };

  if (filters.search !== undefined && filters.search.trim() !== "") {
    where.title = {
      contains: filters.search.trim(),
      mode: "insensitive",
    };
  }

  const comics = await prisma.comic.findMany({
    where,
    select: {
      id: true,
      title: true,
      description: true,
      genderTags: true,
      ageGroups: true,
      isBestseller: true,
      // Real page count - see withRealPageCount.
      _count: { select: { pages: true } },
      coverThumbnailUrls: true,
      // SEO: the readable address, the date for the sitemap, and the covers' alt text.
      slug: true,
      updatedAt: true,
      coverThumbnailAlts: true,
      themes: THEMES_SELECT,
      pricingRules: {
        select: {
          mrp: true,
          price: true,
          coverType: true,
          country: {
            select: {
              code: true,
              name: true,
              flagUrl: true,
              currencyCode: true,
            },
          },
        },
      },
    },
    // The admin's arrangement (Comic.sortOrder). The Bestseller flag is only a
    // badge and does not move a book. This single ordering drives every
    // storefront listing - the home page grid, /comic, and the "Explore More
    // Books" picks on a comic page - so they always agree.
    orderBy: COMIC_ORDER_BY,
  });

  return comics.map(withRealPageCount);
};

/**
 * Storefront `pageCount` is the number of pages the comic actually has.
 * `Comic.pageCount` is the admin's planned total - it drives the admin's
 * "30 of 32 pages created" progress and publish checklist - and can disagree
 * with reality, so customers are never shown it.
 */
function withRealPageCount<T extends { _count: { pages: number } }>({
  _count,
  ...comic
}: T): Omit<T, "_count"> & { pageCount: number } {
  return { ...comic, pageCount: _count.pages };
}

/**
 * Which comic a public address names. A UUID-shaped value is an id; anything else is a slug
 * (lower-cased, so /comic/My-Book still finds my-book and the page can redirect to the canonical
 * form) and, when no comic has it, an old slug from comic_slug_history. Null when nothing matches.
 * The PUBLISHED filter is applied by the caller, so an old address of an unpublished comic is a
 * 404 exactly like its id is.
 */
async function resolvePublicComicWhere(
  idOrSlug: string
): Promise<Prisma.ComicWhereInput | null> {
  // A NUL would reach Postgres as text and raise an encoding error (500); no slug or id holds one.
  if (hasControlCharacter(idOrSlug)) return null;
  if (isUuidShaped(idOrSlug)) return { id: idOrSlug.toLowerCase() };

  const slug = normalizeSlug(idOrSlug);
  const bySlug = await prisma.comic.findUnique({
    where: { slug },
    select: { id: true },
  });
  if (bySlug) return { id: bySlug.id };

  const old = await prisma.comicSlugHistory.findUnique({
    where: { oldSlug: slug },
    select: { comicId: true },
  });
  return old ? { id: old.comicId } : null;
}

// The param is a comic id, the current slug or an old slug (see resolvePublicComicWhere). The
// session code and the tests call this with ids, which behave as before.
export const getPublicComicDetails = async (comicIdOrSlug: string) => {
  const idWhere = await resolvePublicComicWhere(comicIdOrSlug);
  if (!idWhere) {
    throw new NotFoundError("Comic not found or not available.");
  }

  const comic = await prisma.comic.findFirst({
    where: {
      ...idWhere,
      status: "PUBLISHED",
    },
    select: {
      id: true,
      // SEO. `slug` is always the CURRENT slug, even when the request used an old
      // one: the page compares it with the address and redirects when they differ.
      slug: true,
      updatedAt: true,
      ogTitle: true,
      ogDescription: true,
      ogImageUrl: true,
      coverThumbnailAlts: true,
      title: true,
      description: true,
      genderTags: true,
      ageGroups: true,
      isBestseller: true,
      // Real page count - see withRealPageCount.
      _count: { select: { pages: true } },
      freePreviewPages: true,
      coverThumbnailUrls: true,
      // Optional. Null for most comics - the carousel renders images only then.
      // Deliberately NOT added to getPublicComicsList: the video is a
      // detail-page asset and catalogue payloads should not carry it.
      previewVideoUrl: true,
      // SEO overrides. Null on most comics - the page then falls back to
      // `title` / `description`, which are already selected above.
      metaTitle: true,
      metaDescription: true,
      // Rotating lines for the generation screens. Active only - a fact the
      // admin switched off must not reach the browser at all, since ordering is
      // decided client-side and anything sent could be displayed.
      //
      // Ships on this endpoint rather than a dedicated one because the preview
      // page already fetches this comic, so the facts cost no extra request.
      facts: {
        where: { isActive: true },
        select: {
          id: true,
          placement: true,
          text: true,
        },
        orderBy: { createdAt: "asc" },
      },
      themes: THEMES_SELECT,
      pricingRules: {
        select: {
          coverType: true,
          mrp: true,
          price: true,
          country: {
            select: {
              code: true,
              name: true,
              flagUrl: true,
              currencyCode: true,
            },
          },
        },
      },
      pages: {
        where: { isPreviewPage: true },
        orderBy: { pageNumber: "asc" },
        select: {
          id: true,
          pageNumber: true,
          artworkUrl: true,
          // Lets the frontend reserve the correct aspect-ratio box before the
          // preview image loads, avoiding layout shift in the carousel.
          artworkWidth: true,
          artworkHeight: true,
        },
      },
    },
  });

  if (!comic) {
    throw new NotFoundError("Comic not found or not available.");
  }

  return withRealPageCount(comic);
};

const LORA_UPLOAD_EXPIRY_SECONDS = 60 * 60;

export const getLoraUploadUrl = async (input: GetLoraUploadUrlInput) => {
  const safeFileName = input.fileName.replace(/[^a-zA-Z0-9.-]/g, "_");
  const key = `comics/lora/${Date.now()}-${safeFileName}`;

  const uploadUrl = await getSignedUploadUrl(
    "private",
    key,
    "application/octet-stream",
    LORA_UPLOAD_EXPIRY_SECONDS
  );

  logger.info({ key }, "Generated LoRA upload URL");

  return { uploadUrl, key };
};

export async function getAdminComicsList(filters: AdminComicFilterQueryInput) {
  // A retired comic stays in the list until its files are verified gone (feature 6), then leaves it.
  const where: Prisma.ComicWhereInput = { filesDeletedAt: null, ...buildTagFilters(filters) };

  if (filters.search !== undefined && filters.search.trim() !== "") {
    where.title = {
      contains: filters.search.trim(),
      mode: "insensitive",
    };
  }

  const comics = await prisma.comic.findMany({
    where,
    include: {
      themes: THEMES_SELECT,
      _count: {
        select: {
          pages: true,
          orderSessions: true,
          pricingRules: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  // What the delete button may do, for every row, in a handful of queries (never one per row).
  const eligibility = await deleteEligibilityForComics(comics, new Date());
  return comics.map((comic) => ({ ...comic, deleteEligibility: eligibility.get(comic.id) }));
}

export const getAdminComicDetail = async (comicId: string) => {
  const comic = await prisma.comic.findUnique({
    where: { id: comicId },
    include: {
      themes: THEMES_SELECT,
      pages: {
        orderBy: { pageNumber: "asc" },
        include: {
          bubbles: {
            orderBy: { sortOrder: "asc" },
          },
        },
      },
      fonts: true,
      pricingRules: {
        include: {
          country: {
            select: {
              id: true,
              code: true,
              name: true,
              currencyCode: true,
              flagUrl: true,
            },
          },
        },
        orderBy: {
          country: {
            name: "asc",
          },
        },
      },
      _count: {
        select: {
          orderSessions: true,
        },
      },
    },
  });

  if (!comic) {
    throw new NotFoundError("Comic not found.");
  }

  logger.info({ comicId }, "Admin fetched comic detail");

  return comic;
};


/**
 * Save the admin's arrangement of the PUBLISHED books.
 *
 * `orderedIds` must be exactly the set of published books the admin saw; if a
 * book was published, unpublished, added or deleted since, nothing is written
 * (409) and the admin reloads. Books that are not published are not touched: they
 * keep their numbers and fall into place when published.
 *
 * The numbers the published books already hold are reused, in order, so the
 * unpublished books' numbers stay meaningful. If several published books hold the
 * same number (several never arranged), the numbers are made strictly increasing,
 * otherwise a dragged book would tie and fall back to newest first.
 */
export const reorderComics = async (orderedIds: string[], actorId?: string) => {
  const published = await prisma.comic.findMany({
    where: { status: "PUBLISHED" },
    select: { id: true, sortOrder: true },
  });
  const publishedIds = new Set(published.map((c) => c.id));

  if (
    published.length !== orderedIds.length ||
    orderedIds.some((id) => !publishedIds.has(id))
  ) {
    throw new ConflictError(
      "The list of books has changed since you opened this page. Reload and try again."
    );
  }

  const held = published.map((c) => c.sortOrder).sort((a, b) => a - b);
  const values: number[] = [];
  held.forEach((value, i) => {
    values.push(i === 0 ? value : Math.max(value, values[i - 1]! + 1));
  });

  const assignments = orderedIds.map((id, i) => ({ id, sortOrder: values[i]! }));

  // ONE statement (a list of 200 books is one round trip, not 200). The CTE locks
  // the rows in ascending id order first, so two simultaneous saves lock in the same
  // order (no deadlock). Only rows still PUBLISHED are written: a book unpublished or
  // deleted since the check above is left alone instead of failing the whole save.
  const pairs = Prisma.join(
    assignments.map((a) => Prisma.sql`(${a.id}, ${a.sortOrder}::int)`)
  );
  await prisma.$executeRaw(Prisma.sql`
    WITH locked AS (
      SELECT "id" FROM "comics"
      WHERE "id" IN (${Prisma.join(assignments.map((a) => a.id))})
        AND "status" = 'PUBLISHED'
        AND "retiredAt" IS NULL
      ORDER BY "id"
      FOR UPDATE
    )
    UPDATE "comics" AS c
    SET "sortOrder" = v.n
    FROM (VALUES ${pairs}) AS v(id, n), locked
    WHERE c."id" = v.id AND c."id" = locked."id"
  `);

  logger.info({ orderedIds, actorId }, "Comics reordered");

  return assignments;
};

export const generateThumbnailUploadUrlsBatch = async (
  files: UploadThumbnailsBatchInput["files"]
) => {
  logger.info(
    { count: files.length },
    "Generating batch of thumbnail upload URLs"
  );

  const uploads = await Promise.all(
    files.map((f) => generateThumbnailUploadUrl(f.fileName, f.contentType))
  );

  return { uploads };
};
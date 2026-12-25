import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import {
  downloadFileToBuffer,
  getKeyFromPublicUrl,
  getObjectInfo,
} from "../lib/r2.js";
import { imagePdfChunks, type PdfImagePage } from "../utils/imagePdf.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../utils/errors.js";
import {
  MAX_LIVE_SAMPLES_OVERALL,
  MAX_LIVE_SAMPLES_PER_ADMIN,
  MAX_SAMPLE_PAGES,
  MAX_SAMPLE_PAGES_IN_FLIGHT,
  SAMPLE_CHECK_BATCH,
  SAMPLE_PDF_MAX_HOLD_MS,
  SAMPLE_TRANSACTION_OPTIONS,
  SAMPLE_TTL_MS,
} from "../config/sample.js";
import type {
  CreateSampleInput,
  SampleSelectionsInput,
} from "../validators/sample.schema.js";
import { assertComicNotRetired } from "./retiredComicGuard.js";

// Same pattern as ROLE_CHANGE_LOCK_KEY in user.service.ts: one lock so two admins creating a sample at
// the same moment cannot both read the same count and both insert.
const SAMPLE_CREATE_LOCK_KEY = "sample-create";

/**
 * Creates an admin's sample book: a real OrderSession flagged isSample whose page list holds ONLY the
 * chosen pages, all flagged free, so the unchanged preview path generates exactly those pages. The
 * photo, generate, regenerate and poll steps then use the ordinary session routes with this id.
 *
 * ⚠️ Mirrors createOrderSession in session.service.ts (which stays untouched). Any comic may be used,
 * drafts included: an admin tries a book before publishing it.
 */
export async function createSample(input: CreateSampleInput, adminId: string) {
  // Retired comics (feature 6) can no longer be changed.
  await assertComicNotRetired(input.comicId);
  const comic = await prisma.comic.findUnique({
    where: { id: input.comicId },
    select: { id: true },
  });
  if (!comic) {
    throw new NotFoundError("Comic not found");
  }

  // The route validator already limits the pages; this is also checked here because tests and scripts
  // call the service directly.
  const uniquePageIds = [...new Set(input.pageIds)];
  if (uniquePageIds.length !== input.pageIds.length) {
    throw new ValidationError("Each page can be chosen only once");
  }
  if (uniquePageIds.length > MAX_SAMPLE_PAGES) {
    throw new ValidationError(`Choose at most ${MAX_SAMPLE_PAGES} pages`);
  }

  const pages = await prisma.page.findMany({
    where: { id: { in: uniquePageIds }, comicId: input.comicId },
    select: {
      id: true,
      pageNumber: true,
      artworkUrl: true,
      artworkWidth: true,
      artworkHeight: true,
      hasFace: true,
      maskUrl: true,
      pagePrompt: true,
    },
  });
  if (pages.length !== uniquePageIds.length) {
    throw new ValidationError("Every chosen page must belong to this comic");
  }
  // The generation worker fails a page without artwork, or a face page without its mask and
  // prompt, after its retries (generationWorker.ts, "Face-only requirements"). Refuse them here.
  const noArtwork = pages.filter(
    (p) => !p.artworkUrl || !p.artworkWidth || !p.artworkHeight
  );
  if (noArtwork.length > 0) {
    throw new ValidationError(
      `Page ${noArtwork[0]!.pageNumber} has no artwork yet. Choose pages that have artwork.`
    );
  }
  const unfinishedFace = pages.filter(
    (p) => p.hasFace && (!p.maskUrl || !p.pagePrompt)
  );
  if (unfinishedFace.length > 0) {
    throw new ValidationError(
      `Page ${unfinishedFace[0]!.pageNumber} is a face page without its mask or prompt. Finish it in the comic first.`
    );
  }

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SAMPLE_CREATE_LOCK_KEY}))`;

    const now = new Date();
    const [liveOverall, liveForAdmin, inFlight] = await Promise.all([
      tx.orderSession.count({
        where: { isSample: true, expiresAt: { gt: now } },
      }),
      tx.orderSession.count({
        where: { isSample: true, expiresAt: { gt: now }, userId: adminId },
      }),
      tx.pageVersion.count({
        where: {
          orderSession: { isSample: true },
          status: { notIn: ["SD_READY", "FAILED"] },
        },
      }),
    ]);

    if (liveForAdmin >= MAX_LIVE_SAMPLES_PER_ADMIN) {
      throw new ConflictError(
        `You already have ${MAX_LIVE_SAMPLES_PER_ADMIN} live samples. Discard one first.`
      );
    }
    if (liveOverall >= MAX_LIVE_SAMPLES_OVERALL) {
      throw new ConflictError(
        `There are already ${MAX_LIVE_SAMPLES_OVERALL} live samples. Wait for one to expire or discard one.`
      );
    }
    if (inFlight >= MAX_SAMPLE_PAGES_IN_FLIGHT) {
      throw new ConflictError(
        "Sample pages are still being generated. Try again in a few minutes."
      );
    }

    return tx.orderSession.create({
      data: {
        comicId: input.comicId,
        userId: adminId,
        isSample: true,
        childName: input.childName,
        age: input.age,
        pronounKey: input.pronounKey,
        expiresAt: new Date(now.getTime() + SAMPLE_TTL_MS),
        sessionPages: {
          create: uniquePageIds.map((pageId) => ({
            pageId,
            isPreviewPage: true,
          })),
        },
      },
    });
  }, SAMPLE_TRANSACTION_OPTIONS);
}

/** Every sample that has not been cleaned up yet, newest first (live ones and ones waiting for cleanup). */
export async function listSamples() {
  const rows = await prisma.orderSession.findMany({
    where: { isSample: true },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      status: true,
      childName: true,
      createdAt: true,
      expiresAt: true,
      userId: true,
      comic: { select: { id: true, title: true } },
      _count: { select: { sessionPages: true } },
    },
  });

  const now = Date.now();
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    childName: row.childName,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    createdById: row.userId,
    comic: row.comic,
    pageCount: row._count.sessionPages,
    isLive: row.expiresAt.getTime() > now,
  }));
}

/**
 * Ends a sample now: its expiry moves to the present (the ordinary expiry check then refuses new work)
 * and its page versions that are still QUEUED are deleted (the worker drops a job whose row is gone),
 * so a create-and-discard loop cannot keep spending. The files and rows are removed by the sweep.
 */
export async function discardSample(sessionId: string): Promise<void> {
  const session = await prisma.orderSession.findFirst({
    where: { id: sessionId, isSample: true },
    select: { id: true },
  });
  if (!session) {
    throw new NotFoundError("Sample not found");
  }

  await prisma.orderSession.updateMany({
    where: { id: sessionId, isSample: true, expiresAt: { gt: new Date() } },
    data: { expiresAt: new Date() },
  });
  await prisma.pageVersion.deleteMany({
    where: { orderSessionId: sessionId, status: "QUEUED" },
  });
}

// The web process also runs the workers on a small instance, so only one PDF is built at a time.
// Per process: it limits memory on each instance, not across instances.
let pdfBuildRunning = false;

/**
 * Sends the sample PDF of the chosen versions to `out`, one page at a time, so a book of any size
 * is never held in memory: only the page being added is. Stores nothing and writes nothing to the
 * database.
 *
 * Everything that can be refused is checked first, including the first page image, which is read and
 * decoded before `onReady` is called (the caller sets the headers there). After that a failure ends the
 * connection early, which the browser shows as a failed download.
 *
 * ⚠️ The page steps (flatten on white, JPEG quality 85, page size = image size) copy
 * compilePdfForSession in session.service.ts. Change both together.
 */
export async function streamSamplePdf(
  sessionId: string,
  input: SampleSelectionsInput,
  out: Writable,
  onReady: () => void
): Promise<void> {
  const session = await prisma.orderSession.findFirst({
    where: { id: sessionId, isSample: true },
    select: { id: true, expiresAt: true, comic: { select: { title: true } } },
  });
  if (!session) {
    throw new NotFoundError("Sample not found");
  }
  // After Discard or expiry the files are about to be deleted, so no new PDF is built.
  if (session.expiresAt.getTime() <= Date.now()) {
    throw new ConflictError("This sample has ended.");
  }

  const pageIds = input.selections.map((s) => s.pageId);
  if (new Set(pageIds).size !== pageIds.length) {
    throw new ValidationError("Each page can be chosen only once");
  }

  const versions = await prisma.pageVersion.findMany({
    where: {
      orderSessionId: sessionId,
      id: { in: input.selections.map((s) => s.pageVersionId) },
    },
    select: {
      id: true,
      pageId: true,
      status: true,
      finalImageUrl: true,
      page: { select: { pageNumber: true } },
    },
  });

  const byId = new Map(versions.map((v) => [v.id, v]));
  const chosen = input.selections.map((selection) => {
    const version = byId.get(selection.pageVersionId);
    if (
      !version ||
      version.pageId !== selection.pageId ||
      version.status !== "SD_READY" ||
      !version.finalImageUrl
    ) {
      throw new ConflictError(
        "Every chosen version must be a finished image of this sample"
      );
    }
    // Typed as present: the guard above has just refused a missing image.
    return { ...version, finalImageUrl: version.finalImageUrl };
  });
  chosen.sort((a, b) => a.page.pageNumber - b.page.pageNumber);

  // Once the first byte is out a missing file can no longer be answered with a message, so look first.
  for (let at = 0; at < chosen.length; at += SAMPLE_CHECK_BATCH) {
    const batch = chosen.slice(at, at + SAMPLE_CHECK_BATCH);
    const found = await Promise.all(
      batch.map((v) =>
        getObjectInfo("public", getKeyFromPublicUrl(v.finalImageUrl))
      )
    );
    const gone = batch.find((_, i) => !found[i]);
    if (gone) {
      throw new ConflictError(
        `The image of page ${gone.page.pageNumber} could not be found`
      );
    }
  }

  if (pdfBuildRunning) {
    throw new ConflictError(
      "Another sample PDF is being built. Try again in a moment."
    );
  }
  pdfBuildRunning = true;
  // The slot is given back when the download ends, when the client goes away, or after a longest hold, whichever
  // comes first. Only once, so a later build's slot is never given back by an earlier one.
  let slotHeld = true;
  const releaseSlot = () => {
    if (!slotHeld) return;
    slotHeld = false;
    clearTimeout(holdTimer);
    pdfBuildRunning = false;
  };
  const holdTimer = setTimeout(() => {
    logger.warn({ sessionId }, "Sample PDF held the build slot too long");
    releaseSlot();
    out.destroy();
  }, SAMPLE_PDF_MAX_HOLD_MS);
  out.once("close", releaseSlot);

  try {
    // One page at a time: only one image is in memory at once.
    const loadPage = async (
      version: (typeof chosen)[number]
    ): Promise<PdfImagePage> => {
      const png = await downloadFileToBuffer(
        "public",
        getKeyFromPublicUrl(version.finalImageUrl)
      );
      const jpeg = await sharp(png)
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .jpeg({ quality: 85 })
        .toBuffer();
      const { width, height, channels } = await sharp(jpeg).metadata();
      if (!width || !height || !channels) {
        throw new ConflictError(
          `Could not read the size of page ${version.page.pageNumber}`
        );
      }
      return { jpeg, width, height, channels };
    };
    // The first page is read before the headers go out, so a failure on it is still answered with a message.
    let firstPage: PdfImagePage | undefined = await loadPage(chosen[0]!);
    async function* pages(): AsyncGenerator<PdfImagePage> {
      if (firstPage) {
        const page = firstPage;
        firstPage = undefined;
        yield page;
      }
      for (const version of chosen.slice(1)) {
        yield await loadPage(version);
      }
    }

    onReady();
    let byteSize = 0;
    const counted = async function* () {
      for await (const chunk of imagePdfChunks(
        `${session.comic.title} (sample)`,
        pages()
      )) {
        byteSize += chunk.length;
        yield chunk;
      }
    };
    try {
      await pipeline(Readable.from(counted(), { objectMode: false }), out);
    } catch (error) {
      // The client closed the tab; there is nobody left to answer.
      if (
        (error as NodeJS.ErrnoException).code === "ERR_STREAM_PREMATURE_CLOSE"
      ) {
        return;
      }
      // The reply is already under way, so it cannot carry a message: the connection is closed.
      logger.error({ err: error, sessionId }, "Sample PDF stopped part way");
      return;
    }
    logger.info(
      { sessionId, pageCount: chosen.length, byteSize },
      "Sample PDF sent"
    );
  } finally {
    releaseSlot();
  }
}

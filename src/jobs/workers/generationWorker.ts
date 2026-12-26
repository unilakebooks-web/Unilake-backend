// src/jobs/workers/generationWorker.ts
//
// Consumes jobs from the "sd-generation" queue and runs the full pipeline
// for one PageVersion: text stamp → (RunPod face swap for face pages)
// → upload → notify. On any error, marks the row FAILED, emits page:error,
// releases the photo cache, then re-throws so BullMQ's retry policy applies.

import { isCancelLocked } from "../../utils/refundState.js";
import { UnrecoverableError, Worker, type Job } from "bullmq";
import { randomUUID } from "crypto";
import { redisClient } from "../../lib/redis.js";
import { logger } from "../../lib/logger.js";
import { config } from "../../config/env.js";
import {
  GENERATION_LOCK_DURATION_MS,
  GENERATION_LOCK_RENEW_MS,
  GENERATION_MAX_STALLED_COUNT,
  GENERATION_STALLED_CHECK_MS,
} from "../../config/generation.js";
import { createConcurrencyLimit } from "../../utils/concurrencyLimit.js";
import { prisma } from "../../lib/prisma.js";
import { maybeMarkPaidReady } from "../../services/session.service.js";
import {
  uploadFile,
  getPublicUrl,
  getKeyFromPublicUrl,
  downloadFileToBuffer,
} from "../../lib/r2.js";
import {
  emitPageReady,
  emitPageError,
  emitSessionPreviewReady,
  emitSessionPaidReady
} from "../../websocket/event.js";
import { downloadStampFiles, stampTextOnPage } from "./sd/textStamp.js";
import { buildWorkflow } from "./sd/workflow.js";
import { forgetFailedJob } from "./sd/forgetFailedJob.js";
import { isSubmitOutcomeUnknown, resumableJobId, submitAndAwaitResult } from "./sd/runpodClient.js";
import { acquirePhoto, releasePhoto } from "./sd/photoCache.js";
import { decodeChildPhoto } from "../../utils/childPhoto.js";
import { buildDisplayImage } from "../../lib/image.js";
import sharp from "sharp";
import {
  notifyBookReady,
  notifyPreviewReady,
} from "../../services/notification.service.js";
import { failPageVersionIfFilesDeleted } from "../../services/pageVersionDeletionGuard.js";
import { settlePreviewPageFailures } from "../../services/paidPreview.service.js";
import { hidesPage } from "../../utils/paidPreview.js";
import { isRecordGone } from "../../utils/prismaErrors.js";
import { booksMovedFrom } from "../../services/paidPreviewView.service.js";

type GeneratePageJobData = {
  pageVersionId: string;
};

const MAX_ERROR_MESSAGE_LENGTH = 500;

// The stretches of a job that burn CPU (text stamping, JPEG conversion, the browser copy) take a turn here, so a
// burst of pages cannot starve the visitors this same process is answering. Waiting on the image service is not
// limited.
const heavyStage = createConcurrencyLimit(config.generationHeavyStageLimit);

/** The three RunPod inputs as JPEG: the stamped page, the mask, the child photo. Why JPEG: see 5c.5 in processJob. */
async function toRunpodJpegs(
  stampedBuffer: Buffer,
  maskBuffer: Buffer,
  childPhotoBuffer: Buffer
): Promise<[Buffer, Buffer, Buffer]> {
  return [
    await sharp(stampedBuffer).jpeg({ quality: 88 }).toBuffer(),
    await sharp(maskBuffer).jpeg({ quality: 88 }).toBuffer(),
    await decodeChildPhoto(childPhotoBuffer).jpeg({ quality: 88 }).toBuffer(),
  ];
}

/**
 * Keeps the id of the RunPod job as soon as it exists, so a run of this page that starts again (see
 * GENERATION_LOCK_DURATION_MS) waits for that job instead of paying for another. Never throws: the job is already
 * running and paid for, and a lost id only costs the protection.
 */
async function recordSubmittedJob(pageVersionId: string, jobId: string): Promise<void> {
  try {
    await prisma.pageVersion.update({
      where: { id: pageVersionId },
      data: { comfyJobId: jobId },
    });
  } catch (err) {
    logger.warn({ err, pageVersionId, jobId }, "[SD Worker] Could not keep the RunPod job id");
  }
}

/**
 * Best-effort cleanup on failure. Failures inside this function are logged,
 * never thrown - we're already inside a catch block; a nested throw would mask
 * the original error.
 *
 * `status: FAILED` is written ONLY on the final attempt. While BullMQ still has
 * retries left the row keeps whatever non-terminal status it held when it threw
 * (TEXT_STAMPING / GENERATING_SD / QUEUED), which is the truth: a retry is
 * pending and the page is still being worked on. Only the error message is
 * recorded in the meantime, so the cause of a mid-retry failure is not lost.
 *
 * This is what makes FAILED trustworthy downstream:
 *   - `GET /sessions/:id` only reports FAILED when the page has genuinely given
 *     up, so a client can render a terminal error without waiting on a socket
 *     event, and it survives a refresh.
 *   - `maybeMarkPreviewComplete` counts FAILED as terminal. Writing it on every
 *     attempt meant a concurrent page finishing mid-retry could see a FAILED
 *     row, conclude every page had settled, and flip the session to
 *     PREVIEW_READY while attempt 2 was still running.
 *
 * Not every final failure passes through here. A job that stalls past
 * BullMQ's limit is failed by BullMQ without ever calling processJob, so this
 * catch block never runs for it. The worker's `failed` handler covers that
 * case via markPageVersionTerminallyFailed.
 *
 * Trade-off: if the worker process dies between attempts the row is left
 * non-terminal rather than FAILED. Same shape as the orphaned QUEUED rows that
 * `enqueuePreviewGenerationJobs` already recovers from on re-generate.
 */
async function markPageVersionFailed(
  pageVersionId: string,
  err: unknown,
  isFinal: boolean
): Promise<string> {
  if (isFinal) {
    const { errorMessage } = await markPageVersionTerminallyFailed(
      pageVersionId,
      err
    );
    return errorMessage;
  }

  const errorMessage = toErrorMessage(err);

  try {
    await prisma.pageVersion.update({
      where: { id: pageVersionId },
      data: { errorMessage },
    });
    await forgetFailedJob(pageVersionId, err);
  } catch (dbErr) {
    logger.error(
      { pageVersionId, isFinal, dbErr },
      "[SD Worker] Failed to record PageVersion failure, leaving in prior status"
    );
  }

  return errorMessage;
}

function toErrorMessage(err: unknown): string {
  const rawMessage = err instanceof Error ? err.message : String(err);
  return rawMessage.substring(0, MAX_ERROR_MESSAGE_LENGTH);
}

/**
 * Writes FAILED, but only while the row is still mid-flight. Never throws.
 *
 * The status guard lives in the WHERE clause, same pattern as the session
 * flips: a row that is already SD_READY (a run BullMQ had given up on finished
 * anyway) is never overwritten, and a row that is already FAILED is not
 * written twice.
 *
 * `flipped` is true only for the call that actually did the write, so callers
 * can emit page:error exactly once even when processJob's catch and the
 * `failed` handler both reach this for the same job.
 *
 * `staleBefore` (stuck-page sweeper only) adds `updatedAt < staleBefore` to the
 * guard: a row that was re-queued or moved forward after the sweeper picked it
 * as a candidate has a fresh updatedAt and is left alone.
 */
async function markPageVersionTerminallyFailed(
  pageVersionId: string,
  err: unknown,
  staleBefore?: Date
): Promise<{ flipped: boolean; errorMessage: string }> {
  const errorMessage = toErrorMessage(err);

  try {
    const { count } = await prisma.pageVersion.updateMany({
      where: {
        id: pageVersionId,
        status: { notIn: ["SD_READY", "FAILED"] },
        ...(staleBefore && { updatedAt: { lt: staleBefore } }),
      },
      data: { status: "FAILED", errorMessage },
    });

    return { flipped: count > 0, errorMessage };
  } catch (dbErr) {
    logger.error(
      { pageVersionId, dbErr },
      "[SD Worker] Failed to record terminal PageVersion failure, leaving in prior status"
    );
    return { flipped: false, errorMessage };
  }
}

/**
 * Builds the browser-facing derivative of a finished page and uploads it beside
 * the print master, returning its public URL.
 *
 * 🔴 Best-effort on purpose - never throws.
 *
 * By the time this runs, the print PNG is already uploaded and the expensive
 * work (a GPU round trip that can take minutes) is done. Failing the whole job
 * because a resize failed would throw all of that away and hand the user a
 * FAILED page for a purely cosmetic problem.
 *
 * So on failure we log and return null. The API then returns
 * `displayImageUrl: null`, the frontend falls back to `finalImageUrl`, and the
 * user sees their page - just the heavier version. Degraded, not broken.
 */
async function buildAndUploadDisplayImage(
  sessionId: string,
  pageVersionId: string,
  sourceBuffer: Buffer,
  fileName = pageVersionId
): Promise<string | null> {
  try {
    const displayBuffer = await heavyStage(() => buildDisplayImage(sourceBuffer));
    const displayKey = `sessions/${sessionId}/final/${fileName}.webp`;

    await uploadFile("public", displayKey, displayBuffer, "image/webp");

    logger.info(
      {
        pageVersionId,
        printBytes: sourceBuffer.length,
        displayBytes: displayBuffer.length,
        reduction: `${(sourceBuffer.length / displayBuffer.length).toFixed(1)}x`,
      },
      "[SD Worker] Display image uploaded"
    );

    return getPublicUrl(displayKey);
  } catch (err) {
    logger.warn(
      { err, pageVersionId },
      "[SD Worker] Display image build failed, falling back to the print master"
    );
    return null;
  }
}

/**
 * True for a page unlocked by a paid preview: its originals go to addresses nobody can guess. Also
 * on the book a purchase was moved away from, where a page may still be in the queue.
 */
async function isPaidPreviewPage(sessionId: string, pageId: string): Promise<boolean> {
  const preview = await prisma.paidPreview.findFirst({
    where: {
      OR: [{ orderSessionId: sessionId }, { movedFromSessionId: sessionId }],
      pageIds: { has: pageId },
    },
    select: { id: true },
  });
  return !!preview;
}

/** Whether the open page may be sent the pictures of this page now. */
async function mayShowLive(sessionId: string, pageId: string): Promise<boolean> {
  const [page, order] = await Promise.all([
    prisma.sessionPage.findFirst({
      where: { orderSessionId: sessionId, pageId },
      select: { isPreviewPage: true },
    }),
    prisma.order.findUnique({
      where: { orderSessionId: sessionId },
      select: { status: true },
    }),
  ]);
  if (page?.isPreviewPage) return true;
  const purchase = await prisma.paidPreview.findUnique({
    where: { orderSessionId: sessionId },
    select: { status: true, pageIds: true },
  });
  const movedAway =
    order?.status === "CANCELLED" && (await booksMovedFrom([sessionId])).has(sessionId);
  return !hidesPage({ pageId, isPreviewPage: false }, order, purchase, movedAway);
}

/**
 * Called after every terminal PageVersion transition (SD_READY or FAILED).
 * Decides whether the session as a whole is now complete, and if so, flips
 * its status atomically to either PREVIEW_READY (any successes) or FAILED
 * (zero successes - every preview page final-failed).
 *
 * Concurrency (audit 9.2): the flip uses `updateMany` with the current status
 * as part of the WHERE clause. Postgres guarantees only one such update can
 * match - a second worker's updateMany will report count=0 and become a no-op.
 * No transactions, no fake row-locks, no duplicate events.
 *
 * Success-wins semantics: if even one preview page reached SD_READY, the
 * session is PREVIEW_READY. FAILED is only written when every preview page
 * has final-failed with zero successes.
 *
 * Returns which branch fired so the caller can emit the right event.
 */
type PreviewCompleteResult = "not-done" | "ready" | "failed";

async function maybeMarkPreviewComplete(
  orderSessionId: string
): Promise<PreviewCompleteResult> {
  // The session's frozen preview pages are the only source of truth for which
  // pages are free - same list enqueuePreviewGenerationJobs uses. Counting the
  // comic's live pages instead would stall the session forever the moment the
  // admin added or re-flagged one; counting Comic.freePreviewPages would
  // desync the moment that counter drifts.
  const previewPageIds = (
    await prisma.sessionPage.findMany({
      where: { orderSessionId, isPreviewPage: true },
      select: { pageId: true },
    })
  ).map((row) => row.pageId);

  const totalPreviewPages = previewPageIds.length;

  // No preview pages flagged means nothing was ever enqueued. Never flip.
  if (totalPreviewPages === 0) return "not-done";

  // Every terminal PageVersion row for this session's preview pages -
  // SD_READY (won) or FAILED (final-failed after all BullMQ attempts).
  //
  // Deliberately NOT `distinct: ["pageId"]`: a page can hold several variants
  // (a failed attempt plus a successful regeneration), and collapsing to one
  // row per page before we inspect them would pick an arbitrary variant -
  // there is no ordering that makes that choice meaningful for both of the
  // questions below. Bounded by preview pages × the variant cap, so this is a
  // handful of rows.
  const terminalRows = await prisma.pageVersion.findMany({
    where: {
      orderSessionId,
      status: { in: ["SD_READY", "FAILED"] },
      pageId: { in: previewPageIds },
    },
    select: { pageId: true, status: true },
  });

  // Two separate questions, so two sets:
  //   terminalPageIds  - has this page settled at all?
  //   succeededPageIds - did ANY variant of it succeed?
  // A page with variant 0 FAILED and variant 1 SD_READY belongs in both, which
  // is the point: success-wins is evaluated per page, across its variants.
  const terminalPageIds = new Set<string>();
  const succeededPageIds = new Set<string>();

  for (const row of terminalRows) {
    terminalPageIds.add(row.pageId);
    if (row.status === "SD_READY") succeededPageIds.add(row.pageId);
  }

  // Not every preview page has reached a terminal state yet - nothing to do.
  if (terminalPageIds.size < totalPreviewPages) return "not-done";

  // Success-wins: any single SD_READY page keeps the session recoverable.
  const anySuccess = succeededPageIds.size > 0;
  const targetStatus = anySuccess ? "PREVIEW_READY" : "FAILED";

  // Atomic flip. `updateMany` with status in the where clause is Postgres-
  // native single-statement atomicity - a concurrent worker that arrives one
  // microsecond later will match zero rows and its own updateMany will no-op.
  // This is the real fix for audit 9.2 (the previous $transaction claim was
  // relying on a lock that findUnique does not actually take).
  const { count } = await prisma.orderSession.updateMany({
    where: {
      id: orderSessionId,
      status: "GENERATING_PREVIEW", // guard is IN the query, not a JS check
    },
    data: { status: targetStatus },
  });

  // count=0 means someone else already flipped it. Return "not-done" so the
  // caller does not emit a duplicate event.
  if (count === 0) return "not-done";

  return anySuccess ? "ready" : "failed";
}

async function processJob(job: Job<GeneratePageJobData>): Promise<void> {
  const { pageVersionId } = job.data;

  logger.info(
    { jobId: job.id, pageVersionId, attempt: job.attemptsMade + 1 },
    "[SD Worker] Picked up job"
  );

  // === 1. FETCH THE ROW + EVERYTHING RELATED ===
  const pageVersion = await prisma.pageVersion.findUnique({
    where: { id: pageVersionId },
    include: {
      page: {
        include: {
          bubbles: {
            include: { font: true },
            orderBy: { sortOrder: "asc" },
          },
        },
      },
      orderSession: true,
    },
  });

  // Row deleted between enqueue and pickup. Not retryable - return success
  // so BullMQ drops it cleanly. No page:error emit; the row is gone.
  if (!pageVersion) {
    logger.warn(
      { jobId: job.id, pageVersionId },
      "[SD Worker] PageVersion not found, dropping job"
    );
    return;
  }

  const { page, orderSession } = pageVersion;
  const sessionId = orderSession.id;

  // === 2. IDEMPOTENCY GUARD ===
  //
  // Already succeeded on a prior attempt. Re-emit for late-joining browsers
  // and skip. No error handling needed for this branch - nothing acquired
  // or transitioned.
  if (pageVersion.status === "SD_READY" && pageVersion.finalImageUrl) {
    logger.info(
      { jobId: job.id, pageVersionId },
      "[SD Worker] Already SD_READY, re-emitting and skipping"
    );
    if (await mayShowLive(sessionId, page.id)) {
      emitPageReady(sessionId, {
        pageNumber: page.pageNumber,
        variantIndex: pageVersion.variantIndex,
        imageUrl: pageVersion.finalImageUrl,
        // May be null on rows written before this field existed, or where the
        // derivative failed. The client falls back to imageUrl.
        displayImageUrl: pageVersion.displayImageUrl,
        pageVersionId: pageVersion.id,
      });
    }
    return;
  }

  // Automatic data deletion (feature 6): a session whose files were deleted cannot be generated. The version is
  // failed at once, the open preview is told, and the job ends without retrying against missing files.
  if (await failPageVersionIfFilesDeleted(pageVersionId, orderSession)) {
    emitPageError(sessionId, {
      pageNumber: page.pageNumber,
      variantIndex: pageVersion.variantIndex,
      errorMessage: "The files of this preview were deleted",
      isFinal: true,
    });
    return;
  }

  // A cancelled order's pages are not made: the image service is paid per page.
  const order = await prisma.order.findUnique({
    where: { orderSessionId: sessionId },
    select: { status: true, cancelRequestedAt: true },
  });
  if (isCancelLocked(order)) {
    await prisma.pageVersion.updateMany({
      where: { id: pageVersionId, status: { notIn: ["SD_READY", "FAILED"] } },
      data: { status: "FAILED", errorMessage: "The order was cancelled" },
    });
    return;
  }

  // The customer changed the photo after this page was queued: the page belongs to the earlier photo, is no
  // longer shown, and must not be paid for. It is ended here, before any photo is read.
  if (pageVersion.photoVersion !== orderSession.photoChangesUsed) {
    await prisma.pageVersion.updateMany({
      where: { id: pageVersionId, status: { notIn: ["SD_READY", "FAILED"] } },
      data: { status: "FAILED", errorMessage: "The photo was changed" },
    });
    return;
  }

  // === OUTER TRY/CATCH ===
  //
  // Wraps everything from invariant checks onward. Any thrown error marks
  // the row FAILED, emits page:error, releases photo cache if we acquired
  // it, then re-throws so BullMQ retry policy applies.

  let photoAcquired = false;
  // The photo file this job took from the cache, so the same entry is released.
  let acquiredPhotoKey: string | undefined;

  try {
    // === 3. GUARD INVARIANTS ===
    //
    // Guards are split into "always required" vs "only if hasFace".
    // Non-face pages don't need bestPhotoUrl, mask, or pagePrompt because
    // they skip RunPod entirely.
    if (!orderSession.childName) {
      throw new Error(`Session ${sessionId} has no childName`);
    }
    if (!orderSession.pronounKey) {
      throw new Error(`Session ${sessionId} has no pronounKey`);
    }
    if (!page.artworkUrl || !page.artworkWidth || !page.artworkHeight) {
      throw new Error(`Page ${page.id} has no artwork or dimensions`);
    }

    // Face-only requirements - mask + prompt for ComfyUI, photo for the swap.
    if (page.hasFace) {
      if (!orderSession.bestPhotoUrl) {
        throw new Error(`Session ${sessionId} has no bestPhotoUrl`);
      }
      if (!page.maskUrl) {
        throw new Error(`Face page ${page.id} has no mask`);
      }
      if (!page.pagePrompt) {
        throw new Error(`Face page ${page.id} has no pagePrompt`);
      }
    }

    const secret = await isPaidPreviewPage(sessionId, page.id);
    // The name of the original files: unguessable for a page bought as preview.
    const fileName = secret ? randomUUID() : pageVersionId;

    // === 4. TEXT STAMP (reuse or fresh) ===
    //
    // Runs for BOTH face and non-face pages. `stampTextOnPage` gracefully
    // returns the raw artwork when a page has zero bubbles - so a non-face
    // no-bubble page just downloads the artwork and re-uploads it, which
    // gives every session its own copy under sessions/{id}/.
    let textStampedUrl = pageVersion.textStampedUrl;

    // Face pages fetch the mask and the child photo first, before any turn in heavyStage, so a page stamped by
    // this run can make its JPEG copies for RunPod in the same turn as the stamp (see below).
    // Photo cache is acquired here; must be released in finally block below.
    let faceInputs: { maskBuffer: Buffer; childPhotoBuffer: Buffer } | null = null;
    // The JPEG copies made in the stamp's turn; null when the stamp was kept from an earlier run.
    let stampTurnJpegs: [Buffer, Buffer, Buffer] | null = null;

    if (page.hasFace) {
      const maskBuffer = await downloadFileToBuffer(
        "public",
        getKeyFromPublicUrl(page.maskUrl!) // guarded above
      );

      const childPhotoBuffer = await acquirePhoto(
        sessionId,
        orderSession.bestPhotoUrl! // guarded above
      );
      photoAcquired = true;
      acquiredPhotoKey = orderSession.bestPhotoUrl!;
      faceInputs = { maskBuffer, childPhotoBuffer };
    }

    if (textStampedUrl) {
      logger.info(
        { pageVersionId, textStampedUrl },
        "[SD Worker] Reusing existing text-stamped image from prior attempt"
      );
    } else {
      await prisma.pageVersion.update({
        where: { id: pageVersionId },
        data: { status: "TEXT_STAMPING" },
      });

      // The artwork and fonts are fetched before the turn, so the one CPU slot never waits on storage.
      const stampFiles = await downloadStampFiles({ page, bubbles: page.bubbles });

      // A face page also makes its JPEG copies for RunPod in this turn, from the stamp still in memory. In a turn
      // of their own they queued behind the stamps of every other page of a burst, so no page reached RunPod
      // until the whole burst was stamped; now the first page goes after one stamp.
      const { stampedBuffer, jpegs } = await heavyStage(async () => {
        const stamped = await stampTextOnPage({
          page,
          bubbles: page.bubbles,
          childName: orderSession.childName!, // guarded above
          pronounKey: orderSession.pronounKey!, // guarded above
          files: stampFiles,
        });
        return {
          stampedBuffer: stamped,
          jpegs: faceInputs
            ? await toRunpodJpegs(stamped, faceInputs.maskBuffer, faceInputs.childPhotoBuffer)
            : null,
        };
      });
      stampTurnJpegs = jpegs;

      const stampedKey = `sessions/${sessionId}/stamped/${fileName}.png`;
      await uploadFile("public", stampedKey, stampedBuffer, "image/png");
      textStampedUrl = getPublicUrl(stampedKey);

      await prisma.pageVersion.update({
        where: { id: pageVersionId },
        data: { status: "TEXT_STAMPED", textStampedUrl },
      });

      logger.info(
        { pageVersionId, textStampedUrl, hasFace: page.hasFace },
        "[SD Worker] Text stamped and uploaded"
      );
    }

    // === 5. FORK ON hasFace ===
    //
    // Face pages go through RunPod; non-face pages are done after the
    // stamp step. For non-face pages, we re-upload the stamped buffer
    // under the /final/ prefix so every session owns a full copy - no
    // shared refs to comic-level artwork that would break if the comic
    // gets deleted.

    let finalImageUrl: string;
    // Null when the derivative could not be built - see buildAndUploadDisplayImage.
    let displayImageUrl: string | null = null;
    let comfyJobId: string | null = null;

    if (!page.hasFace) {
      // Non-face path: the stamped image IS the final image. Copy it
      // into sessions/{sessionId}/final/{pageVersionId}.png so the row
      // owns a full copy. We download from R2 and re-upload rather than
      // server-side CopyObject to keep the code path identical to the
      // face branch below.
      logger.info(
        { pageVersionId, pageNumber: page.pageNumber },
        "[SD Worker] Non-face page, skipping RunPod"
      );

      const stampedBuffer = await downloadFileToBuffer(
        "public",
        getKeyFromPublicUrl(textStampedUrl)
      );

      const finalKey = `sessions/${sessionId}/final/${fileName}.png`;
      await uploadFile("public", finalKey, stampedBuffer, "image/png");
      finalImageUrl = getPublicUrl(finalKey);

      displayImageUrl = await buildAndUploadDisplayImage(
        sessionId,
        pageVersionId,
        stampedBuffer,
        fileName
      );
    } else {
      // === 5a. GATHER INPUTS FOR COMFYUI ===
      //
      // The mask and the child photo were fetched in section 4, for every face page. Only a stamp kept from an
      // earlier run is read back from storage; one made by this run is already converted.
      if (!faceInputs) {
        throw new Error(`Face page ${page.id} has no mask or photo`);
      }
      const { maskBuffer, childPhotoBuffer } = faceInputs;
      const comfyInput: { jpegs: [Buffer, Buffer, Buffer] } | { storedStamp: Buffer } = stampTurnJpegs
        ? { jpegs: stampTurnJpegs }
        : {
            storedStamp: await downloadFileToBuffer(
              "public",
              getKeyFromPublicUrl(textStampedUrl)
            ),
          };

      // === 5b. BUILD THE PATCHED WORKFLOW ===
      //
      // Filenames use .jpg to match the JPEG transcoding done below. ComfyUI's
      // LoadImage node accepts either format, but keeping the extension honest
      // avoids any decoder confusion.
      const artworkFilename = `artwork_${randomUUID()}.jpg`;
      const maskFilename = `mask_${randomUUID()}.jpg`;
      const photoFilename = `photo_${randomUUID()}.jpg`;
      const seed = Math.floor(Math.random() * 1_000_000_000);

      const workflow = buildWorkflow({
        artworkFilename,
        maskFilename,
        childPhotoFilename: photoFilename,
        seed,
        steps: page.steps,
        cfg: page.cfg,
        pagePrompt: page.pagePrompt!, // guarded above
      });

      // === 5c. MARK GENERATING_SD ===
      //
      // A page still GENERATING_SD that already has a job id was started before: this is a second run of it (the
      // first lost its place in the queue, or the process restarted). That job is waited for, not paid for again,
      // and the seed it was made with stays. A page waiting to be made again is QUEUED and never reuses an old id.
      const resumeJobId = resumableJobId(pageVersion.status, pageVersion.comfyJobId);
      await prisma.pageVersion.update({
        where: { id: pageVersionId },
        data: resumeJobId
          ? { status: "GENERATING_SD" }
          : { status: "GENERATING_SD", seed: BigInt(seed) },
      });

      // === 5c.5. TRANSCODE TO JPEG FOR RUNPOD PAYLOAD ===
      //
      // Lossless PNG at print resolution is what we STORE in R2 (that's the
      // user-visible / print-bound image). But RunPod caps API payloads at
      // 10 MiB, and a 2000×1455 PNG can hit 8 MB by itself. JPEG at quality
      // 88 gets us to ~400 KB per image with no perceivable quality drop
      // on photorealistic comic art. The face-swap OUTPUT from RunPod is
      // separate - it comes back at ComfyUI's stitched resolution and gets
      // stored as PNG in R2 in section 5e. So print quality is preserved.
      //
      // WATCH: masks are strict black/white with sharp edges. JPEG can
      // slightly blur those edges. If face-swap boundaries look soft in
      // testing, revert the mask to PNG (see loose ends in CURRENT_STATE).
      const [stampedJpegBuffer, maskJpegBuffer, childPhotoJpegBuffer] =
        "jpegs" in comfyInput
          ? comfyInput.jpegs
          : await heavyStage(() =>
              toRunpodJpegs(comfyInput.storedStamp, maskBuffer, childPhotoBuffer)
            );

      logger.debug(
        {
          pageVersionId,
          stampedKb: Math.round(stampedJpegBuffer.length / 1024),
          maskKb: Math.round(maskJpegBuffer.length / 1024),
          photoKb: Math.round(childPhotoJpegBuffer.length / 1024),
        },
        "[SD Worker] Transcoded RunPod payload to JPEG"
      );

      // === 5d. CALL RUNPOD ===
      const result = await submitAndAwaitResult(
        {
          workflow,
          images: [
            {
              name: artworkFilename,
              image: stampedJpegBuffer.toString("base64"),
            },
            { name: maskFilename, image: maskJpegBuffer.toString("base64") },
            { name: photoFilename, image: childPhotoJpegBuffer.toString("base64") },
          ],
        },
        {
          resumeJobId,
          onSubmitted: (jobId) => recordSubmittedJob(pageVersionId, jobId),
          check: { pageVersionId, artwork: stampedJpegBuffer, mask: maskJpegBuffer },
        }
      );

      logger.info(
        {
          pageVersionId,
          comfyJobId: result.jobId,
          delayMs: result.delayTimeMs,
          execMs: result.executionTimeMs,
        },
        "[SD Worker] RunPod returned result"
      );

      // === 5e. UPLOAD FINAL IMAGE ===
      const finalKey = `sessions/${sessionId}/final/${fileName}.png`;
      await uploadFile("public", finalKey, result.imageBuffer, "image/png");
      finalImageUrl = getPublicUrl(finalKey);
      comfyJobId = result.jobId;

      displayImageUrl = await buildAndUploadDisplayImage(
        sessionId,
        pageVersionId,
        result.imageBuffer,
        fileName
      );
    }

    /// === 6. MARK SD_READY ===
    //
    // comfyJobId is nullable - non-face pages don't have one. Both
    // branches converge here so we only have one status write.
    //
    // errorMessage: null explicitly clears any stale error from a previous
    // failed attempt. Without this, a row that fails once and succeeds on
    // retry keeps the old error message even at SD_READY - misleading in
    // both the DB and the GET /sessions response.
    await prisma.pageVersion.update({
      where: { id: pageVersionId },
      data: {
        status: "SD_READY",
        finalImageUrl,
        displayImageUrl,
        comfyJobId,
        errorMessage: null,
      },
    });

    // === 7. NOTIFY BROWSER ===
    //
    // Both URLs go out. `imageUrl` stays the print master so the event shape
    // remains backward compatible; `displayImageUrl` is what a browser should
    // actually render, and is null when the derivative could not be built.
    if (await mayShowLive(sessionId, page.id)) {
      emitPageReady(sessionId, {
        pageNumber: page.pageNumber,
        variantIndex: pageVersion.variantIndex,
        imageUrl: finalImageUrl,
        displayImageUrl,
        pageVersionId: pageVersion.id,
      });
    }

    // === 8. CHECK IF THIS WAS THE LAST PREVIEW PAGE ===
    //
    // Race-safe via updateMany with status in the WHERE clause (see the
    // function's comment). Fires for face and non-face pages alike - a page
    // is a page as far as preview completion is concerned.
    //
    // Success path can only ever produce "ready" or "not-done" - reaching
    // this line means at least one page (this one) just went SD_READY, so
    // the anySuccess branch will win if all other pages are terminal too.
    const result = await maybeMarkPreviewComplete(sessionId);

    if (result === "ready") {
      logger.info(
        { sessionId },
        "[SD Worker] All preview pages done, session marked PREVIEW_READY"
      );
      emitSessionPreviewReady(sessionId);
      // Exactly once: "ready" is only returned by the one worker whose
      // status-guarded updateMany won the GENERATING_PREVIEW → PREVIEW_READY flip.
      notifyPreviewReady(sessionId).catch((err) => {
        logger.error(
          { sessionId, err },
          "[SD Worker] notifyPreviewReady failed (swallowed)"
        );
      });
    }

    // === 9. CHECK IF THIS WAS THE LAST PAID PAGE ===
    //
    // Same race-safety story as the preview check. Both helpers fire on every
    // page completion - the one whose filter (isPreviewPage) does not match
    // this page's kind returns "not-done" and does nothing. Cleaner than
    // routing at the worker level.
    //
    // Success path can only ever produce "ready" or "not-done" here.
    const paidResult = await maybeMarkPaidReady(sessionId);

    if (paidResult === "ready") {
      logger.info(
        { sessionId },
        "[SD Worker] All paid pages done, session marked PAID_PAGES_READY, Order marked GENERATED"
      );
      emitSessionPaidReady(sessionId);
      // Exactly once - same status-guarded-flip reasoning as the preview email.
      notifyBookReady(sessionId).catch((err) => {
        logger.error(
          { sessionId, err },
          "[SD Worker] notifyBookReady failed (swallowed)"
        );
      });
    }
    
    logger.info(
      {
        jobId: job.id,
        pageVersionId,
        pageNumber: page.pageNumber,
        hasFace: page.hasFace,
        finalImageUrl,
      },
      "[SD Worker] Job complete"
    );
  } catch (err) {
    // The row was deleted while the job ran (a failed page of a paid preview bought again is
    // made new). Nothing is left to mark or to retry, so the job ends quietly.
    if (isRecordGone(err)) {
      logger.warn(
        { jobId: job.id, pageVersionId },
        "[SD Worker] PageVersion deleted while its job ran, dropping job"
      );
      return;
    }
    // === ERROR PATH ===
    //
    // Mark FAILED with readable message, tell the browser, re-throw so
    // BullMQ can retry per its attempts:3 backoff policy.
    logger.error(
      {
        jobId: job.id,
        pageVersionId,
        attempt: job.attemptsMade + 1,
        err,
      },
      "[SD Worker] Pipeline failed"
    );

    // Inside processJob, `attemptsMade` is the count BEFORE this attempt - 0 on
    // the first run, which is why the log above reads `attemptsMade + 1`. The
    // `failed` handler below compares the un-incremented value instead, because
    // BullMQ has already bumped it by the time that event fires. Both are
    // correct in their own scope; do not unify them.
    // A submit whose answer never came may have started a paid job we cannot find. Running the page again would
    // pay for a second one, so this run ends the page: it is FAILED and the sweeper or an admin retry decides.
    const submitUnknown = isSubmitOutcomeUnknown(err);
    const isFinal = submitUnknown || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

    const errorMessage = await markPageVersionFailed(pageVersionId, err, isFinal);

    emitPageError(sessionId, {
      pageNumber: page.pageNumber,
      variantIndex: pageVersion.variantIndex,
      errorMessage,
      isFinal,
    });

    // UnrecoverableError makes BullMQ fail the job for good without another attempt.
    if (submitUnknown) throw new UnrecoverableError(err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    // === CLEANUP ===
    //
    // Release photo cache slot ONLY if we successfully acquired it. Runs on
    // both success and failure paths - no leaked refcounts either way.
    // Non-face pages never call acquirePhoto so photoAcquired stays false
    // and this correctly skips the release.
    if (photoAcquired) {
      releasePhoto(sessionId, acquiredPhotoKey);
    }
  }
}

/**
 * A worker of the page queue with this file's settings and handlers. The always running one below is one; a drain
 * request opens another for as long as it runs (see generationDrain.ts). `around` wraps every job, so the drain can
 * tell how many of its jobs are still running.
 */
export function createGenerationWorker(
  autorun: boolean,
  around: (run: () => Promise<void>) => Promise<void> = (run) => run()
): Worker<GeneratePageJobData> {
  const worker = new Worker<GeneratePageJobData>(
    "sd-generation",
    (job) => around(() => processJob(job)),
    {
      connection: redisClient,
      concurrency: config.generationConcurrency,
      lockDuration: GENERATION_LOCK_DURATION_MS,
      lockRenewTime: GENERATION_LOCK_RENEW_MS,
      stalledInterval: GENERATION_STALLED_CHECK_MS,
      maxStalledCount: GENERATION_MAX_STALLED_COUNT,
      autorun,
    }
  );

  // A job whose lock lapsed is about to be run again; say so, so a starved process shows up in the log.
  worker.on("stalled", (jobId) => {
    logger.warn({ jobId }, "[SD Worker] Job stalled, it will be run again");
  });
  worker.on("failed", handleFailedJob);

  return worker;
}

// In drain mode page jobs run only inside drain requests: outside a request the host gives this process almost no
// CPU, so a job this worker took would crawl. The worker is still made (initJobs closes it) but never started.
export const generationWorker = createGenerationWorker(!config.generationDrainOnly);

/**
 * Everything that follows a page giving up for good: mark the row FAILED,
 * tell the browser, then check whether the session as a whole is now done.
 *
 * Shared by the worker's `failed` handler and the stuck-page sweeper so the two
 * can never drift apart. Safe to run more than once for the same page - the
 * FAILED write is status-guarded and so are both session flips, so a second
 * call does nothing and emits nothing.
 *
 * Throws on DB errors; each caller decides how to log them.
 */
export async function settleTerminalPageFailure(
  pageVersionId: string,
  reason: unknown,
  opts: {
    source: "failed-event" | "sweeper" | "admin-regenerate";
    staleBefore?: Date;
  }
): Promise<{ flipped: boolean }> {
  // The job data only carries pageVersionId. Look up the session so we can
  // pass it to the completion check. This runs OUTSIDE the worker's
  // processJob transaction, so a Prisma call here is safe.
  const pageVersion = await prisma.pageVersion.findUnique({
    where: { id: pageVersionId },
    select: {
      orderSessionId: true,
      variantIndex: true,
      page: { select: { pageNumber: true } },
    },
  });

  if (!pageVersion) {
    logger.warn(
      { pageVersionId, source: opts.source },
      "[SD Worker] Terminal-failure handler: PageVersion not found, skipping"
    );
    return { flipped: false };
  }

  const sessionId = pageVersion.orderSessionId;

  // processJob's catch has already written FAILED on an ordinary final
  // attempt, so this is a no-op there (flipped = false, no second event).
  // It only does work when the page was given up on without our code running -
  // a stalled job, or a row the sweeper found with no live job - and then it is
  // the only thing that marks the page and tells the browser.
  const { flipped, errorMessage } = await markPageVersionTerminallyFailed(
    pageVersionId,
    reason,
    opts.staleBefore
  );

  if (flipped) {
    logger.error(
      { pageVersionId, sessionId, source: opts.source, failedReason: errorMessage },
      "[SD Worker] Page given up outside processJob, PageVersion marked FAILED"
    );
    emitPageError(sessionId, {
      pageNumber: pageVersion.page.pageNumber,
      variantIndex: pageVersion.variantIndex,
      errorMessage,
      isFinal: true,
    });
  }

  const result = await maybeMarkPreviewComplete(sessionId);

  if (result === "failed") {
    logger.error(
      { sessionId },
      "[SD Worker] All preview pages final-failed, session marked FAILED"
    );
    // Intentionally no WebSocket emit here (Decision 4 skipped).
    // Frontend learns via per-page `page:error` events + GET /sessions/:id.
  } else if (result === "ready") {
    // This page failed, but every other preview page has settled and at least
    // one succeeded. Emit the ready event so a connected client doesn't miss
    // the transition.
    logger.info(
      { sessionId },
      "[SD Worker] Session marked PREVIEW_READY from failure handler (last page failed but earlier pages covered the total)"
    );
    emitSessionPreviewReady(sessionId);
    notifyPreviewReady(sessionId).catch((err) => {
      logger.error(
        { sessionId, err },
        "[SD Worker] notifyPreviewReady failed (swallowed)"
      );
    });
  }

  // Every extra page of a paid preview failed: the fee goes back. Some failed: the team is told.
  await settlePreviewPageFailures(sessionId).catch((err) => {
    logger.error({ sessionId, err }, "[SD Worker] Paid preview failure check failed (swallowed)");
  });

  // Mirror check for paid pages. Same rationale as the preview branch
  // above - the helper whose isPreviewPage filter doesn't match this
  // page will no-op.
  const paidResult = await maybeMarkPaidReady(sessionId);

  if (paidResult === "failed") {
    logger.error(
      { sessionId },
      "[SD Worker] All paid pages final-failed, session marked FAILED, Order left at PAID for admin review"
    );
    // No WebSocket emit - matches preview failure handling. Frontend
    // picks it up via page:error + GET /sessions/:id.
  } else if (paidResult === "ready") {
    // Same as above but for paid: this page failed, earlier successes
    // already covered the total.
    logger.info(
      { sessionId },
      "[SD Worker] Session marked PAID_PAGES_READY from failure handler (last page failed but earlier pages covered the total)"
    );
    emitSessionPaidReady(sessionId);
    notifyBookReady(sessionId).catch((err) => {
      logger.error(
        { sessionId, err },
        "[SD Worker] notifyBookReady failed (swallowed)"
      );
    });
  }

  return { flipped };
}

async function handleFailedJob(job: Job<GeneratePageJobData> | undefined, err: Error): Promise<void> {
  logger.error(
    { jobId: job?.id, pageVersionId: job?.data?.pageVersionId, err },
    "[SD Worker] Job failed"
  );

  if (!job) return;

  // BullMQ's `failed` event fires on EVERY failed attempt, not just the last.
  // Only act once the job has really given up - retries in progress must not
  // be treated as terminal failures.
  //
  // `finishedOn` is BullMQ's own answer: it is set only when the job lands in
  // the failed set, never when a retry is scheduled. Counting attempts is not
  // enough - a job that stalls past maxStalledCount is failed with an
  // UnrecoverableError after a single counted attempt (attemptsMade = 1), and
  // processJob's catch never runs for it. Before this check, such pages were
  // left in GENERATING_SD forever and their session never completed.
  if (!job.finishedOn) return;

  const { pageVersionId } = job.data;

  try {
    await settleTerminalPageFailure(pageVersionId, err, {
      source: "failed-event",
    });
  } catch (handlerErr) {
    // A crash inside the terminal-failure handler must not itself crash the
    // worker. Log it and move on - the stuck-page sweeper picks the row up
    // on a later pass.
    logger.error(
      { pageVersionId, handlerErr },
      "[SD Worker] Terminal-failure handler crashed"
    );
  }
}

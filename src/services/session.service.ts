import { isCancelLocked, cancellationRefund } from "../utils/refundState.js";
import { stateForShiprocket } from "../config/gstStates.js";
import { prisma } from "../lib/prisma.js";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  PreviewDeletedError,
  TooManyRequestsError,
  ValidationError,
} from "../utils/errors.js";
import { logger } from "../lib/logger.js";
import type {
  CreateSessionInput,
  UpdateSessionInput,
} from "../validators/session.schema.js";
import { Prisma } from "../generated/prisma/client.js";
import { randomUUID } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { downloadFileToBuffer, getKeyFromPublicUrl,  uploadFile, getSignedUploadUrl, deleteFile, getObjectInfo, readObjectHead } from "../lib/r2.js";
import { MAX_PHOTO_BYTES, MIN_PHOTO_BYTES, PHOTO_SIGNATURE_BYTES } from "../config/photoUpload.js";
import { detectPhotoKind, photoKindFromKey } from "../utils/imageSignature.js";
import { shiprocketQueue } from "../jobs/queues.js";
import type {
  OrderSession,
  OrderSessionStatus,
} from "../generated/prisma/client.js";
import { sdGenerationQueue } from "../jobs/queues.js";
import { requestGenerationDrain } from "../jobs/generationDrainTrigger.js";
import { QueueTimeoutError, withinLimit } from "../utils/queueWait.js";
import {
  MAX_VARIANTS_BEFORE_PAYMENT,
  MAX_VARIANTS_AFTER_PAYMENT,
  MAX_PHOTO_CHANGES_AFTER_PAYMENT,
  PHOTO_CHANGE_EXTRA_TRIES,
} from "../config/generation.js";
import { pdfCompilationQueue } from "../jobs/queues.js";
import type { SendToPrintInput } from "../validators/sendToPrint.schema.js";
import { notifySentToPrint } from "./notification.service.js";
import {
  hitLimit,
  releasePreviewJobs,
  reservePreviewJobs,
} from "../utils/usageLimiter.js";
import {
  MAX_UPLOAD_URLS_PER_SESSION,
  TOO_MANY_REQUESTS_MESSAGE,
  UPLOAD_URL_SESSION_WINDOW_SECONDS,
} from "../config/usageLimits.js";
import { couponSummary } from "../utils/couponSummary.js";
import { changeCoverOfUnpaidOrder } from "./couponCheckout.service.js";
import {
  claimPreviewPageRetry,
  customerImages,
  getSessionPreviewView,
} from "./paidPreviewView.service.js";
import { hidesPage } from "../utils/paidPreview.js";
import { SAMPLE_REFUSAL_MESSAGE } from "../config/sample.js";
import {
  buildAttachmentContentDisposition,
  buildPdfDownloadFilename,
} from "../utils/pdfFilename.js";

/**
 * Statuses meaning "the customer has paid."
 * Used by regeneratePage to decide the variant cap.
 */
export const POST_PAYMENT_STATUSES: OrderSessionStatus[] = [
  "PAID",
  "GENERATING_PAID",
  "PAID_PAGES_READY",
  "CONFIRMED",
];

/**
 * How long an unpaid session lives, counted from creation. Written once into
 * `OrderSession.expiresAt` by createOrderSession and never extended, so a change
 * here applies to new sessions only.
 *
 * ⚠️ The frontend carries its own copy of this window - the localStorage TTL in
 * `app/lib/session-storage.ts` and the "Previews are kept for…" message on the
 * preview page. Two repos, so change all three together.
 */
const SESSION_LIFETIME_DAYS = 7;
const SESSION_LIFETIME_MS = SESSION_LIFETIME_DAYS * 24 * 60 * 60 * 1000;

/**
 * Statuses that are exempt from session expiry.
 * Includes AWAITING_PAYMENT (customer is at the Razorpay modal - don't kill
 * their session mid-payment) plus every status after payment (per the locked
 * decision: no expiry after payment).
 *
 * The post-send-to-print statuses are listed here explicitly rather than added
 * to POST_PAYMENT_STATUSES, because that list also drives the regeneration cap
 * and the post-payment field lock. Without them, a printed book's session
 * expired like an unpaid one: the customer's "View your book" link showed
 * "expired", and the hourly sweeper overwrote PDF_FAILED / SHIPMENT_FAILED
 * with a plain FAILED, losing which step had failed.
 */
export const EXPIRY_EXEMPT_STATUSES: OrderSessionStatus[] = [
  "AWAITING_PAYMENT",
  ...POST_PAYMENT_STATUSES,
  "COMPILING_PDF",
  "PDF_FAILED",
  "SHIPMENT_QUEUED",
  "SHIPMENT_FAILED",
  "COMPLETED",
];

/**
 * Statuses in which the book's details (name, cover, address, notification
 * email) can no longer be changed through the book link: the customer has paid
 * and the book is printing or shipped. Kept apart from POST_PAYMENT_STATUSES
 * and EXPIRY_EXEMPT_STATUSES on purpose, because those also drive the
 * regeneration cap and expiry. A FAILED session is locked too when its order
 * has moved past CREATED (checked in updateOrderSession). To change which
 * statuses are locked, change this list only.
 */
export const FIELDS_LOCKED_STATUSES: OrderSessionStatus[] = [
  ...POST_PAYMENT_STATUSES,
  "COMPILING_PDF",
  "PDF_FAILED",
  "SHIPMENT_QUEUED",
  "SHIPMENT_FAILED",
  "COMPLETED",
];

/**
 * Statuses in which updateOrderSession writes only if the status is still the
 * one it read. Payment can only start from AWAITING_PAYMENT, and checkout moves
 * PREVIEW_READY to AWAITING_PAYMENT, so these are the statuses where an edit can
 * race a payment. In the earlier statuses a background worker moves the session
 * on its own (PHOTO_UPLOADED to GENERATING_PREVIEW to PREVIEW_READY), and that
 * must not turn an ordinary edit into a conflict.
 */
const STATUS_GUARDED_EDIT_STATUSES: OrderSessionStatus[] = [
  "PREVIEW_READY",
  "AWAITING_PAYMENT",
  "FAILED",
];

/** BullMQ's hard ceiling on `priority` (2^21 − 1). Anything above throws on add. */
const MAX_BULLMQ_PRIORITY = 2_097_151;

/**
 * BullMQ priority for one page job: the page number itself.
 *
 * Lower runs first, and BullMQ breaks ties in insertion order (FIFO). So every
 * session's page 1 runs before anyone's page 2, and on the same page number the
 * session that queued first wins - books advance side by side instead of one
 * customer's whole book blocking the next.
 *
 * Replaces `secondsInDay + pageNumber * 80_000`, which assumed ≤ 24 pages:
 * page 26 crossed the 21-bit ceiling for most of the day and page 27+ always
 * did, so every page past 25 threw "Priority should be between 0 and 2097152"
 * and a 49-page book could never finish. It also mis-ordered sessions across
 * the midnight-UTC wrap.
 */
function computeJobPriority(pageNumber: number): number {
  return Math.min(Math.max(pageNumber, 1), MAX_BULLMQ_PRIORITY);
}

/** States in which a job is still going to run - re-adding it would duplicate work. */
const LIVE_JOB_STATES = new Set([
  "active",
  "waiting",
  "delayed",
  "prioritized",
  "waiting-children",
]);

/**
 * Of the given reused PageVersion rows, return the ids that still need a job.
 *
 * Every page job uses `jobId = pageVersionId`, so BullMQ ignores a second add of
 * the same page - that is what stops a webhook retry from generating (and paying
 * RunPod for) the same page twice. The catch: BullMQ keeps finished jobs around
 * (completed 24h, failed 7 days, see queues.ts), and an add whose jobId matches a
 * finished job is ALSO silently ignored. A row being re-queued after a failure
 * would then never run. So:
 *   - live job (waiting / active / …)  → skip, it is already queued
 *   - finished job (completed / failed) → remove it so the new add goes through
 *   - no job                            → needs one
 *
 * Only reused rows can have an old job; freshly created rows have brand-new ids.
 */
async function filterRowsNeedingJobs(rowIds: string[]): Promise<Set<string>> {
  const needed = new Set<string>();

  // Bounded: with Redis down this must end in a short error, not hold the request until Redis is back.
  await withinLimit(Promise.all(
    rowIds.map(async (id) => {
      const existing = await sdGenerationQueue.getJob(id);
      if (!existing) {
        needed.add(id);
        return;
      }

      const state = await existing.getState();
      if (LIVE_JOB_STATES.has(state)) return;

      await existing.remove();
      needed.add(id);
    })
  ));

  return needed;
}

/**
 * Add one generation job per row in a SINGLE Redis call.
 *
 * `addBulk` instead of N parallel `add`s: one round trip rather than a burst,
 * and the batch goes in whole or not at all - the parallel version left books
 * half-queued when some adds threw and others had already landed.
 */
export async function addPageJobs(
  rows: { pageVersionId: string; pageNumber: number }[]
): Promise<void> {
  if (rows.length === 0) return;

  // Bounded like the reads above. A timed-out add can still land later; that is safe, the job id is the page.
  await withinLimit(sdGenerationQueue.addBulk(
    rows.map((row) => ({
      name: "generate-page",
      data: { pageVersionId: row.pageVersionId },
      opts: {
        jobId: row.pageVersionId,
        priority: computeJobPriority(row.pageNumber),
      },
    }))
  ));
  // Drain mode: the jobs run inside a request this server sends itself. Waits only until that request is written out
  // (at most a few seconds, before the caller's answer ends its CPU), never for the drain; never throws.
  await requestGenerationDrain();
}
/**
 * Throws if the session is past expiresAt; also flips it to FAILED so future reads
 * are clean. Audit 11.1.
 *
 * Exported and shared with `checkout.service.ts`. It used to be duplicated there,
 * and the copy silently lost the `expiresAt` comparison below - which made
 * `initiateCheckout` flip EVERY non-exempt session to FAILED and report it as
 * expired, however new it was. Do not re-copy this function; import it.
 */
export async function assertNotExpired(session: {
  id: string;
  expiresAt: Date;
  status: OrderSessionStatus;
}): Promise<void> {
  // Paid sessions (and sessions mid-payment) are exempt from expiry.
  // Decision: no expiry after payment; session lives until send-to-print.
  if (EXPIRY_EXEMPT_STATUSES.includes(session.status)) return;
  if (session.expiresAt >= new Date()) return;

  // Already terminal - don't rewrite the row, just refuse the mutation.
  const TERMINAL_STATUSES: OrderSessionStatus[] = ["FAILED", "COMPLETED"];
  if (TERMINAL_STATUSES.includes(session.status)) {
    throw new ConflictError("This session has expired.");
  }

  // Atomic flip via updateMany + status guard - safe against concurrent callers.
  await prisma.orderSession.updateMany({
    where: {
      id: session.id,
      status: { notIn: TERMINAL_STATUSES },
    },
    data: { status: "FAILED" },
  });

  logger.warn(
    { sessionId: session.id, expiredAt: session.expiresAt },
    "Session expired on mutation attempt, flipped to FAILED"
  );

  throw new ConflictError("This session has expired.");
}

/**
 * Automatic data deletion (feature 6): throws when the files of an UNPAID session were deleted (no order, or an order
 * that is still CREATED). A paid or delivered order keeps its own messages. Checkout and the coupon routes call it,
 * so a deleted preview can never reach a payment window.
 */
export function assertFilesNotDeleted(
  session: { filesDeletedAt: Date | null; photoDeletedAt: Date | null },
  order: { status: string } | null
): void {
  if (!session.filesDeletedAt && !session.photoDeletedAt) return;
  if (order && order.status !== "CREATED") return;
  throw new PreviewDeletedError();
}

/** Hourly sweeper - flips every non-terminal expired session to FAILED. R2 cleanup is not done here (out of scope). */
export async function sweepExpiredSessions(): Promise<number> {
  const { count } = await prisma.orderSession.updateMany({
    where: {
      expiresAt: { lt: new Date() },
      status: {
        notIn: ["FAILED", "COMPLETED", ...EXPIRY_EXEMPT_STATUSES],
      },
    },
    data: { status: "FAILED" },
  });

  if (count > 0) {
    logger.info(
      { expiredCount: count },
      "[Expiry Sweeper] Flipped expired sessions to FAILED"
    );
  }

  return count;
}
export async function createOrderSession(
  input: CreateSessionInput,
  userId?: string
) {
  const comic = await prisma.comic.findUnique({ where: { id: input.comicId } });

  if (!comic || comic.status !== "PUBLISHED") {
    throw new NotFoundError("Comic not found");
  }

  const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);

  // Freeze the book's page list now. Pages added to the comic later belong
  // only to sessions created after them - see the SessionPage model.
  const pages = await prisma.page.findMany({
    where: { comicId: input.comicId },
    select: { id: true, isPreviewPage: true },
  });

  return prisma.orderSession.create({
    data: {
      comicId: input.comicId,
      userId: userId ?? null,
      expiresAt,
      sessionPages: {
        create: pages.map((page) => ({
          pageId: page.id,
          isPreviewPage: page.isPreviewPage,
        })),
      },
    },
  });
}

/**
 * The pages of one session's book - its frozen SessionPage list, not the
 * comic's current pages - ordered by page number. `isPreviewPage` is the
 * frozen value. Optionally narrowed to the free or the paid pages.
 */
export async function getSessionPages(
  orderSessionId: string,
  filter?: { isPreviewPage: boolean }
) {
  const rows = await prisma.sessionPage.findMany({
    where: { orderSessionId, ...filter },
    select: { isPreviewPage: true, page: true },
    orderBy: { page: { pageNumber: "asc" } },
  });

  return rows.map((row) => ({ ...row.page, isPreviewPage: row.isPreviewPage }));
}

const ADDRESS_FIELDS = [
  "shippingName",
  "shippingLine1",
  "shippingLine2",
  "shippingCity",
  "shippingState",
  "shippingZip",
  "shippingCountry",
  "shippingPhone",
] as const;

/**
 * The customer opened the payment window and did not pay (session AWAITING_PAYMENT,
 * Order CREATED): they may still give another delivery address, in the SAME country.
 * Nothing about the Razorpay order depends on the address (its price comes from the
 * book, the country and the cover), so it is left as it is. The address on the
 * session and on the Order row change together or not at all, and only while the
 * Order is still unpaid: a payment that lands first wins and the change is refused.
 * A change of country would change price and currency, so it stays refused.
 */
async function changeAddressOfUnpaidOrder(
  session: OrderSession,
  input: UpdateSessionInput
) {
  const lockedStill = (
    ["childName", "age", "birthMonth", "pronounKey", "coverType"] as const
  ).filter((field) => input[field] !== undefined);
  if (lockedStill.length > 0) {
    throw new ConflictError(
      `Cannot edit ${lockedStill.join(", ")}, session is at status ${session.status} and these fields are locked at checkout. Only notificationEmail and the delivery address (same country) can be updated.`
    );
  }

  const order = await prisma.order.findUnique({
    where: { orderSessionId: session.id },
  });
  if (!order) {
    throw new ConflictError(
      `Cannot edit the delivery address: session is at status ${session.status} and the address is locked at checkout.`
    );
  }
  const paidMessage =
    "Payment has already gone through for this order, so the delivery address can no longer be changed here. Please contact support if it needs to change.";
  if (order.status === "CANCELLED") {
    throw new ConflictError(
      "This order was cancelled, so the delivery address cannot be changed here. Please contact support."
    );
  }
  if (order.status !== "CREATED") {
    throw new ConflictError(paidMessage);
  }

  const country = input.shippingCountry?.trim().toUpperCase();
  if (country !== undefined && country !== order.countryCode.toUpperCase()) {
    throw new ConflictError(
      `Once payment has started the delivery country cannot change: this order is for ${order.countryCode}.`
    );
  }

  const address: Partial<Record<(typeof ADDRESS_FIELDS)[number], string>> = {};
  for (const field of ADDRESS_FIELDS) {
    if (input[field] !== undefined) address[field] = input[field];
  }
  if (country !== undefined) address.shippingCountry = country;

  const sessionData: Prisma.OrderSessionUpdateManyMutationInput = { ...address };
  if (input.notificationEmail !== undefined)
    sessionData.notificationEmail = input.notificationEmail;

  return prisma.$transaction(async (tx) => {
    const { count: orderChanged } = await tx.order.updateMany({
      where: { id: order.id, status: "CREATED" },
      data: address,
    });
    if (orderChanged !== 1) throw new ConflictError(paidMessage);
    // Read under the order lock: a deletion that claimed the book meanwhile rolls this write back.
    const marker = await tx.orderSession.findUnique({
      where: { id: session.id },
      select: { photoDeletedAt: true, filesDeletedAt: true },
    });
    if (marker?.photoDeletedAt || marker?.filesDeletedAt) {
      throw new PreviewDeletedError();
    }

    const { count: sessionChanged } = await tx.orderSession.updateMany({
      where: { id: session.id, status: "AWAITING_PAYMENT" },
      data: sessionData,
    });
    // Throwing rolls the Order change back too: both rows change or neither. The session moved on for some
    // reason that is not necessarily a payment, so the message is neutral.
    if (sessionChanged !== 1) {
      throw new ConflictError(
        "This order changed while the address was being saved. Please reload the page and try again."
      );
    }

    return tx.orderSession.findUniqueOrThrow({ where: { id: session.id } });
  });
}

export async function updateOrderSession(
  sessionId: string,
  input: UpdateSessionInput
) {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
  });

  if (!session) {
    throw new NotFoundError("OrderSession not found");
  }

  if (session.isSample) {
    throw new ConflictError(SAMPLE_REFUSAL_MESSAGE);
  }

  await assertNotExpired(session);

  // Nothing is written back onto an unpaid book whose data was deleted.
  if (session.filesDeletedAt || session.photoDeletedAt) {
    const order = await prisma.order.findUnique({
      where: { orderSessionId: session.id },
      select: { status: true },
    });
    assertFilesNotDeleted(session, order);
  }

  if (
    session.status === "AWAITING_PAYMENT" &&
    ADDRESS_FIELDS.some((field) => input[field] !== undefined)
  ) {
    return changeAddressOfUnpaidOrder(session, input);
  }

  // Before payment the cover may still be changed, on its own: it changes the price.
  if (
    session.status === "AWAITING_PAYMENT" &&
    input.coverType !== undefined &&
    Object.values(input).filter((value) => value !== undefined).length === 1
  ) {
    return changeCoverOfUnpaidOrder(session.id, input.coverType);
  }

  // Post-payment lock: once the customer has paid (or is at the Razorpay modal),
  // these fields are frozen. childName/pronounKey/age are baked into the paid
  // images, coverType was priced at checkout, shipping was snapshotted onto the
  // Order row. notificationEmail stays editable until payment (it's never
  // printed), then it is frozen too: see isPaidLocked below.
  // At the modal (AWAITING_PAYMENT) only the delivery address (same country) and the cover
  // may still change: the two functions above handle those before this block.
  const isLocked =
    session.status === "AWAITING_PAYMENT" ||
    POST_PAYMENT_STATUSES.includes(session.status);

  // Paid or later: nothing at all may change through the book link, including
  // the notification email. A FAILED session may be a paid book whose pages
  // failed, so it counts as paid when its order has moved past CREATED. This is
  // wider than isFailedAfterPayment (regeneration caps) on purpose: an order that
  // is cancelled or confirmed must not have its name or address rewritten either.
  let isPaidLocked = FIELDS_LOCKED_STATUSES.includes(session.status);
  if (!isPaidLocked && session.status === "FAILED") {
    const order = await prisma.order.findUnique({
      where: { orderSessionId: session.id },
      select: { status: true },
    });
    isPaidLocked = order !== null && order.status !== "CREATED";
  }

  if (isLocked || isPaidLocked) {
    // These names also exist in ADDRESS_FIELDS and in the copy lines further down: keep them in step.
    const lockedFields: (keyof UpdateSessionInput)[] = [
      "childName",
      "age",
      "birthMonth",
      "pronounKey",
      "coverType",
      "shippingName",
      "shippingLine1",
      "shippingLine2",
      "shippingCity",
      "shippingState",
      "shippingZip",
      "shippingCountry",
      "shippingPhone",
      ...(isPaidLocked ? (["notificationEmail"] as const) : []),
    ];

    const attemptedLockedEdits = lockedFields.filter(
      (field) => input[field] !== undefined
    );

    if (attemptedLockedEdits.length > 0) {
      if (isPaidLocked) {
        // The customer sees this text, so it names no status or field.
        throw new ConflictError(
          "This order can no longer be changed here. Please contact us if something needs to change."
        );
      }
      throw new ConflictError(
        `Cannot edit ${attemptedLockedEdits.join(", ")}: session is at status ${session.status} and these fields are locked at checkout. Only notificationEmail can be updated.`
      );
    }
  }

  const data: Prisma.OrderSessionUpdateInput = {};
  if (input.childName !== undefined) data.childName = input.childName;
  if (input.age !== undefined) data.age = input.age;
  if (input.birthMonth !== undefined) data.birthMonth = input.birthMonth;
  if (input.pronounKey !== undefined) data.pronounKey = input.pronounKey;
  if (input.notificationEmail !== undefined)
    data.notificationEmail = input.notificationEmail;
  if (input.coverType !== undefined) data.coverType = input.coverType;
  if (input.shippingName !== undefined) data.shippingName = input.shippingName;
  if (input.shippingLine1 !== undefined)
    data.shippingLine1 = input.shippingLine1;
  if (input.shippingLine2 !== undefined)
    data.shippingLine2 = input.shippingLine2;
  if (input.shippingCity !== undefined) data.shippingCity = input.shippingCity;
  if (input.shippingState !== undefined)
    data.shippingState = stateForShiprocket(input.shippingState);
  if (input.shippingZip !== undefined) data.shippingZip = input.shippingZip;
  if (input.shippingCountry !== undefined)
    data.shippingCountry = input.shippingCountry;
  if (input.shippingPhone !== undefined)
    data.shippingPhone = input.shippingPhone;

  // Guarded by the status the lock decision used, so an edit that raced a
  // payment or a status change is refused instead of written after the lock.
  // Only in the statuses listed in STATUS_GUARDED_EDIT_STATUSES.
  const { count } = await prisma.orderSession.updateMany({
    where: STATUS_GUARDED_EDIT_STATUSES.includes(session.status)
      ? { id: sessionId, status: session.status }
      : { id: sessionId },
    data,
  });
  if (count !== 1) {
    throw new ConflictError(
      "This order changed while the details were being saved. Please reload the page and try again."
    );
  }
  return prisma.orderSession.findUniqueOrThrow({ where: { id: sessionId } });
}

export const getOrderSessionId = async (sessionId: string) => {
  // Fetch the session itself (with comic metadata we'll need). One query with joins: the default
  // strategy sends one query per relation, and each takes a database connection.
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    relationLoadStrategy: "join",
    include: {
      comic: {
        select: {
          id: true,
          title: true,
          freePreviewPages: true,
          coverThumbnailUrls: true,
        },
      },
      paidPreview: true,
      // Only what the coupon summary needs, so a returning customer sees the
      // coupon applied to their unpaid order.
      order: {
        select: {
          couponCode: true,
          discountAmount: true,
          listAmount: true,
          amount: true,
          currency: true,
          previewAdvance: true,
          previewDiscount: true,
          couponRedemption: { select: { coupon: { select: { name: true } } } },
          // Automatic data deletion (feature 6): what the snapshot's flags and isExpired are worked out from.
          status: true,
          pdfDeletedAt: true,
          paidAfterDeletionAt: true,
          // What the customer's screen says about a cancellation or a refunded extra payment.
          id: true,
          refundedAmount: true,
          supersededRazorpayOrderIds: true,
          refunds: {
            select: { status: true, failureReason: true, closedAt: true, closedById: true, source: true },
          },
        },
      },
      // The book's frozen page list and every variant made for it, read in this same query: this
      // screen is polled every few seconds while a book is being made, and each separate read took a
      // database connection of its own.
      sessionPages: {
        select: { isPreviewPage: true, page: true },
        orderBy: { page: { pageNumber: "asc" } },
      },
      pageVersions: {
        orderBy: { variantIndex: "asc" },
        select: {
          id: true,
          pageId: true,
          variantIndex: true,
          status: true,
          finalImageUrl: true,
          displayImageUrl: true,
          retryCount: true,
          isSelected: true,
          errorMessage: true,
          photoVersion: true,
        },
      },
    },
  });

  if (!session) {
    throw new NotFoundError("OrderSession not found");
  }

  // Fetch all pages of THIS session's book (not just preview ones) - its frozen
  // SessionPage list, so a page the admin added after the session started never
  // appears here. Frontend needs the full book structure to render locked pages
  // with a paywall overlay.
  //
  // artworkUrl is returned for EVERY page, including locked ones, so the
  // paywall can show the real page blurred behind it rather than a blank box.
  // That is a deliberate, cosmetic-only paywall: a client can read the URL out
  // of this response and fetch the unblurred art. It rests on the existing
  // position that blank-bubble artwork - no face swap, no personalisation - is
  // not the sellable product. Preview-page artwork was already public via
  // GET /api/public/comics/:id; this widens that to the whole book.
  //
  // The dimensions travel with it so the client can reserve the correct
  // aspect-ratio box for a locked page instead of guessing at a square.
  //
  // Every PageVersion for this session is read with it too - includes all variants of
  // all pages that have been generated (or attempted) so far.
  const allPages = session.sessionPages.map((row) => ({
    ...row.page,
    isPreviewPage: row.isPreviewPage,
  }));
  // Pages made from an earlier photo (the customer changed the photo after paying) are no longer shown, but
  // they still count against the tries of their page, so the number per page is sent for the "tries left" text.
  const pageVersions = session.pageVersions.filter(
    (pv) => pv.photoVersion === session.photoChangesUsed
  );
  const earlierPhotoVariants = new Map<string, number>();
  for (const pv of session.pageVersions) {
    if (pv.photoVersion !== session.photoChangesUsed) {
      earlierPhotoVariants.set(pv.pageId, (earlierPhotoVariants.get(pv.pageId) ?? 0) + 1);
    }
  }

  const preview = await getSessionPreviewView(session, pageVersions);

  // Group PageVersions by pageId so we can nest them under each page below.
  // Map<pageId, PageVersion[]>. Constructing this once is O(n); doing
  // .filter() per page below would be O(n²).
  const versionsByPageId = new Map<string, typeof pageVersions>();
  for (const pv of pageVersions) {
    const existing = versionsByPageId.get(pv.pageId);
    if (existing) {
      existing.push(pv);
    } else {
      versionsByPageId.set(pv.pageId, [pv]);
    }
  }

  // Shape each page with its variants nested underneath.
  const pages = allPages.map((page) => {
    const variants = (versionsByPageId.get(page.id) ?? []).map((pv) => ({
      pageVersionId: pv.id,
      variantIndex: pv.variantIndex,
      status: pv.status,
      // finalImageUrl is the print master (multi-MB PNG); displayImageUrl is the
      // web derivative and is what clients should render. Null on rows generated
      // before the derivative existed, or where building it failed - fall back
      // to finalImageUrl in that case.
      // A page that is not free has no pictures until it is bought, as preview or with the book.
      ...customerImages(
        pv,
        hidesPage(
          { pageId: page.id, isPreviewPage: page.isPreviewPage },
          session.order,
          session.paidPreview,
          preview.movedAway
        )
      ),
      isSelected: pv.isSelected,
      errorMessage: pv.errorMessage,
    }));

    return {
      pageId: page.id,
      pageNumber: page.pageNumber,
      isPreviewPage: page.isPreviewPage,
      isPaidPreview: preview.unlockedPageIds.has(page.id),
      hasFace: page.hasFace,
      // ⚠️ Shown by the frontend (app/types/session.ts): pages of this page made from an earlier photo.
      earlierPhotoVariants: earlierPhotoVariants.get(page.id) ?? 0,
      // Null until the admin attaches artwork - clients must fall back rather
      // than assume a URL is present.
      artworkUrl: page.artworkUrl,
      artworkWidth: page.artworkWidth,
      artworkHeight: page.artworkHeight,
      variants,
    };
  });

  // Exempt statuses (AWAITING_PAYMENT + post-payment) are never treated
  // as expired, matching assertNotExpired and sweepExpiredSessions.
  // An unpaid session whose files were deleted (feature 6) counts as expired too, so every existing expiry
  // branch of the preview page, the preloader, the resume check and the websocket applies to it.
  const unpaidAndDeleted =
    (!!session.filesDeletedAt || !!session.photoDeletedAt) &&
    (!session.order || session.order.status === "CREATED");
  const isExpired =
    unpaidAndDeleted ||
    (session.expiresAt < new Date() &&
      !EXPIRY_EXEMPT_STATUSES.includes(session.status));

  // Only an order whose coupon changed during checkout can have such a payment.
  const extraRefunds = session.order?.supersededRazorpayOrderIds?.length
    ? await prisma.extraPaymentRefund.findMany({
        where: { orderId: session.order.id },
        select: { razorpayPaymentId: true },
      })
    : [];

  return {
    id: session.id,
    comicId: session.comicId,
    userId: session.userId,
    childName: session.childName,
    pronounKey: session.pronounKey,
    age: session.age,
    birthMonth: session.birthMonth,
    notificationEmail: session.notificationEmail,
    coverType: session.coverType,
    status: session.status,
    bestPhotoUrl: session.bestPhotoUrl,
    shippingName: session.shippingName,
    shippingLine1: session.shippingLine1,
    shippingLine2: session.shippingLine2,
    shippingCity: session.shippingCity,
    shippingState: session.shippingState,
    shippingZip: session.shippingZip,
    shippingCountry: session.shippingCountry,
    shippingPhone: session.shippingPhone,
    wsRoomToken: session.wsRoomToken,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    expiresAt: session.expiresAt,
    isExpired,
    photoDeleted: !!session.photoDeletedAt,
    filesDeleted: !!session.filesDeletedAt,
    pdfDeleted: !!session.order?.pdfDeletedAt,
    paidAfterDeletion: !!session.order?.paidAfterDeletionAt,
    comic: session.comic,
    pages,
    // ⚠️ Shown by the frontend (app/types/session.ts): the photo changes a paid book has used, and the most it may use.
    photoChanges: {
      used: session.photoChangesUsed,
      max: MAX_PHOTO_CHANGES_AFTER_PAYMENT,
      extraTries: session.photoChangesUsed * PHOTO_CHANGE_EXTRA_TRIES,
    },
    coupon: couponSummary(session.order),
    // ⚠️ Both are shown by the frontend (app/types/paidPreview.ts).
    paidPreview: preview.paidPreview,
    previewCredit: preview.previewCredit,
    previewMove: preview.previewMove,
    // ⚠️ Both are shown by the frontend (app/types/session.ts).
    cancellation:
      session.order?.status === "CANCELLED"
        ? { refund: cancellationRefund(session.order) }
        : null,
    refundedPaymentIds: extraRefunds.map((r) => r.razorpayPaymentId),
  };
};

const EXTENSION_TO_CONTENT_TYPE: Record<
  "jpg" | "jpeg" | "png" | "webp",
  string
> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

const PHOTO_UPLOAD_EXPIRY_SECONDS = 5 * 60; // 5 minutes - plenty of time for a direct browser upload

// Both photo endpoints gate on this same list: CREATED is the first upload,
// PHOTO_UPLOADED is the user swapping in a better photo before generation
// starts. Kept as ONE constant precisely because the two halves drifted apart
// once - confirm was widened to allow re-uploads while upload-url stayed at
// CREATED only, which made re-upload unreachable from the frontend.
const PHOTO_MUTABLE_STATUSES: OrderSessionStatus[] = [
  "CREATED",
  "PHOTO_UPLOADED",
];

export async function createPhotoUploadUrl(
  sessionId: string,
  fileExtension: "jpg" | "jpeg" | "png" | "webp"
) {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
  });

  if (!session) {
    throw new NotFoundError("OrderSession not found");
  }

  // Counted only once the session is known to exist, so a made-up session id
  // can never create a counter in Redis.
  const uploadLimit = await hitLimit(
    "upload-url-session",
    sessionId,
    MAX_UPLOAD_URLS_PER_SESSION,
    UPLOAD_URL_SESSION_WINDOW_SECONDS
  );
  if (!uploadLimit.allowed) {
    throw new TooManyRequestsError(
      TOO_MANY_REQUESTS_MESSAGE,
      uploadLimit.retryAfterSeconds
    );
  }

  await assertNotExpired(session);
  assertFilesNotDeleted(session, null);

  if (!PHOTO_MUTABLE_STATUSES.includes(session.status)) {
    throw new ConflictError(
      `Photo upload is only allowed before generation starts. Current status: ${session.status}`
    );
  }

  const key = `sessions/${sessionId}/photo-${Date.now()}.${fileExtension}`;
  const contentType = EXTENSION_TO_CONTENT_TYPE[fileExtension];

  const uploadUrl = await getSignedUploadUrl(
    "private",
    key,
    contentType,
    PHOTO_UPLOAD_EXPIRY_SECONDS
  );

  return { uploadUrl, key };
}

export async function confirmSessionPhoto(sessionId: string, key: string) {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
  });

  if (!session) {
    throw new NotFoundError("OrderSession not found");
  }

  // The book's files were deleted: a late upload is removed, not kept. Before the expiry and status
  // checks on purpose, because a deleted book is also expired. Only a key in this session's folder.
  if (
    (session.filesDeletedAt || session.photoDeletedAt) &&
    key.startsWith(`sessions/${sessionId}/`) &&
    !key.includes("..")
  ) {
    try {
      await deleteFile("private", key);
    } catch (error) {
      logger.warn({ sessionId, key, err: error }, "confirmSessionPhoto: could not delete a late upload");
    }
    throw new PreviewDeletedError();
  }

  await assertNotExpired(session);

  if (!PHOTO_MUTABLE_STATUSES.includes(session.status)) {
    throw new ConflictError(
      `Photo confirm is only allowed before generation starts. Current status: ${session.status}`
    );
  }
  // Audit 8.2 - key ownership check. Rejects keys from other sessions'
  // folders (or malformed paths) before writing to the DB.
  const expectedPrefix = `sessions/${sessionId}/`;
  if (!key.startsWith(expectedPrefix)) {
    logger.warn(
      { sessionId, key },
      "confirmSessionPhoto: rejected key from outside this session's folder"
    );
    throw new ValidationError(
      "The provided key does not belong to this session."
    );
  }

  // Keys are literal in storage, so these never name a different object today; refuse them anyway
  // before any storage call.
  if (key.includes("..") || key.includes("//") || key.includes("\\")) {
    throw new ValidationError("The provided key is not valid.");
  }

  // A real key is short and plain text; refuse an overlong one or one with a control character
  // (newline, tab and the like) before any storage call.
  if (key.length > 300 || /[\u0000-\u001f]/.test(key)) {
    throw new ValidationError("The provided key is not valid.");
  }

  // Confirming the key that is already confirmed again (a double click, a retry after a slow
  // answer) must not run the checks below: a refusal there deletes the object, and that object is
  // the live photo. If the stored file was replaced by a bad one after the first confirm, the
  // generation worker checks the type and size again before it uses the photo.
  if (session.bestPhotoUrl === key) {
    return { session };
  }

  // R2 cannot limit an upload's size or type when the browser sends it, so the stored
  // file is checked here. A refused file is deleted so it does not sit in storage.
  const refusePhoto = async (message: string): Promise<never> => {
    try {
      await deleteFile("private", key);
    } catch (error) {
      logger.warn({ sessionId, key, err: error }, "confirmSessionPhoto: could not delete a refused photo");
    }
    throw new ValidationError(message);
  };

  const info = await getObjectInfo("private", key);
  if (!info) {
    throw new ValidationError("The photo was not uploaded. Please try again.");
  }
  if (info.contentLength > MAX_PHOTO_BYTES) {
    return refusePhoto("The photo is too large. Please choose a smaller photo.");
  }
  if (info.contentLength < MIN_PHOTO_BYTES) {
    return refusePhoto("The photo could not be read. Please choose another photo.");
  }
  const head = await readObjectHead("private", key, PHOTO_SIGNATURE_BYTES);
  const detectedKind = detectPhotoKind(head);
  if (!detectedKind || detectedKind !== photoKindFromKey(key)) {
    return refusePhoto("Please upload a JPG, PNG or WebP photo.");
  }

  const updatedSession = await prisma.orderSession.update({
    where: { id: sessionId },
    data: {
      rawPhotoUrls: [key],
      bestPhotoUrl: key,
      status: "PHOTO_UPLOADED",
    },
  });

  return { session: updatedSession };
}

interface CompletenessResult {
  isComplete: boolean;
  missingFields: string[];
}

function isSessionCompleteForGeneration(
  session: OrderSession
): CompletenessResult {
  const missingFields: string[] = [];

  if (session.childName === null) missingFields.push("childName");
  if (session.age === null) missingFields.push("age");
  if (session.pronounKey === null) missingFields.push("pronounKey");
  if (session.bestPhotoUrl === null) missingFields.push("photo");

  return {
    isComplete: missingFields.length === 0,
    missingFields,
  };
}

async function enqueuePreviewGenerationJobs(
  orderSessionId: string,
  isSample = false
): Promise<number> {
  // STEP 1: Find this session's preview pages.
  //
  // The session's frozen SessionPage list is the source of truth: the pages
  // the comic had when the session was created, with the free/paid flag they
  // had then. The admin picks WHICH pages are free (any subset, not
  // necessarily the first N); Comic.freePreviewPages is admin-side metadata
  // and plays no part here.
  const previewPages = await getSessionPages(orderSessionId, {
    isPreviewPage: true,
  });

  if (previewPages.length === 0) {
    logger.warn(
      { orderSessionId },
      "enqueuePreviewGenerationJobs: session has no preview pages"
    );
    return 0;
  }

  // Step 2: Recover any rows left behind by a previous failed attempt.
  //
  // Rows are committed to Postgres BEFORE anything is written to Redis, so a
  // Redis outage leaves QUEUED rows with no job to ever pick them up. Those
  // rows occupy @@unique([orderSessionId, pageId, variantIndex]), so blindly
  // creating fresh ones on retry throws P2002 and the session can never
  // recover. Reuse what already exists; create only what is missing.
  const existingRows = await prisma.pageVersion.findMany({
    where: {
      orderSessionId,
      variantIndex: 0,
      pageId: { in: previewPages.map((page) => page.id) },
    },
  });

  const existingPageIds = new Set(existingRows.map((row) => row.pageId));
  const pagesNeedingRows = previewPages.filter(
    (page) => !existingPageIds.has(page.id)
  );

  if (existingRows.length > 0) {
    logger.info(
      {
        orderSessionId,
        reused: existingRows.length,
        created: pagesNeedingRows.length,
      },
      "enqueuePreviewGenerationJobs: reusing PageVersion rows from a prior failed attempt"
    );
  }

  // Step 3: Create the missing rows atomically.
  // If any INSERT fails, none of them persist - user retries cleanly.
  const createdRows =
    pagesNeedingRows.length > 0
      ? await prisma.$transaction(
          pagesNeedingRows.map((page) =>
            prisma.pageVersion.create({
              data: {
                orderSessionId,
                pageId: page.id,
                variantIndex: 0,
                status: "QUEUED",
              },
            })
          )
        )
      : [];

  // Step 4: Work out which rows actually need a job.
  //
  // A reused row that already reached SD_READY is finished - re-queueing it
  // would only make the worker re-emit page:ready for no reason. A reused row
  // whose job is still live in Redis is already being handled - re-queueing it
  // would generate the page twice. Everything else (QUEUED orphans, FAILED
  // rows, rows stranded mid-pipeline) gets reset to QUEUED so the DB reflects
  // that they are waiting again.
  const createdIds = new Set(createdRows.map((row) => row.id));
  const unfinishedRows = [...existingRows, ...createdRows].filter(
    (row) => row.status !== "SD_READY"
  );

  const reusedNeedingJobs = await filterRowsNeedingJobs(
    unfinishedRows.filter((row) => !createdIds.has(row.id)).map((row) => row.id)
  );

  const rowsToEnqueue = unfinishedRows.filter(
    (row) => createdIds.has(row.id) || reusedNeedingJobs.has(row.id)
  );

  const staleRowIds = rowsToEnqueue
    .filter((row) => row.status !== "QUEUED")
    .map((row) => row.id);

  if (staleRowIds.length > 0) {
    await prisma.pageVersion.updateMany({
      where: { id: { in: staleRowIds } },
      data: { status: "QUEUED", errorMessage: null, comfyJobId: null },
    });
  }

  // Step 5: Enqueue BullMQ jobs - one per row, with priority, in one call.
  // Runs AFTER all DB writes commit, so a Redis failure here can't
  // orphan the DB rows in an inconsistent state.
  //
  // Pairing is by pageId lookup rather than array index: existing and created
  // rows come from two different queries, so positional pairing against
  // previewPages would silently attach the wrong priority to the wrong page.
  const pageById = new Map(previewPages.map((page) => [page.id, page]));

  // Free preview pages share one daily allowance. A refusal here leaves the
  // rows QUEUED and the session status unchanged, so the customer can retry.
  // If the queue itself then fails, the allowance is not handed back (except on a time-out, below): counting
  // too much for a day is the safe side, and the count expires on its own.
  // An admin's sample book is not a visitor's free preview, so it is not counted.
  const countedDay = isSample
    ? null
    : await reservePreviewJobs(rowsToEnqueue.length);

  try {
    await addPageJobs(
      rowsToEnqueue.map((row) => ({
        pageVersionId: row.id,
        pageNumber: pageById.get(row.pageId)!.pageNumber,
      }))
    );
  } catch (err) {
    // The queue did not answer in time: the customer is told to try again, and that try counts again, so the
    // allowance is handed back (the jobs may still land later; counting a little too little is the safe side here).
    if (err instanceof QueueTimeoutError) {
      await releasePreviewJobs(rowsToEnqueue.length, countedDay);
    }
    throw err;
  }

  logger.info(
    {
      orderSessionId,
      jobCount: rowsToEnqueue.length,
      alreadyQueued: unfinishedRows.length - rowsToEnqueue.length,
    },
    "Preview generation jobs enqueued"
  );

  return rowsToEnqueue.length;
}

const GENERATABLE_STATUSES: OrderSessionStatus[] = [
  "CREATED",
  "PHOTO_UPLOADED",
];

export async function triggerGeneration(sessionId: string) {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    include: { comic: true },
  });

  if (!session) {
    throw new NotFoundError("OrderSession not found");
  }

  await assertNotExpired(session);

  if (!GENERATABLE_STATUSES.includes(session.status)) {
    throw new ConflictError(
      `Cannot trigger generation: session status is already '${session.status}'`
    );
  }

  const { isComplete, missingFields } = isSessionCompleteForGeneration(session);

  if (!isComplete) {
    throw new ValidationError(
      `Session is missing required fields: ${missingFields.join(", ")}`
    );
  }

  const jobsEnqueued = await enqueuePreviewGenerationJobs(
    sessionId,
    session.isSample
  );

  await prisma.orderSession.update({
    where: { id: sessionId },
    data: { status: "GENERATING_PREVIEW" },
  });

  return { status: "GENERATING_PREVIEW" as const, jobsEnqueued };
}

const REGENERATABLE_STATUSES: OrderSessionStatus[] = [
  "GENERATING_PREVIEW",
  "PREVIEW_READY",
  "GENERATING_PAID",
  "PAID_PAGES_READY",
  "FAILED",
];

/**
 * A session that FAILED after the customer paid: every paid page failed, so
 * maybeMarkPaidReady set the session to FAILED and left the order at PAID. It is
 * still a paid book. Treated like an unpaid FAILED session it expired after seven
 * days, got the free-preview regeneration cap, and was sent back to the preview
 * stage, from where it reached PREVIEW_READY with the order still PAID and could
 * never be printed.
 */
async function isFailedAfterPayment(session: {
  id: string;
  status: OrderSessionStatus;
}): Promise<boolean> {
  if (session.status !== "FAILED") return false;
  const order = await prisma.order.findUnique({
    where: { orderSessionId: session.id },
    select: { status: true },
  });
  // GENERATED: a book whose pages were all made again with a new photo and every one failed.
  return order?.status === "PAID" || order?.status === "GENERATED";
}

export async function regeneratePage(sessionId: string, pageNumber: number) {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    include: {
      order: { select: { status: true, cancelRequestedAt: true } },
      paidPreview: { select: { status: true } },
    },
  });

  if (!session) {
    throw new NotFoundError("OrderSession not found");
  }

  if (isCancelLocked(session.order)) {
    throw new ConflictError("This order was cancelled, its pages cannot be remade.");
  }

  // Automatic data deletion (feature 6): the photo is gone, so no page can be made, paid or not.
  if (session.filesDeletedAt || session.photoDeletedAt) {
    throw new ConflictError(
      "The photo of this book was deleted for your privacy, so its pages cannot be remade. Please contact us."
    );
  }

  const failedAfterPayment = await isFailedAfterPayment(session);

  // A paid session does not expire, whatever state it is in.
  if (!failedAfterPayment) await assertNotExpired(session);

  // Only a page of THIS session's book can be regenerated - a page the admin
  // added after the session started is not part of it.
  const sessionPage = await prisma.sessionPage.findFirst({
    where: { orderSessionId: sessionId, page: { pageNumber } },
    select: { page: true, isPreviewPage: true },
  });

  if (!sessionPage) {
    throw new NotFoundError(`Page ${pageNumber} is not part of this book`);
  }

  const { page } = sessionPage;

  // A failed page of a paid preview may be tried again before the book is bought. Its finished
  // pages cannot be remade until then.
  if (
    session.paidPreview?.status === "PAID" &&
    !sessionPage.isPreviewPage &&
    !failedAfterPayment &&
    !POST_PAYMENT_STATUSES.includes(session.status) &&
    (await claimPreviewPageRetry(sessionId, page.id))
  ) {
    await enqueuePaidGenerationJobs(sessionId, [page.id]);
    return { queued: true, pageNumber, variantIndex: 0, hasPaid: false };
  }

  if (
    session.paidPreview?.status === "PAID" &&
    !sessionPage.isPreviewPage &&
    !failedAfterPayment &&
    !POST_PAYMENT_STATUSES.includes(session.status)
  ) {
    throw new ConflictError(
      "This page cannot be made again before you buy the book. Please contact us if it did not come out."
    );
  }

  if (!REGENERATABLE_STATUSES.includes(session.status)) {
    throw new ConflictError(
      `Cannot regenerate: session is not in an active generation stage (current status: ${session.status})`
    );
  }

  const hasPaid =
    failedAfterPayment || POST_PAYMENT_STATUSES.includes(session.status);

  // The paid pages are made only after payment. Generation starts with the free
  // preview pages alone, so an unpaid book must not be able to ask for the rest.
  if (!hasPaid && !sessionPage.isPreviewPage) {
    throw new ConflictError(
      `Page ${pageNumber} can be made only after payment`
    );
  }

  const cap = hasPaid
    ? MAX_VARIANTS_AFTER_PAYMENT
    : MAX_VARIANTS_BEFORE_PAYMENT;

  // Free preview pages share one daily allowance; the pages of a paid book never count.
  // Taken before the row is created so a refusal leaves nothing behind.
  // An admin's sample book is not a visitor's free preview, so it is not counted.
  const countedDay =
    !hasPaid && !session.isSample ? await reservePreviewJobs(1) : null;

  // Count + cap check + row creation all in one transaction.
  // Prevents variantIndex races if the user double-clicks regenerate.

  const newRow = await prisma.$transaction(async (tx) => {
    const existingVariantCount = await tx.pageVersion.count({
      where: { orderSessionId: sessionId, pageId: page.id },
    });

    // The photo this page is made from is fixed when it is queued. The cap is ONE total per page over all photos
    // of the book (every page is paid image work, whichever photo it was made from): the usual cap plus
    // PHOTO_CHANGE_EXTRA_TRIES for each photo change, so each change leaves room for a try on the new photo. The
    // new page gets the next free variant number, which is unique over all photos of the book.
    const photoVersion =
      (
        await tx.orderSession.findUnique({
          where: { id: sessionId },
          select: { photoChangesUsed: true },
        })
      )?.photoChangesUsed ?? 0;
    const totalCap = cap + PHOTO_CHANGE_EXTRA_TRIES * photoVersion;

    if (existingVariantCount >= totalCap) {
      throw new ConflictError(
        `Maximum regenerations (${totalCap}) already reached for page ${pageNumber}`
      );
    }

    return tx.pageVersion.create({
      data: {
        orderSessionId: sessionId,
        pageId: page.id,
        variantIndex: existingVariantCount,
        photoVersion,
        status: "QUEUED",
      },
    });
  }).catch(async (err) => {
    // No new page was started, so the allowance is handed back.
    await releasePreviewJobs(1, countedDay);
    throw err;
  });

  // A FAILED session is regeneratable, but maybeMarkPreviewComplete only flips
  // sessions that are currently GENERATING_PREVIEW. Without moving the session
  // back first, a successful regeneration would write SD_READY on the page and
  // leave the session stuck at FAILED forever.
  //
  // This runs BEFORE the enqueue on purpose: the worker has concurrency 5 and
  // picks jobs up immediately, so flipping afterwards would race a fast page
  // finishing, no-opping the guard, and stranding the session the other way.
  //
  // updateMany + status guard makes concurrent regenerations safe - the second
  // one matches zero rows and no-ops. No rollback if the enqueue below throws:
  // GENERATING_PREVIEW is itself regeneratable, so the user retrying re-enters
  // the normal path, and a rollback would race a sibling regeneration that did
  // enqueue successfully.
  //
  // A session that failed AFTER payment goes back to GENERATING_PAID, the stage
  // whose completion check (maybeMarkPaidReady) ends in PAID_PAGES_READY and the
  // order GENERATED; GENERATING_PREVIEW would end in PREVIEW_READY.
  if (session.status === "FAILED") {
    const to = failedAfterPayment ? "GENERATING_PAID" : "GENERATING_PREVIEW";
    const { count } = await prisma.orderSession.updateMany({
      where: { id: sessionId, status: "FAILED" },
      data: { status: to },
    });

    if (count > 0) {
      logger.info(
        { sessionId, pageNumber, to },
        "Session moved out of FAILED to accept a regeneration"
      );
    }
  }

  try {
    await addPageJobs([
      { pageVersionId: newRow.id, pageNumber: page.pageNumber },
    ]);
  } catch (err) {
    // Same as the preview path: the try again counts again, so the allowance is handed back on a time-out.
    if (err instanceof QueueTimeoutError) await releasePreviewJobs(1, countedDay);
    throw err;
  }

  logger.info(
    { sessionId, pageNumber, variantIndex: newRow.variantIndex },
    "Page regeneration job enqueued"
  );

  return {
    queued: true,
    pageNumber,
    variantIndex: newRow.variantIndex,
    hasPaid,
  };
}

export async function attachUserToSession(sessionId: string, userId: string) {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
  });

  if (!session) {
    throw new NotFoundError("OrderSession not found");
  }

  if (session.isSample) {
    throw new ConflictError(SAMPLE_REFUSAL_MESSAGE);
  }

  await assertNotExpired(session);

  if (session.userId === userId) {
    return session;
  }

  if (session.userId !== null) {
    throw new ConflictError("Session already belongs to another user");
  }

  // A delivery address is only entered after sign-in, so an ownerless session
  // that already holds one lost its owner (the account was deleted). Do not
  // hand that address to whoever attaches next.
  if (
    session.shippingName ||
    session.shippingLine1 ||
    session.shippingLine2 ||
    session.shippingCity ||
    session.shippingState ||
    session.shippingZip ||
    session.shippingPhone
  ) {
    throw new ConflictError("Session already belongs to another user");
  }

  // Only claim the session while it still has no owner: two callers can both
  // have read it as ownerless, and the second write must not take it over.
  const { count } = await prisma.orderSession.updateMany({
    where: { id: sessionId, userId: null },
    data: { userId },
  });

  const current = await prisma.orderSession.findUnique({
    where: { id: sessionId },
  });

  if (count === 0 && current?.userId !== userId) {
    throw new ConflictError("Session already belongs to another user");
  }

  return current as NonNullable<typeof current>;
}

async function enqueuePaidGenerationJobs(
  orderSessionId: string,
  /** Only these pages: the extra pages of a paid preview, before the book is bought. */
  onlyPageIds?: string[]
): Promise<number> {
  // Paid pages = every page of this session's book NOT flagged as preview -
  // its frozen SessionPage list, so a page added after the session started is
  // never generated for it.
  const paidPages = (
    await getSessionPages(orderSessionId, {
      isPreviewPage: false,
    })
  ).filter((page) => !onlyPageIds || onlyPageIds.includes(page.id));

  if (paidPages.length === 0) {
    logger.warn(
      { orderSessionId },
      "enqueuePaidGenerationJobs: session has no paid pages"
    );
    return 0;
  }

  // Orphan-row recovery - same reasoning as preview: a Redis outage
  // during a previous attempt can leave QUEUED rows the worker never picks up.
  const existingRows = await prisma.pageVersion.findMany({
    where: {
      orderSessionId,
      variantIndex: 0,
      pageId: { in: paidPages.map((page) => page.id) },
    },
  });

  const existingPageIds = new Set(existingRows.map((row) => row.pageId));
  const pagesNeedingRows = paidPages.filter(
    (page) => !existingPageIds.has(page.id)
  );

  if (existingRows.length > 0) {
    logger.info(
      {
        orderSessionId,
        reused: existingRows.length,
        created: pagesNeedingRows.length,
      },
      "enqueuePaidGenerationJobs: reusing PageVersion rows from a prior attempt"
    );
  }

  const createdRows =
    pagesNeedingRows.length > 0
      ? await prisma.$transaction(
          pagesNeedingRows.map((page) =>
            prisma.pageVersion.create({
              data: {
                orderSessionId,
                pageId: page.id,
                variantIndex: 0,
                status: "QUEUED",
              },
            })
          )
        )
      : [];

  // Same selection as the preview path - see its Step 4 for the reasoning.
  // On a Razorpay webhook retry this is what stops pages that are still
  // queued from the first attempt being generated a second time.
  const createdIds = new Set(createdRows.map((row) => row.id));
  const unfinishedRows = [...existingRows, ...createdRows].filter(
    (row) => row.status !== "SD_READY"
  );

  const reusedNeedingJobs = await filterRowsNeedingJobs(
    unfinishedRows.filter((row) => !createdIds.has(row.id)).map((row) => row.id)
  );

  const rowsToEnqueue = unfinishedRows.filter(
    (row) => createdIds.has(row.id) || reusedNeedingJobs.has(row.id)
  );

  const staleRowIds = rowsToEnqueue
    .filter((row) => row.status !== "QUEUED")
    .map((row) => row.id);

  if (staleRowIds.length > 0) {
    await prisma.pageVersion.updateMany({
      where: { id: { in: staleRowIds } },
      data: { status: "QUEUED", errorMessage: null, comfyJobId: null },
    });
  }

  const pageById = new Map(paidPages.map((page) => [page.id, page]));

  await addPageJobs(
    rowsToEnqueue.map((row) => ({
      pageVersionId: row.id,
      pageNumber: pageById.get(row.pageId)!.pageNumber,
    }))
  );

  logger.info(
    {
      orderSessionId,
      jobCount: rowsToEnqueue.length,
      alreadyQueued: unfinishedRows.length - rowsToEnqueue.length,
    },
    "Paid generation jobs enqueued"
  );

  return rowsToEnqueue.length;
}

// Export so webhook service can call it.
export { enqueuePaidGenerationJobs };

type PaidReadyResult = "not-done" | "ready" | "failed";

export async function maybeMarkPaidReady(
  orderSessionId: string
): Promise<PaidReadyResult> {
  // Paid pages = this session's frozen pages NOT flagged as preview. Same
  // list enqueuePaidGenerationJobs uses - counting the comic's live pages
  // instead would stall the session forever the moment the admin added one.
  //
  // After a photo change every page of the book is made again, so then the free pages count too, and only the
  // pages made from the current photo do.
  const photoVersion =
    (
      await prisma.orderSession.findUnique({
        where: { id: orderSessionId },
        select: { photoChangesUsed: true },
      })
    )?.photoChangesUsed ?? 0;

  const paidPageIds = (
    await prisma.sessionPage.findMany({
      where: {
        orderSessionId,
        ...(photoVersion === 0 ? { isPreviewPage: false } : {}),
      },
      select: { pageId: true },
    })
  ).map((row) => row.pageId);

  const totalPaidPages = paidPageIds.length;

  // No paid pages in this book means nothing was enqueued. Never flip.
  if (totalPaidPages === 0) return "not-done";

  // A page that is being made again is not settled, even if an older variant of
  // it failed: the terminal-row count below would otherwise call the book ready
  // (and email the customer) while a page is still running. Same rule
  // sendToPrint already enforces. A row that never leaves flight is failed by the
  // stuck-page sweeper, whose failure path calls this function again.
  const stillBeingMade = await prisma.pageVersion.findFirst({
    where: {
      orderSessionId,
      pageId: { in: paidPageIds },
      status: { notIn: ["SD_READY", "FAILED"] },
      photoVersion,
    },
    select: { id: true },
  });
  if (stillBeingMade) return "not-done";

  // Every terminal PageVersion row for this session's paid pages. Same shape
  // as the preview helper - deliberately NOT distinct on pageId because a
  // page can hold a failed attempt + a successful regeneration and both
  // matter for the "did ANY variant succeed" question.
  const terminalRows = await prisma.pageVersion.findMany({
    where: {
      orderSessionId,
      status: { in: ["SD_READY", "FAILED"] },
      pageId: { in: paidPageIds },
      photoVersion,
    },
    select: { pageId: true, status: true },
  });

  const terminalPageIds = new Set<string>();
  const succeededPageIds = new Set<string>();

  for (const row of terminalRows) {
    terminalPageIds.add(row.pageId);
    if (row.status === "SD_READY") succeededPageIds.add(row.pageId);
  }

  // Not every paid page has settled yet - nothing to do.
  if (terminalPageIds.size < totalPaidPages) return "not-done";

  // Success-wins: any single SD_READY page keeps the session recoverable
  // (customer can regenerate the failed pages individually).
  const anySuccess = succeededPageIds.size > 0;
  const targetStatus = anySuccess ? "PAID_PAGES_READY" : "FAILED";

  // Two rows must move together (Session + Order on success). Wrap in a
  // transaction so a partial flip is impossible. No Redis enqueues inside -
  // per DECISIONS, Redis calls never live inside $transaction.
  const flipped = await prisma.$transaction(async (tx) => {
    const { count } = await tx.orderSession.updateMany({
      where: {
        id: orderSessionId,
        status: "GENERATING_PAID", // guard is IN the query
        // A cancelled order's book is never announced as ready.
        NOT: { order: { is: { cancelRequestedAt: { not: null } } } },
      },
      data: { status: targetStatus },
    });

    // Someone else already flipped it - bail out of the transaction with
    // no Order flip. Their transaction did (or will do) the Order flip.
    if (count === 0) return false;

    // Only flip the Order on the success branch. On all-failure we leave
    // Order at PAID for admin review (see block comment above).
    if (anySuccess) {
      await tx.order.updateMany({
        where: { orderSessionId, status: "PAID" },
        data: { status: "GENERATED" },
      });
    }

    return true;
  });

  if (!flipped) return "not-done";

  return anySuccess ? "ready" : "failed";
}

// ============================================================================
// CHANGING THE PHOTO AFTER PAYMENT
// ============================================================================

/**
 * A customer who has paid may replace the child photo up to MAX_PHOTO_CHANGES_AFTER_PAYMENT times, until the
 * book is sent to print. Every change makes every page of the book again from the new photo (free for the
 * customer, paid for by us at the image service), so a change is counted only once it has really started.
 *
 * The pages made from an earlier photo stay in the database (they carry a lower `photoVersion`) but are no
 * longer shown, selected or printed. `OrderSession.photoChangesUsed` is both the counter and the number of
 * the current photo.
 *
 * Only the owner may do this (the book link alone is not enough, unlike the first photo), and only while the
 * session is PAID_PAGES_READY: the pages are ready, nothing is being made and nothing has been printed.
 */

// Shown to the customer: they name no status, field or id.
const PHOTO_CHANGE_MESSAGES = {
  notPaid: "The photo can be changed here once the book is paid for. Before that, use Upload Another Photo.",
  stillMaking: "Your pages are still being made. You can change the photo once they are ready.",
  sentToPrint: "This book has been sent to print, so its photo can no longer be changed.",
  cancelled: "This order was cancelled, so its photo cannot be changed.",
  usedUp: `You have used all ${MAX_PHOTO_CHANGES_AFTER_PAYMENT} photo changes for this book.`,
  inFlight: "A page is still being made. Please wait until it is ready, then change the photo.",
  contact: "This book's photo cannot be changed right now. Please contact us.",
  moved: "Your book changed while the photo was being sent. Please reload the page and try again.",
  samePhoto: "This is the photo the book is already made from. Please choose a different photo.",
} as const;

type PhotoChangeSession = Awaited<ReturnType<typeof loadSessionForPhotoChange>>;

async function loadSessionForPhotoChange(sessionId: string, userId: string) {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    include: { order: { select: { status: true, cancelRequestedAt: true } } },
  });

  if (!session) {
    throw new NotFoundError("OrderSession not found");
  }

  if (session.isSample) {
    throw new ConflictError(SAMPLE_REFUSAL_MESSAGE);
  }

  // Ownership: mirrors sendToPrint. An anonymous session has no owner and cannot be a paid book.
  if (!session.userId || session.userId !== userId) {
    throw new ForbiddenError(
      "You do not have permission to change the photo of this book"
    );
  }

  return session;
}

/**
 * A photo change that ended with every new page failed leaves the book FAILED with its order still GENERATED
 * (the pages of the earlier photo are hidden). The customer may then try again with another photo, and that
 * try is not counted: the change that already failed was.
 */
async function isRetryAfterFailedRemake(session: PhotoChangeSession): Promise<boolean> {
  if (
    session.status !== "FAILED" ||
    session.order?.status !== "GENERATED" ||
    session.photoChangesUsed < 1
  ) {
    return false;
  }
  const ready = await prisma.pageVersion.findFirst({
    where: {
      orderSessionId: session.id,
      photoVersion: session.photoChangesUsed,
      status: "SD_READY",
    },
    select: { id: true },
  });
  return ready === null;
}

/** Throws the customer-facing reason when this book's photo cannot be changed right now. */
function assertPhotoChangeAllowed(
  session: PhotoChangeSession,
  retryAfterFailedRemake = false
): void {
  if (isCancelLocked(session.order)) {
    throw new ConflictError(PHOTO_CHANGE_MESSAGES.cancelled);
  }

  if (session.filesDeletedAt || session.photoDeletedAt) {
    throw new ConflictError(
      "The photo of this book was deleted for your privacy, so it cannot be changed. Please contact us."
    );
  }

  if (retryAfterFailedRemake) return;

  if (session.status === "PAID" || session.status === "GENERATING_PAID") {
    throw new ConflictError(PHOTO_CHANGE_MESSAGES.stillMaking);
  }

  if (session.status !== "PAID_PAGES_READY") {
    // Printing, shipped or done: the print file is made (or being made), nothing may change.
    if (FIELDS_LOCKED_STATUSES.includes(session.status)) {
      throw new ConflictError(PHOTO_CHANGE_MESSAGES.sentToPrint);
    }
    // A paid book whose pages all failed, or a book that is not paid at all.
    throw new ConflictError(
      session.order && session.order.status !== "CREATED"
        ? PHOTO_CHANGE_MESSAGES.contact
        : PHOTO_CHANGE_MESSAGES.notPaid
    );
  }

  if (session.order?.status !== "GENERATED") {
    throw new ConflictError(PHOTO_CHANGE_MESSAGES.contact);
  }

  if (session.photoChangesUsed >= MAX_PHOTO_CHANGES_AFTER_PAYMENT) {
    throw new ConflictError(PHOTO_CHANGE_MESSAGES.usedUp);
  }
}

/** A signed upload address for the new photo. Same file rules as the first photo, but owner only. */
export async function createPhotoChangeUploadUrl(
  sessionId: string,
  userId: string,
  fileExtension: "jpg" | "jpeg" | "png" | "webp"
) {
  const session = await loadSessionForPhotoChange(sessionId, userId);
  assertPhotoChangeAllowed(session, await isRetryAfterFailedRemake(session));

  const uploadLimit = await hitLimit(
    "upload-url-session",
    sessionId,
    MAX_UPLOAD_URLS_PER_SESSION,
    UPLOAD_URL_SESSION_WINDOW_SECONDS
  );
  if (!uploadLimit.allowed) {
    throw new TooManyRequestsError(
      TOO_MANY_REQUESTS_MESSAGE,
      uploadLimit.retryAfterSeconds
    );
  }

  const key = `sessions/${sessionId}/photo-${Date.now()}.${fileExtension}`;
  const uploadUrl = await getSignedUploadUrl(
    "private",
    key,
    EXTENSION_TO_CONTENT_TYPE[fileExtension],
    PHOTO_UPLOAD_EXPIRY_SECONDS
  );

  return { uploadUrl, key };
}

/**
 * Replace the photo of a paid book and make every page again from it.
 *
 * Order of work, and why:
 *  1. Check who, which state and how many changes are left.
 *  2. Check the uploaded file (it is deleted if refused), exactly as for the first photo.
 *  3. ONE transaction, database only: flip PAID_PAGES_READY to GENERATING_PAID with the new photo and the
 *     counter one higher, in a single status-guarded update, and write one new page row per page of the
 *     book with the new photo number. If a send to print, a cancel or another change got there first the
 *     update matches nothing, the whole transaction ends and nothing is counted.
 *  4. Only after the commit, queue the jobs (no Redis inside a transaction). If that fails the change is
 *     undone, so a change is counted only when it really started.
 *  5. The old photo file is deleted: no page will be made from it again.
 */
export async function changePhotoAfterPayment(
  sessionId: string,
  userId: string,
  key: string
) {
  const session = await loadSessionForPhotoChange(sessionId, userId);
  const isRetry = await isRetryAfterFailedRemake(session);
  assertPhotoChangeAllowed(session, isRetry);

  // Same key checks as confirmSessionPhoto.
  if (!key.startsWith(`sessions/${sessionId}/`)) {
    logger.warn(
      { sessionId, key },
      "changePhotoAfterPayment: rejected key from outside this session's folder"
    );
    throw new ValidationError("The provided key does not belong to this session.");
  }
  if (key.includes("..") || key.includes("//") || key.includes("\\")) {
    throw new ValidationError("The provided key is not valid.");
  }
  if (key.length > 300 || /[\u0000-\u001f]/.test(key)) {
    throw new ValidationError("The provided key is not valid.");
  }
  if (key === session.bestPhotoUrl) {
    throw new ValidationError(PHOTO_CHANGE_MESSAGES.samePhoto);
  }

  const refusePhoto = async (message: string): Promise<never> => {
    try {
      await deleteFile("private", key);
    } catch (error) {
      logger.warn({ sessionId, key, err: error }, "changePhotoAfterPayment: could not delete a refused photo");
    }
    throw new ValidationError(message);
  };

  const info = await getObjectInfo("private", key);
  if (!info) {
    throw new ValidationError("The photo was not uploaded. Please try again.");
  }
  if (info.contentLength > MAX_PHOTO_BYTES) {
    return refusePhoto("The photo is too large. Please choose a smaller photo.");
  }
  if (info.contentLength < MIN_PHOTO_BYTES) {
    return refusePhoto("The photo could not be read. Please choose another photo.");
  }
  const head = await readObjectHead("private", key, PHOTO_SIGNATURE_BYTES);
  const detectedKind = detectPhotoKind(head);
  if (!detectedKind || detectedKind !== photoKindFromKey(key)) {
    return refusePhoto("Please upload a JPG, PNG or WebP photo.");
  }

  // A page being made now (the customer's own try again) would run against the new photo, or the old one
  // from the worker's memory. The change waits until nothing is in flight.
  const inFlight = await prisma.pageVersion.findFirst({
    where: {
      orderSessionId: sessionId,
      status: { notIn: ["SD_READY", "FAILED"] },
    },
    select: { id: true },
  });
  if (inFlight) {
    throw new ConflictError(PHOTO_CHANGE_MESSAGES.inFlight);
  }

  const previousPhotoChanges = session.photoChangesUsed;
  // A retry after a failed remake keeps the same photo number and is not counted again.
  const newPhotoVersion = isRetry ? previousPhotoChanges : previousPhotoChanges + 1;
  const previousBestPhotoUrl = session.bestPhotoUrl;
  const previousRawPhotoUrls = session.rawPhotoUrls;

  const rows = await prisma.$transaction(async (tx) => {
    const { count } = await tx.orderSession.updateMany({
      where: {
        id: sessionId,
        status: isRetry ? "FAILED" : "PAID_PAGES_READY",
        // Equal, not "less than": the value this call read and checked. Two changes at once cannot both match.
        photoChangesUsed: previousPhotoChanges,
        filesDeletedAt: null,
        photoDeletedAt: null,
        order: { is: { status: "GENERATED", cancelRequestedAt: null } },
      },
      data: {
        bestPhotoUrl: key,
        rawPhotoUrls: [key],
        status: "GENERATING_PAID",
        ...(isRetry ? {} : { photoChangesUsed: { increment: 1 } }),
      },
    });

    if (count === 0) {
      throw new ConflictError(PHOTO_CHANGE_MESSAGES.moved);
    }

    // One new row per page of THIS book (its frozen page list), numbered after the highest variant of that page.
    const bookPages = await tx.sessionPage.findMany({
      where: { orderSessionId: sessionId },
      select: { pageId: true, page: { select: { pageNumber: true } } },
    });
    const highest = await tx.pageVersion.groupBy({
      by: ["pageId"],
      where: { orderSessionId: sessionId },
      _max: { variantIndex: true },
    });
    const highestByPage = new Map(
      highest.map((row) => [row.pageId, row._max.variantIndex ?? -1])
    );

    const made = bookPages.map((row) => ({
      id: randomUUID(),
      pageId: row.pageId,
      pageNumber: row.page.pageNumber,
      variantIndex: (highestByPage.get(row.pageId) ?? -1) + 1,
    }));

    await tx.pageVersion.createMany({
      data: made.map((row) => ({
        id: row.id,
        orderSessionId: sessionId,
        pageId: row.pageId,
        variantIndex: row.variantIndex,
        photoVersion: newPhotoVersion,
        status: "QUEUED" as const,
      })),
    });

    return made;
  });

  try {
    await addPageJobs(
      rows.map((row) => ({ pageVersionId: row.id, pageNumber: row.pageNumber }))
    );
  } catch (err) {
    // Nothing was queued (or the queue did not answer): put the book back as it was, the change is not counted.
    // The new rows are removed whatever their state, so a job that lands later finds nothing to do.
    logger.error(
      { sessionId, err },
      "changePhotoAfterPayment: could not queue the pages, undoing the change"
    );
    try {
      await prisma.$transaction([
        prisma.pageVersion.deleteMany({
          where: { id: { in: rows.map((row) => row.id) } },
        }),
        prisma.orderSession.updateMany({
          where: {
            id: sessionId,
            status: "GENERATING_PAID",
            photoChangesUsed: newPhotoVersion,
          },
          data: {
            bestPhotoUrl: previousBestPhotoUrl,
            rawPhotoUrls: previousRawPhotoUrls,
            status: isRetry ? "FAILED" : "PAID_PAGES_READY",
            photoChangesUsed: previousPhotoChanges,
          },
        }),
      ]);
      await deleteFile("private", key).catch(() => undefined);
    } catch (undoError) {
      logger.error(
        { sessionId, err: undoError },
        "changePhotoAfterPayment: could not undo the change, an admin must restart the pages"
      );
    }
    throw err;
  }

  // The earlier photo is not needed any more. Best effort: the deletion run removes anything left.
  if (
    previousBestPhotoUrl &&
    previousBestPhotoUrl !== key &&
    previousBestPhotoUrl.startsWith(`sessions/${sessionId}/`)
  ) {
    await deleteFile("private", previousBestPhotoUrl).catch((error) => {
      logger.warn(
        { sessionId, err: error },
        "changePhotoAfterPayment: could not delete the earlier photo"
      );
    });
  }

  logger.info(
    { sessionId, photoChangesUsed: newPhotoVersion, pages: rows.length },
    "Photo changed after payment, every page queued again"
  );

  return {
    queued: true as const,
    pages: rows.length,
    photoChangesUsed: newPhotoVersion,
    photoChangesMax: MAX_PHOTO_CHANGES_AFTER_PAYMENT,
  };
}

// ============================================================================
// SEND-TO-PRINT
// ============================================================================

/**
 * Commit the customer's variant selections, lock the session, and enqueue
 * PDF compilation. Idempotent: a second call at CONFIRMED just re-enqueues
 * the PDF job without touching selections or status.
 *
 * Flow:
 *  1. Fetch session + guards (exists, owned by user, correct status).
 *  2. If already CONFIRMED - jump to enqueue path (idempotent retry).
 *  3. Validate the selection count against the session's own page count.
 *  4. Fetch every referenced PageVersion + check no in-flight variants exist.
 *  5. Transaction: mark selected variants isSelected=true, flip Session to
 *     CONFIRMED, flip Order to CONFIRMED.
 *  6. Enqueue PDF compilation OUTSIDE the transaction. Job ID = sessionId
 *     for BullMQ dedupe (a second call replaces, not duplicates).
 */

export async function sendToPrint(
  sessionId: string,
  userId: string,
  input: SendToPrintInput
) {
  // 1. fetch session with everything we need
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    include: {
      order: true,
      _count: { select: { sessionPages: true } },
    },
  });

  if (!session) {
    throw new NotFoundError("Session not found");
  }

  if (session.isSample) {
    throw new ConflictError(SAMPLE_REFUSAL_MESSAGE);
  }

  // Ownership check - mirrors the pattern in the getUserOrder
  if (session.userId !== userId) {
    throw new ForbiddenError(
      "You do not have permission to send this session to print"
    );
  }

  if (!session.order) {
    // Should be impossible - session at PAID_PAGES_READY/CONFIRMED must have
    // an Order row. Log and reject rather than crash.
    logger.error(
      { sessionId, status: session.status },
      "sendToPrint: session has no Order row despite post-payment status"
    );
    throw new ConflictError("Session has no associated order");
  }

  if (isCancelLocked(session.order)) {
    throw new ConflictError("This order was cancelled. Please contact support");
  }

  // 2. Idempotent retry path - session already CONFIRMED.
  // Just re-enqueue the PDF job (BullMQ dedupes on jobId) and return.

  if (session.status === "CONFIRMED") {
    logger.info(
      { sessionId, orderId: session.order.id },
      "sendToPrint called on already-CONFIRMED session, re-enqueuing PDF job"
    );

    await withinLimit(pdfCompilationQueue.add(
      "compile-pdf",
      { orderSessionId: sessionId },
      { jobId: sessionId } // dedupe key
    ));
    return {
      sessionId,
      orderId: session.order.id,
      status: "CONFIRMED" as const,
      pdfCompilationEnqueued: true,
    };
  }

  // Status guard - everything else is a hard reject.
  if (session.status !== "PAID_PAGES_READY") {
    throw new ConflictError(
      `Session must be at PAID_PAGES_READY to send to print. Current: ${session.status}`
    );
  }

  // 3. One selection per page of THIS session's book. Its frozen page list,
  // not Comic.pageCount - that is the admin's planned total, and the comic may
  // have gained pages since this session started.
  const bookPageCount = session._count.sessionPages;

  if (input.selections.length !== bookPageCount) {
    throw new ValidationError(
      `Expected ${bookPageCount} selections, got ${input.selections.length}`
    );
  }

  // 4a. Reject if any PageVersion for this session is mid-generation.
  // Non-terminal statuses are anything other than SD_READY / FAILED.
  const inFlight = await prisma.pageVersion.findFirst({
    where: {
      orderSessionId: sessionId,
      status: { notIn: ["SD_READY", "FAILED"] },
    },
    select: { id: true, page: { select: { pageNumber: true } } },
  });

  if (inFlight) {
    throw new ConflictError(
      `Cannot send to print: page ${inFlight.page.pageNumber} has a variant still generating. Please wait for it to finish.`
    );
  }

  // 4b. Fetch every referenced PageVersion in one query, then match against
  // the incoming selections. Cheaper than N per-selection lookups.
  const selectedPageNumbers = input.selections.map((s) => s.pageNumber);

  const pageVersions = await prisma.pageVersion.findMany({
    where: {
      orderSessionId: sessionId,
      page: { pageNumber: { in: selectedPageNumbers } },
    },
    select: {
      id: true,
      variantIndex: true,
      status: true,
      pageId: true,
      photoVersion: true,
      page: { select: { pageNumber: true } },
    },
  });

  // Build a lookup: "pageNumber:variantIndex" -> PageVersion
  const versionMap = new Map<string, (typeof pageVersions)[number]>();
  for (const pv of pageVersions) {
    versionMap.set(`${pv.page.pageNumber}:${pv.variantIndex}`, pv);
  }

  // Resolve each selection to a PageVersion id, rejecting missing / not-ready.
  const selectedVersionIds: string[] = [];

  for (const sel of input.selections) {
    const pv = versionMap.get(`${sel.pageNumber}:${sel.variantIndex}`);

    if (!pv) {
      throw new ValidationError(
        `No variant found for page ${sel.pageNumber} variant ${sel.variantIndex}`
      );
    }

    if (pv.status !== "SD_READY") {
      throw new ValidationError(
        `Page ${sel.pageNumber} variant ${sel.variantIndex} is not ready (status: ${pv.status})`
      );
    }

    // A page made from an earlier photo (before a photo change) is never printed.
    if (pv.photoVersion !== session.photoChangesUsed) {
      throw new ValidationError(
        `Page ${sel.pageNumber} variant ${sel.variantIndex} was made from an earlier photo. Please reload the page and choose again.`
      );
    }

    selectedVersionIds.push(pv.id);
  }

  // 5. Transaction - commit selections + flip both status rows atomically.
  // Guards live IN the queries so a concurrent send-to-print can't race us.
  const orderId = session.order.id;

  await prisma.$transaction(async (tx) => {
    // Mark chosen variants
    await tx.pageVersion.updateMany({
      where: { id: { in: selectedVersionIds } },
      data: { isSelected: true },
    });

    // Flip session - guard on PAID_PAGES_READY
    const sessionFlip = await tx.orderSession.updateMany({
      where: { id: sessionId, status: "PAID_PAGES_READY" },
      data: { status: "CONFIRMED" },
    });

    if (sessionFlip.count === 0) {
      // Someone else won the race, or status drifted. Roll back with a
      // meaningful error rather than let a partial commit slip through.
      throw new ConflictError(
        "Session status changed during send-to-print. Please refresh and try again"
      );
    }

    // Flip Order - guard on GENERATED
    const orderFlip = await tx.order.updateMany({
      where: { id: orderId, status: "GENERATED", cancelRequestedAt: null },
      data: { status: "CONFIRMED" },
    });

    if (orderFlip.count === 0) {
      // Session flipped but Order didn't - data inconsistency. Roll back.
      throw new ConflictError(
        "Order status inconsistent. Please contact support"
      );
    }
  });

  logger.info(
    { sessionId, orderId, selectionCount: input.selections.length },
    "Send-to-print committed, session + order flipped to CONFIRMED"
  );

  // Sent-to-print email - exactly once. Only this fresh-commit path sends it:
  // the transaction above refuses a second commit, and every later call takes
  // the CONFIRMED retry branch at the top, which does not email. Sent before
  // the PDF enqueue on purpose - the commit is the event, and a failed enqueue
  // the customer retries must not produce a second email.
  notifySentToPrint(sessionId).catch((err) => {
    logger.error(
      { sessionId, orderId, err },
      "notifySentToPrint failed (swallowed)"
    );
  });

  // 6. Enqueue PDF compilation OUTSIDE the transaction. Redis never inside
  // $transaction (Redis doesn't roll back with Prisma).
  //
  // Job ID = sessionId so BullMQ dedupes idempotent retries. If this enqueue
  // fails, the customer can safely re-hit the endpoint - the idempotent
  // branch at the top will re-enqueue.
  await withinLimit(pdfCompilationQueue.add(
    "compile-pdf",
    { orderSessionId: sessionId },
    { jobId: sessionId }
  ));

  logger.info(
    { sessionId, orderId },
    "PDF compilation job enqueued after send-to-print"
  );

  return {
    sessionId,
    orderId,
    status: "CONFIRMED" as const,
    pdfCompilationEnqueued: true,
  };
}



// ============================================================================
// PDF COMPILATION
// ============================================================================

/**
 * Build the print-ready PDF for a session and hand off to Shiprocket.
 *
 * Called by the PDF worker after send-to-print enqueues a job.
 *
 * Flow:
 *   1. Fetch session + comic + all selected PageVersions.
 *   2. Flip session CONFIRMED -> COMPILING_PDF (status-guarded).
 *      Idempotent: if already COMPILING_PDF or later, jump straight to
 *      re-enqueueing Shiprocket (BullMQ retry after a crash).
 *   3. Download every selected image from R2, convert PNG->JPEG at 85% quality
 *      using sharp, embed into a new PDF page sized to the image dimensions.
 *   4. Save PDF bytes, upload to R2 private bucket at pdfs/{sessionId}.pdf,
 *      with a Content-Disposition carrying the human-readable download name
 *      (see utils/pdfFilename.ts). The key itself stays the UUID.
 *   5. Update Order (pdfUrl) + flip session to SHIPMENT_QUEUED
 *      in one transaction.
 *   6. Enqueue Shiprocket OUTSIDE the transaction.
 *
 * On thrown error, the caller (worker) catches, logs, and flips session to
 * PDF_FAILED after retries are exhausted.
 */
export async function compilePdfForSession(
  orderSessionId: string
): Promise<{ pdfUrl: string }> {
  // 1. Fetch everything we need
  const session = await prisma.orderSession.findUnique({
    where: { id: orderSessionId },
    include: {
      order: true,
      comic: { select: { id: true, title: true } },
      _count: { select: { sessionPages: true } },
    },
  });

  if (!session) {
    throw new NotFoundError(`Session ${orderSessionId} not found`);
  }

  if (!session.order) {
    throw new ConflictError(
      `Session ${orderSessionId} has no Order, cannot compile PDF`
    );
  }

  // A late job of a cancelled order builds nothing and books no courier.
  if (isCancelLocked(session.order)) {
    logger.info(
      { orderSessionId },
      "compilePdfForSession: order cancelled or being cancelled, nothing to build"
    );
    return { pdfUrl: "" };
  }

  // Idempotent retry path - worker crashed mid-run and BullMQ re-fired.
  // If session is already past COMPILING_PDF, someone finished it. Return
  // the existing key so the worker can still enqueue Shiprocket.
  if (
    session.status === "SHIPMENT_QUEUED" ||
    session.status === "COMPLETED" ||
    session.status === "SHIPMENT_FAILED"
  ) {
    logger.info(
      { orderSessionId, status: session.status },
      "compilePdfForSession called on already-compiled session, returning the existing PDF"
    );
    // The Shiprocket job may not have been added when the run before this one ended on a timeout. The same id
    // is ignored when the job is already queued or done, so this cannot book a second shipment.
    if (session.status === "SHIPMENT_QUEUED") {
      await withinLimit(
        shiprocketQueue.add(
          "create-shipment",
          { orderSessionId },
          { jobId: orderSessionId }
        )
      );
    }
    return { pdfUrl: session.order.pdfUrl ?? "" };
  }

  // 2. Flip to COMPILING_PDF. Guard on CONFIRMED (fresh run) OR
  // COMPILING_PDF (retry mid-compile) so both paths are safe.
  const flipResult = await prisma.orderSession.updateMany({
    where: {
      id: orderSessionId,
      status: { in: ["CONFIRMED", "COMPILING_PDF"] },
    },
    data: { status: "COMPILING_PDF" },
  });

  if (flipResult.count === 0) {
    throw new ConflictError(
      `Session ${orderSessionId} is not at CONFIRMED or COMPILING_PDF (current status prevents compilation)`
    );
  }

  logger.info(
    { orderSessionId },
    "PDF compilation started, session flipped to COMPILING_PDF"
  );

  // 3. Fetch selected page variants, ordered by pageNumber.
  // We need pageNumber for ordering and finalImageUrl to download.
  const selectedVersions = await prisma.pageVersion.findMany({
    where: { orderSessionId, isSelected: true },
    select: {
      id: true,
      finalImageUrl: true,
      page: { select: { pageNumber: true } },
    },
    orderBy: { page: { pageNumber: "asc" } },
  });

  // Checked against the session's own page count - see sendToPrint step 3.
  if (selectedVersions.length !== session._count.sessionPages) {
    throw new ConflictError(
      `Expected ${session._count.sessionPages} selected variants for PDF, found ${selectedVersions.length}`
    );
  }

  // 4. Build the PDF.
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(session.comic.title);

  for (const pv of selectedVersions) {
    if (!pv.finalImageUrl) {
      throw new ConflictError(
        `Page ${pv.page.pageNumber} has no finalImageUrl, cannot include in PDF`
      );
    }

    // R2 stores finalImageUrl as a full public URL - convert back to a key
    // so downloadFileToBuffer knows where to fetch from.
    const imageKey = getKeyFromPublicUrl(pv.finalImageUrl);
    const pngBuffer = await downloadFileToBuffer("public", imageKey);

    // Convert PNG -> JPEG at 85% quality using sharp.
    // JPEG doesn't support transparency, so composite over white first
    // in case any generated image has alpha (belt-and-suspenders).
    const jpegBuffer = await sharp(pngBuffer)
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 85 })
      .toBuffer();

    // Get pixel dimensions from the JPEG we just produced. These become
    // the PDF page dimensions (1 pixel = 1 PDF point at 72 DPI, but pdf-lib
    // treats source pixel dimensions as the natural page size - printer's
    // DPI handling is downstream).
    const { width, height } = await sharp(jpegBuffer).metadata();
    if (!width || !height) {
      throw new ConflictError(
        `Could not read dimensions for page ${pv.page.pageNumber}`
      );
    }

    const embeddedImage = await pdfDoc.embedJpg(jpegBuffer);
    const pdfPage = pdfDoc.addPage([width, height]);
    pdfPage.drawImage(embeddedImage, {
      x: 0,
      y: 0,
      width,
      height,
    });

    logger.debug(
      { orderSessionId, pageNumber: pv.page.pageNumber, width, height },
      "PDF page added"
    );
  }

  const pdfBytes = await pdfDoc.save();
  const pdfBuffer = Buffer.from(pdfBytes);

  logger.info(
    { orderSessionId, pageCount: selectedVersions.length, byteSize: pdfBuffer.length },
    "PDF built in memory"
  );

  // 5. Upload to the R2 private bucket: the print file is only ever reached
  // through an expiring link made for staff or the owner (printPdf.service.ts).
  //
  // The readable name ("Aarav_Hardcover_The_Magic_Treehouse_3f6a1c2e.pdf")
  // travels as Content-Disposition stored on the object, NOT in the key: the
  // key stays free of the child's name. R2 serves the header on every GET, so whoever downloads the
  // file gets this name. Deterministic, so a retried compile re-uploads with
  // the same name.
  const pdfKey = `pdfs/${orderSessionId}.pdf`;
  const downloadFilename = buildPdfDownloadFilename({
    childName: session.childName,
    coverType: session.order.coverType,
    comicTitle: session.comic.title,
    orderId: session.order.id,
  });

  await uploadFile("private", pdfKey, pdfBuffer, "application/pdf", {
    contentDisposition: buildAttachmentContentDisposition(downloadFilename),
  });

  logger.info(
    { orderSessionId, pdfKey, downloadFilename },
    "PDF uploaded to R2 private bucket"
  );

  // 6. Persist the key on Order + flip session to SHIPMENT_QUEUED in one txn.
  // No link is stored: an expiring one is made each time it is asked for.
  const orderId = session.order.id;

  await prisma.$transaction(async (tx) => {
    await tx.order.update({
      where: { id: orderId },
      data: {
        pdfUrl: pdfKey,
        pdfDownloadUrl: null,
        pdfDownloadExpiry: null,
      },
    });

    const flipResult = await tx.orderSession.updateMany({
      where: { id: orderSessionId, status: "COMPILING_PDF" },
      data: { status: "SHIPMENT_QUEUED" },
    });

    if (flipResult.count === 0) {
      throw new ConflictError(
        "Session status changed during PDF compilation, rolling back"
      );
    }
  });

  logger.info(
    { orderSessionId, orderId },
    "Order updated with the PDF, session flipped to SHIPMENT_QUEUED"
  );

  // 7. Enqueue Shiprocket OUTSIDE the transaction. Redis never inside
  // $transaction. Job ID = sessionId for BullMQ dedupe on retries.
  // Bounded so a stalled Redis cannot hold the worker: on a timeout the job is retried, and the retry adds the
  // same job again (the same id is ignored when it is already queued).
  await withinLimit(
    shiprocketQueue.add(
      "create-shipment",
      { orderSessionId },
      { jobId: orderSessionId }
    )
  );

  logger.info(
    { orderSessionId },
    "Shiprocket job enqueued after PDF compilation"
  );

  return { pdfUrl: pdfKey };
}
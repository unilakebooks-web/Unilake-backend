// What a session shows of the paid preview: its purchase, the usable credit, which pages it unlocks
// and which image addresses a customer may get. Kept apart from paidPreview.service.ts so the
// session service does not depend on the payment side.

import type { PaidPreview } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { MAX_PREVIEW_PAGE_RETRIES } from "../config/paidPreview.js";
import {
  bookIsPaid,
  canReceivePreview,
  feeRefundState,
  rebuyGuard,
  refundStartedAt,
} from "../utils/paidPreview.js";
import {
  findCreditCandidates,
  pickMovableCredit,
  pickUsableCredit,
} from "./paidPreviewCredit.service.js";
import type { CreditCandidate } from "./paidPreviewCredit.service.js";

type Version = { pageId: string; status: string; retryCount?: number };

/** Pages of a purchase that failed with nothing to show and can still be retried. */
function retryablePages(pageIds: string[], versions: Version[]): string[] {
  return pageIds.filter((pageId) => {
    const own = versions.filter((v) => v.pageId === pageId);
    return (
      own.length > 0 &&
      own.every((v) => v.status === "FAILED") &&
      own.every((v) => (v.retryCount ?? 0) < MAX_PREVIEW_PAGE_RETRIES)
    );
  });
}

/**
 * Puts a failed page of a paid preview back in the queue's state, before the book is bought. False
 * when the page is not one of those, so the caller keeps its usual refusal. The caller queues it.
 */
export async function claimPreviewPageRetry(
  orderSessionId: string,
  pageId: string
): Promise<boolean> {
  const preview = await prisma.paidPreview.findUnique({
    where: { orderSessionId },
  });
  if (
    !preview ||
    preview.status !== "PAID" ||
    !preview.pageIds.includes(pageId)
  )
    return false;
  const versions = await prisma.pageVersion.findMany({
    where: { orderSessionId, pageId },
    select: { pageId: true, status: true, retryCount: true },
  });
  if (retryablePages([pageId], versions).length === 0) return false;
  const { count } = await prisma.pageVersion.updateMany({
    where: { orderSessionId, pageId, variantIndex: 0, status: "FAILED" },
    data: {
      status: "QUEUED",
      errorMessage: null,
      retryCount: { increment: 1 },
    },
  });
  return count === 1;
}

// -- What the customer sees ---------------------------------------------------

/** The book a credit was paid for, when it is not the one being looked at. */
function paidForOf(sessionId: string, credit: CreditCandidate | null) {
  if (!credit || credit.orderSessionId === sessionId) return null;
  return {
    childName: credit.orderSession.childName ?? null,
    paidAt: credit.paidAt,
    // The extra pages were on this book and were moved to that one.
    movedAway: credit.movedFromSessionId === sessionId,
  };
}

/**
 * What a customer is told about a refunded fee: whether the preview can be bought again (the same
 * guard checkout uses, so the two cannot disagree) and, if not, where the refund stands.
 */
async function refundedPurchaseView(preview: PaidPreview) {
  const [canBuyAgain, refunds] = await Promise.all([
    prisma.paidPreview
      .count({ where: { id: preview.id, ...rebuyGuard } })
      .then((count) => count === 1),
    prisma.paidPreviewRefund.findMany({
      where: { paidPreviewId: preview.id },
      select: { razorpayPaymentId: true, status: true, createdAt: true, failureReason: true },
    }),
  ]);
  const state = feeRefundState({ ...preview, refunds });
  const own = refunds.find((r) => r.razorpayPaymentId === preview.razorpayPaymentId);
  return {
    canBuyAgain,
    refund: {
      // PAID_OUT, ON_ITS_WAY (asked for or accepted), LOOKING_INTO (failed: staff follow it, no
      // date is promised) or LOST.
      state:
        state === "DONE"
          ? ("PAID_OUT" as const)
          : state === "LOST_DISPUTE"
            ? ("LOST" as const)
            : state === "FAILED"
              ? ("LOOKING_INTO" as const)
              : ("ON_ITS_WAY" as const),
      // After a retry the time of the retry, so the days to wait count from the real start.
      startedAt: own ? refundStartedAt(own) : preview.refundedAt,
    },
  };
}

/**
 * The preview fields of a session: its own purchase, the credit usable on its book and the pages
 * the purchase unlocks.
 */
export async function getSessionPreviewView(
  session: {
    id: string;
    userId: string | null;
    comicId: string;
    status: string;
    isSample: boolean;
    shippingCountry: string | null;
    filesDeletedAt: Date | null;
    photoDeletedAt: Date | null;
    expiresAt: Date;
    order: { status: string } | null;
    paidPreview?: PaidPreview | null;
  },
  versions: Version[]
) {
  const preview = session.paidPreview ?? null;
  const paid = bookIsPaid(session.order);
  const wantsCredit = !session.order || session.order.status === "CREATED";
  const wantsMovable =
    (!preview || preview.status === "PENDING") && canReceivePreview(session);
  // One read for both answers; none when neither is asked.
  const now = new Date();
  const candidates =
    wantsCredit || wantsMovable ? await findCreditCandidates(session, now) : [];
  const credit = wantsCredit ? pickUsableCredit(candidates, session) : null;
  const movable = wantsMovable
    ? pickMovableCredit(candidates, session, now)
    : null;
  const active =
    preview && preview.status !== "PENDING" && preview.status !== "REFUNDED";
  const refundedView =
    preview?.status === "REFUNDED" ? await refundedPurchaseView(preview) : null;
  return {
    paidPreview: preview
      ? {
          status: preview.status,
          fee: preview.fee.toString(),
          expiresAt: preview.expiresAt ?? session.expiresAt,
          softcoverAdjustment: preview.softcoverAdjustment.toString(),
          hardcoverAdjustment: preview.hardcoverAdjustment.toString(),
          canRetry:
            preview.status === "PAID" &&
            !paid &&
            retryablePages(preview.pageIds, versions).length > 0,
          // Only on a refunded fee: whether it can be bought again, from the same rule as checkout.
          ...(refundedView && refundedView),
        }
      : null,
    previewCredit: credit
      ? {
          fee: credit.fee.toString(),
          softcoverAdjustment: credit.softcoverAdjustment.toString(),
          hardcoverAdjustment: credit.hardcoverAdjustment.toString(),
          expiresAt: credit.expiresAt,
          paidFor: paidForOf(session.id, credit),
        }
      : null,
    previewMove: movable
      ? {
          childName: movable.orderSession.childName,
          paidAt: movable.paidAt,
        }
      : null,
    unlockedPageIds: new Set(active ? preview.pageIds : []),
    movedAway:
      session.order?.status === "CANCELLED" &&
      (await booksMovedFrom([session.id])).has(session.id),
  };
}

/**
 * The books among these that a purchase was moved away from. Only a cancelled book needs to be
 * asked about, see hidesPage.
 */
export async function booksMovedFrom(sessionIds: string[]): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const rows = await prisma.paidPreview.findMany({
    where: { movedFromSessionId: { in: sessionIds } },
    select: { movedFromSessionId: true },
  });
  return new Set(rows.map((row) => row.movedFromSessionId!));
}

/** The image addresses a customer may get for one page version: the originals, or none. */
export function customerImages(
  version: {
    finalImageUrl: string | null;
    displayImageUrl: string | null;
  },
  hidden: boolean
) {
  return {
    finalImageUrl: hidden ? null : version.finalImageUrl,
    displayImageUrl: hidden ? null : version.displayImageUrl,
  };
}

// What a session shows of the paid preview: its purchase, the usable credit, which pages it unlocks
// and which image addresses a customer may get. Kept apart from paidPreview.service.ts so the
// session service does not depend on the payment side.

import type { PaidPreview } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { MAX_PREVIEW_PAGE_RETRIES } from "../config/paidPreview.js";
import { bookIsPaid } from "../utils/paidPreview.js";
import { findUsableCredit } from "./paidPreviewCredit.service.js";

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

/**
 * The preview fields of a session: its own purchase, the credit usable on its book, the pages the
 * purchase unlocks, and how each page version may be shown while the book is not paid.
 */
export async function getSessionPreviewView(
  session: {
    id: string;
    userId: string | null;
    comicId: string;
    expiresAt: Date;
    order: { status: string } | null;
    paidPreview?: PaidPreview | null;
  },
  versions: Version[]
) {
  const preview = session.paidPreview ?? null;
  const paid = bookIsPaid(session.order);
  const credit =
    !session.order || session.order.status === "CREATED"
      ? await findUsableCredit(session)
      : null;
  const active =
    preview && preview.status !== "PENDING" && preview.status !== "REFUNDED";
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
        }
      : null,
    previewCredit: credit
      ? {
          fee: credit.fee.toString(),
          softcoverAdjustment: credit.softcoverAdjustment.toString(),
          hardcoverAdjustment: credit.hardcoverAdjustment.toString(),
          expiresAt: credit.expiresAt,
        }
      : null,
    unlockedPageIds: new Set(active ? preview.pageIds : []),
    paid,
  };
}

/**
 * The image addresses a customer may get for one page version. A page bought as preview keeps only
 * its watermarked copy until the book is paid, and none at all after a refund.
 */
export function customerImages(
  version: {
    finalImageUrl: string | null;
    displayImageUrl: string | null;
    previewImageUrl?: string | null;
  },
  paid: boolean,
  unlocked: boolean
) {
  if (paid || !version.previewImageUrl) {
    return {
      finalImageUrl: version.finalImageUrl,
      displayImageUrl: version.displayImageUrl,
    };
  }
  const copy = unlocked ? version.previewImageUrl : null;
  return { finalImageUrl: copy, displayImageUrl: copy };
}

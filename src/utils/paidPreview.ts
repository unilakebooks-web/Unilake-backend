// The money and page rules of the paid preview. Pure: no database, no clock of its own.

import { Prisma } from "../generated/prisma/client.js";
import type { CoverType } from "../generated/prisma/client.js";
import { MIN_PAYABLE_MAJOR_UNITS } from "../config/coupon.js";
import { PAID_PREVIEW_COUNTRY } from "../config/paidPreview.js";

export interface PreviewValues {
  fee: Prisma.Decimal;
  softcoverAdjustment: Prisma.Decimal;
  hardcoverAdjustment: Prisma.Decimal;
}

/**
 * What the credit takes off a book. `price` is the price after any coupon. The adjustment of the
 * cover includes the fee already paid (the advance); the rest of it is an extra discount. Pay-now
 * never goes below the smallest payable amount.
 */
export function applyPreviewCredit(
  price: Prisma.Decimal,
  values: PreviewValues,
  coverType: CoverType
) {
  const adjustment =
    coverType === "HARDCOVER"
      ? values.hardcoverAdjustment
      : values.softcoverAdjustment;
  const room = Prisma.Decimal.max(price.minus(MIN_PAYABLE_MAJOR_UNITS), 0);
  const off = Prisma.Decimal.min(adjustment, room);
  const advance = Prisma.Decimal.min(values.fee, off);
  return { advance, discount: off.minus(advance), payable: price.minus(off) };
}

/**
 * The extra pages a paid preview unlocks: ceil(percent of all pages) less the free ones, taking the
 * lowest page numbers that are not free.
 */
export function pickPreviewPages(
  pages: { pageId: string; pageNumber: number; isPreviewPage: boolean }[],
  percent: number
): string[] {
  const free = pages.filter((p) => p.isPreviewPage).length;
  const extra = Math.ceil((percent * pages.length) / 100) - free;
  if (extra <= 0) return [];
  return lowestPaidPages(pages, extra);
}

/** The `count` lowest page numbers that are not free. */
export function lowestPaidPages(
  pages: { pageId: string; pageNumber: number; isPreviewPage: boolean }[],
  count: number
): string[] {
  return pages
    .filter((p) => !p.isPreviewPage)
    .sort((a, b) => a.pageNumber - b.pageNumber)
    .slice(0, count)
    .map((p) => p.pageId);
}

/** Whether the pages of a preview bought for another book can be shown on this one. */
export const canReceivePreview = (
  session: {
    isSample: boolean;
    status: string;
    shippingCountry: string | null;
    expiresAt: Date;
    filesDeletedAt: Date | null;
    photoDeletedAt: Date | null;
    order: { status: string } | null;
  },
  now = new Date()
): boolean =>
  !session.isSample &&
  (session.status === "PREVIEW_READY" ||
    session.status === "AWAITING_PAYMENT") &&
  (!session.shippingCountry ||
    session.shippingCountry === PAID_PREVIEW_COUNTRY) &&
  !session.filesDeletedAt &&
  !session.photoDeletedAt &&
  session.expiresAt > now &&
  (!session.order || session.order.status === "CREATED");

/** True when the book itself has been paid for: the originals of its pages may be shown. */
export const bookIsPaid = (
  order: { status: string } | null | undefined
): boolean =>
  !!order && order.status !== "CREATED" && order.status !== "CANCELLED";

/**
 * Whether the pictures of a page are kept from the customer: the page is not free, the book is not
 * paid for, and no purchase of this book unlocks it. A cancelled order's book keeps showing what it
 * showed, less the pages of a purchase that no longer counts. When the purchase was moved away from
 * it, all its pages that are not free stay hidden.
 */
export function hidesPage(
  page: { pageId: string; isPreviewPage: boolean },
  order: { status: string } | null | undefined,
  purchase: { status: string; pageIds: string[] } | null | undefined,
  movedAway = false
): boolean {
  if (page.isPreviewPage || bookIsPaid(order)) return false;
  const bought = !!purchase?.pageIds.includes(page.pageId);
  if (bought && !["PENDING", "REFUNDED"].includes(purchase!.status)) {
    return false;
  }
  return order?.status === "CANCELLED" ? bought || movedAway : true;
}

/** "49" or "49.50": no trailing zeros in customer texts. */
export const plainAmount = (amount: Prisma.Decimal): string =>
  amount.isInteger() ? amount.toFixed(0) : amount.toFixed(2);

export function fillPlaceholders(
  text: string,
  values: PreviewValues & { previewPercent: number; days: number }
): string {
  const by: Record<string, string> = {
    price: plainAmount(values.fee),
    percent: String(values.previewPercent),
    softcoverOff: plainAmount(values.softcoverAdjustment),
    hardcoverOff: plainAmount(values.hardcoverAdjustment),
    days: String(values.days),
  };
  return text.replace(
    /\{(price|percent|softcoverOff|hardcoverOff|days)\}/g,
    (_, key: string) => by[key]!
  );
}

/**
 * The tax inside a tax-inclusive fee. CGST and SGST, always equal, for a buyer in the seller's
 * state (or unknown), otherwise IGST. The taxable value is the fee less the tax.
 */
export function splitInclusiveTax(
  total: Prisma.Decimal,
  ratePercent: Prisma.Decimal,
  buyerState: string | null
) {
  const taxAt = (rate: Prisma.Decimal) =>
    total
      .times(rate)
      .div(ratePercent.plus(100))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const state = (buyerState ?? "")
    .trim()
    .toLowerCase()
    .replace(/[.\s]+/g, "");
  if (state === "" || state === "uttarpradesh" || state === "up") {
    const half = ratePercent.div(2);
    const amount = taxAt(half);
    return {
      taxable: total.minus(amount.times(2)),
      lines: [
        { label: `CGST ${half.toString()}%`, amount },
        { label: `SGST ${half.toString()}%`, amount },
      ],
    };
  }
  const amount = taxAt(ratePercent);
  return {
    taxable: total.minus(amount),
    lines: [{ label: `IGST ${ratePercent.toString()}%`, amount }],
  };
}

/**
 * What a book is declared to be worth to the courier: the amount of the book payment plus the paid
 * preview fee already received for it.
 */
export function declaredValue(order: {
  amount: { toString(): string };
  previewAdvance?: { toString(): string } | null;
}): number {
  return Number(order.amount) + Number(order.previewAdvance ?? 0);
}

/** A purchase refunded in full and paid out: not lost in a dispute, no refund still open or failed. */
export const rebuyGuard: Prisma.PaidPreviewWhereInput = {
  status: "REFUNDED",
  // No dispute, or one that is over without being lost: reopening never wipes an open dispute.
  OR: [{ disputeStatus: null }, { disputeStatus: { in: ["won", "closed"] } }],
  refunds: { some: {}, none: { status: { not: "PROCESSED" } } },
};

/**
 * The state of the refund of the fee payment of a refunded purchase. Only the refund of that
 * payment counts: an earlier refund (before the purchase was bought again) or a refund of an
 * extra payment says nothing about it. PENDING is accepted by the payment provider and not yet
 * paid out; DONE is paid out.
 */
export function feeRefundState(row: {
  razorpayPaymentId: string | null;
  disputeStatus: string | null;
  refunds: { razorpayPaymentId: string; status: string }[];
}): "DONE" | "PENDING" | "LOST_DISPUTE" | "FAILED" | "WAITING" {
  const own = row.refunds.filter((r) => r.razorpayPaymentId === row.razorpayPaymentId);
  if (own.some((r) => r.status === "PROCESSED")) return "DONE";
  if (own.some((r) => r.status === "PENDING")) return "PENDING";
  if (row.disputeStatus === "lost") return "LOST_DISPUTE";
  return own.some((r) => r.status === "FAILED") ? "FAILED" : "WAITING";
}

// -- Retry of a failed fee refund ------------------------------------------------
// A retry is written on the refund row itself, in its failure note, so it survives a restart and
// every reader of the row (the sweep, the customer page, staff) sees the same thing. No column.

const RETRY_NOTE = /^Retry asked for on (\S+) \(earlier refund (\S+)\)\./;

/** The note staff and the sweep read: when the retry was asked for and which refund it replaces. */
export const retryNote = (askedAt: Date, previousRefundId: string | null) =>
  `Retry asked for on ${askedAt.toISOString()} (earlier refund ${previousRefundId ?? "unknown"}).`;

export const isRetryNote = (note: string | null | undefined): boolean =>
  !!note && RETRY_NOTE.test(note);

/** The retry note at the start of a failure note, if there is one. */
export const retryNoteOf = (note: string | null | undefined): string | null =>
  note?.match(RETRY_NOTE)?.[0] ?? null;

/** True for a row that staff sent again: it must be sent with retry rules, not as a first send. */
export const isRetryRow = (row: {
  status: string;
  razorpayRefundId: string | null;
  failureReason: string | null;
}): boolean => isRetryNote(row.failureReason) || (row.status === "REQUESTED" && !!row.razorpayRefundId);

/**
 * The note on the refund row a Refund Voucher writes when it ends an unused purchase: the money is returned by hand,
 * so the row is already paid out. The voucher is found again by this exact text, so it cannot be cancelled.
 */
export const voucherRefundNote = (serial: string) =>
  `Refunded by hand, see Refund Voucher ${serial}.`;

/** When the customer's refund was really started: the retry time after a retry, else the request. */
export function refundStartedAt(row: { createdAt: Date; failureReason: string | null }): Date {
  const asked = row.failureReason?.match(RETRY_NOTE)?.[1];
  const date = asked ? new Date(asked) : null;
  return date && !Number.isNaN(date.getTime()) ? date : row.createdAt;
}

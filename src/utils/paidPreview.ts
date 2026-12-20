// The money and page rules of the paid preview. Pure: no database, no clock of its own.

import { Prisma } from "../generated/prisma/client.js";
import type { CoverType } from "../generated/prisma/client.js";
import { MIN_PAYABLE_MAJOR_UNITS } from "../config/coupon.js";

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
  return pages
    .filter((p) => !p.isPreviewPage)
    .sort((a, b) => a.pageNumber - b.pageNumber)
    .slice(0, extra)
    .map((p) => p.pageId);
}

/** True when the book itself has been paid for: the originals of its pages may be shown. */
export const bookIsPaid = (
  order: { status: string } | null | undefined
): boolean =>
  !!order && order.status !== "CREATED" && order.status !== "CANCELLED";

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

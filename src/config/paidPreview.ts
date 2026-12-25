// Paid preview: constants on purpose, like config/refunds.ts. What an admin may change lives in the
// PaidPreviewSetting row; these are its starting values and the fixed rules around it.

import { LAPSED_FEE_SAC_CODE } from "./billing.js";
import { SELLER_GSTIN } from "./seller.js";

export const PAID_PREVIEW_SETTING_ID = "singleton";

/** How long the book, photo and pages are kept, and the credit lasts, from the payment. */
export const PAID_PREVIEW_VALID_DAYS = 30;
/** The range an admin may set the days to. */
export const MIN_PAID_PREVIEW_VALID_DAYS = 1;
export const MAX_PAID_PREVIEW_VALID_DAYS = 90;
/** The last reminder goes out this many days before the credit ends. */
export const PAID_PREVIEW_LAST_REMINDER_DAYS_BEFORE_END = 5;

/**
 * Reminders to buy the book, in days after payment: one the next day, one after a week and a last one a few days
 * before the credit ends. For the usual 30 days that is 1, 7 and 25. A shorter or longer time moves the last one
 * with it, and a day that would fall on or after the last one is left out.
 */
export function previewReminderDays(validDays: number): number[] {
  const last = validDays - PAID_PREVIEW_LAST_REMINDER_DAYS_BEFORE_END;
  const days = [1];
  if (7 < last) days.push(7);
  if (last > 1) days.push(last);
  return days;
}

export const PAID_PREVIEW_CURRENCY = "INR";
export const PAID_PREVIEW_COUNTRY = "IN";
export const MIN_PREVIEW_PERCENT = 50;
export const MAX_PREVIEW_PERCENT = 90;
/** Razorpay takes nothing smaller. */
export const MIN_PREVIEW_FEE = 1;
/** A page bought as preview that failed can be retried this often. */
export const MAX_PREVIEW_PAGE_RETRIES = 3;

export const DEFAULT_PAID_PREVIEW_SETTINGS = {
  enabled: false,
  fee: "49",
  softcoverAdjustment: "49",
  hardcoverAdjustment: "150",
  previewPercent: 75,
  validDays: PAID_PREVIEW_VALID_DAYS,
  heading: "See more of your book before you buy",
  description:
    "Pay ₹{price} to see {percent}% of the book. It comes off the price when you buy it.",
  buttonLabel: "See more for ₹{price}",
  termsText:
    "Your paid preview of ₹{price} is credited against this book. We prepare your child's personalized pages specially for you. Buy the book within {days} days and ₹{softcoverOff} comes off the softcover or ₹{hardcoverOff} off the hardcover; this includes the ₹{price} you paid. The paid preview fee is not refunded if you do not buy the book within {days} days. After that we send you a tax invoice for it, GST included. It is refunded in full if we cannot make your preview because of a technical problem.",
  gstin: SELLER_GSTIN,
  // The lapsed-fee invoice code the owner fixed; one constant controls it.
  sacCode: LAPSED_FEE_SAC_CODE,
  gstRatePercent: "18",
};

/** Cancel reason of a book order paid with a credit that was no longer there. */
export const PREVIEW_CREDIT_CANCEL_REASON =
  "Paid after the preview credit was used or had ended, refunded automatically";

export const PREVIEW_INVOICE_PREFIX = "PRV";
/** Purchases one sweep run handles of each kind. */
export const PREVIEW_SWEEP_BATCH = 20;
/** How long a lapsed purchase's invoice email is retried. */
export const PREVIEW_INVOICE_EMAIL_RETRY_DAYS = 7;

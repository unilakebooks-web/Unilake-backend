// Paid preview: constants on purpose, like config/refunds.ts. What an admin may change lives in the
// PaidPreviewSetting row; these are its starting values and the fixed rules around it.

import { SELLER_GSTIN } from "./seller.js";

export const PAID_PREVIEW_SETTING_ID = "singleton";

/** How long the book, photo and pages are kept, and the credit lasts, from the payment. */
export const PAID_PREVIEW_VALID_DAYS = 30;
/** Reminders to buy the book, in days after payment. */
export const PAID_PREVIEW_REMINDER_DAYS = [1, 7, 25];

export const PAID_PREVIEW_CURRENCY = "INR";
export const PAID_PREVIEW_COUNTRY = "IN";
export const MIN_PREVIEW_PERCENT = 50;
export const MAX_PREVIEW_PERCENT = 90;
/** Razorpay takes nothing smaller. */
export const MIN_PREVIEW_FEE = 1;
/** A page bought as preview that failed can be retried this often. */
export const MAX_PREVIEW_PAGE_RETRIES = 3;

/** The watermarked copy: small enough that a print of it is no use. */
export const PREVIEW_IMAGE_MAX_EDGE = 1000;
export const PREVIEW_IMAGE_QUALITY = 70;
export const PREVIEW_WATERMARK_TEXT = "UNILAKE KIDS PREVIEW";

export const DEFAULT_PAID_PREVIEW_SETTINGS = {
  enabled: false,
  fee: "49",
  softcoverAdjustment: "49",
  hardcoverAdjustment: "150",
  previewPercent: 75,
  heading: "See more of your book before you buy",
  description:
    "Pay Rs {price} to see {percent}% of the book. It comes off the price when you buy it.",
  buttonLabel: "See more for Rs {price}",
  termsText:
    "Rs {price} is an advance on this book. Buy it within {days} days and Rs {softcoverOff} is taken off the softcover or Rs {hardcoverOff} off the hardcover. The fee is not refunded if you do not buy the book.",
  gstin: SELLER_GSTIN,
  sacCode: "998439",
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

// Constants of the GST billing documents (Bill of Supply, Receipt Voucher, Tax Invoice, Refund Voucher,
// Credit Note). One place, so the accountant can change a code or a wording without a search.

// The seller's home state: its GST code decides CGST and SGST (same state) or IGST (any other state).
export const SELLER_STATE_CODE = "09"; // Uttar Pradesh

// Books are exempt from GST under this HSN code (printed on the Bill of Supply and the Receipt Voucher).
export const BOOK_HSN_CODE = "4903";

// The SAC code of the Tax Invoice for a lapsed paid preview (printed as designer charges). Fixed by the owner.
export const LAPSED_FEE_SAC_CODE = "998391";

// GST on the lapsed fee, in basis points (1800 = 18%), used when a purchase has no rate saved on it.
export const LAPSED_FEE_GST_RATE_BPS = 1800;

// Serial numbers are printed as SERIES-26-27-00001: five digits, and the whole serial must stay within the
// 16 characters GST allows. A warning is logged from this many documents in one series and year, so the team
// can act long before 99999 is reached.
export const SERIAL_ALERT_FROM = 90000;
export const SERIAL_MAX = 99999;

// system_config key of the cut-over switch. Anything other than "on" means the old bill numbering is used.
export const GST_BILLING_FLAG_KEY = "gst_billing_enabled";

// The lines printed in the item table, exactly as the approved layouts show them. The Receipt Voucher line
// is the one the accountant may reword.
export function bookDescription(kidName: string): string {
  return `${kidName}_Personalized Book`;
}

export function receiptVoucherDescription(kidName: string): string {
  return `Booking Advance - Personalized Book (${kidName})`;
}

export function taxInvoiceDescription(bookName: string): string {
  return `Designer Charges (Forfeited Advance) - ${bookName}`;
}

// Storing and sending the documents. A document is drawn and uploaded once, right after it is issued; the
// scheduled sweep finishes any that a failure left behind.
export const BILLING_PDF_PREFIX = "billing"; // billing/<FY>/<TYPE>/<serial>.pdf in the private bucket
export const BILLING_SWEEP_BATCH = 20;
/** The sweep leaves a new document alone this long, so it does not race the draw that follows the issue. */
export const BILLING_RENDER_GRACE_MS = 2 * 60 * 1000;
/** A draw that has not finished after this long is taken as lost and can be started again. */
export const BILLING_STALE_CLAIM_MS = 15 * 60 * 1000;
/** A document that could not be emailed is retried for this many days. */
export const BILLING_EMAIL_RETRY_DAYS = 7;
/** The sweep asks Razorpay for the fee of any document this young that has none saved yet. */
export const BILLING_FEE_BACKFILL_DAYS = 30;
/** The sweep stops asking Razorpay for fees after this long in one run, whatever is left. */
export const BILLING_FEE_BACKFILL_BUDGET_MS = 30 * 1000;

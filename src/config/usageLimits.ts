// Tunables and customer-facing wording for the limits on anonymous visitors.
//
// Anyone can start a book and ask for free preview pages without an account,
// and each preview page costs real money for image generation. These limits are
// a business call rather than an implementation detail, so they live here (like
// coupon.ts) instead of inside the middleware.

// ============================================================
// PER VISITOR ADDRESS (only when USAGE_LIMIT_IP is "on")
// ============================================================
//
// Generous on purpose, so a real family is never stopped: many phones share one
// mobile network or office address. Every limit counts requests in a rolling
// hour that starts at the first request.
export const USAGE_LIMIT_WINDOW_SECONDS = 60 * 60;

export const USAGE_LIMITS = {
  // Starting a book. A family starts one to five, plus a few retries with
  // another photo, so this fits several families behind one address.
  createSession: { max: 30, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  // A photo upload link. Kept above the number of book starts, so a book that
  // was allowed to start can still take its photo, with room for a retry.
  uploadUrl: { max: 40, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  // Making the preview pages, the step that costs money. Above what families
  // sharing an address use; the daily cap below bounds the total spend.
  generate: { max: 20, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  // The feedback and contact forms: a real person sends one or two a day, and
  // an office or a mobile network can share one address.
  feedbackForm: { max: 10, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  contactForm: { max: 10, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  // The newsletter signup form: one or two a day from a person, a shared network may send a few more.
  newsletterForm: { max: 10, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  // The anonymous "this page was looked at" count of a book (READER_STATS_ON). A family reading several books
  // reports each page once, so this sits well above a real visit and still stops one address filling the day's cap.
  readerStats: { max: 400, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  // The browser's reports about the website's content policy: a page that breaks the policy can send a handful at
  // once, and one visitor opens a few pages in an hour.
  cspReport: { max: 120, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  // The deep health check: an uptime check calls it every 30 seconds or so, possibly from one address, which is 120 an
  // hour; this leaves room for a faster check and still stops a flood.
  healthDeep: { max: 1200, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
  // Sending a book review through the link in the review request email: a family writes one or two, and the
  // link is single use, so this only stops a script from trying links.
  reviewLink: { max: 20, windowSeconds: USAGE_LIMIT_WINDOW_SECONDS },
} as const;

export type UsageLimitName = keyof typeof USAGE_LIMITS;

// ============================================================
// PER SESSION (always on, does not depend on knowing the visitor's address)
// ============================================================
//
// Photo upload links for one book. A real customer needs one or two.
export const MAX_UPLOAD_URLS_PER_SESSION = 10;
export const UPLOAD_URL_SESSION_WINDOW_SECONDS = 60 * 60;

// ============================================================
// DAILY CAP ON FREE PREVIEW PAGES (always on)
// ============================================================
//
// The most free preview page jobs we accept per UTC day, over all visitors. It
// protects the image generation balance whoever is asking and however the
// address detection behaves. Pages of a paid book are never counted or blocked.
// Overridden by the optional DAILY_PREVIEW_JOB_CAP setting.
export const DEFAULT_DAILY_PREVIEW_JOB_CAP = 600;

// The team gets one email per day when the count first reaches this share of
// the cap, and one when the cap is reached.
export const PREVIEW_CAP_WARNING_SHARE = 0.8;

// Counters and alert markers outlive their UTC day by a margin, then vanish.
export const PREVIEW_CAP_KEY_SECONDS = 2 * 24 * 60 * 60;

// ============================================================
// FEEDBACK AND CONTACT FORMS
// ============================================================
//
// The most rows each form can add per day over all visitors (always on). The
// day is a fixed window that starts at the first message and ends 24 hours
// later, not a sliding window. So a flood cannot fill the database, whoever
// is sending it.
export const FORM_DAILY_CAP = 300;
export const FORM_DAILY_WINDOW_SECONDS = 24 * 60 * 60;

// A form sent faster than a person can read and type is a script. The page
// reports how long it was open; this is a weak signal, so it is only used to
// quietly drop the message, never to show an error. It is kept low on purpose:
// the time runs from when the form appears, and a phone that autofills the
// contact details plus a pasted message can send in under 3 seconds, and that
// real customer must not be dropped. An instant script is still caught.
export const FORM_MIN_FILL_MILLISECONDS = 1000;

// ============================================================
// READER PAGE VIEWS
// ============================================================
//
// The most page views counted per day over all visitors (always on while READER_STATS_ON is "on"). The day is a
// fixed window that starts at the first count and ends 24 hours later. Counting writes one small row per page and
// day, so the cap is about protecting the database from a script, not about space. A view over the cap is dropped.
export const READER_STATS_DAILY_CAP = 50000;
export const READER_STATS_DAILY_WINDOW_SECONDS = 24 * 60 * 60;

// The highest page number a view may name. Books have 24 pages; anything above this is not a page of ours, and the
// page is also looked up, so this only keeps a silly number from reaching the database.
export const READER_STATS_MAX_PAGE_NUMBER = 100;

// ============================================================
// CONTENT POLICY REPORTS
// ============================================================
//
// The same violation (directive, blocked host, page) is logged at most this many times an hour over all
// visitors, and no more than the daily cap in total (always on), so a broken page or a flood fills the log
// with a few lines, not thousands. The report still gets its normal answer; the extra ones are just not logged.
export const CSP_REPORT_SAME_MAX_PER_HOUR = 5;
export const CSP_REPORT_SAME_WINDOW_SECONDS = 60 * 60;
export const CSP_REPORT_DAILY_CAP = 2000;
export const CSP_REPORT_DAILY_WINDOW_SECONDS = 24 * 60 * 60;

// ============================================================
// WORDING
// ============================================================
export const TOO_MANY_REQUESTS_MESSAGE =
  "Too many requests, please try again in a few minutes.";
// For the per address limit: says how long to wait, rounded up, and where to get help.
export function tooManyRequestsMessage(retryAfterSeconds: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  const wait = minutes === 1 ? "1 minute" : `${minutes} minutes`;
  return `Too many tries from your internet connection. Please try again in ${wait}, or write to us at support@unilakekids.com.`;
}
export const FORM_STALE_MESSAGE =
  "Please refresh the page and send your message again.";
export const FORM_BUSY_MESSAGE =
  "We are receiving a lot of messages right now. Please email us at support@unilakekids.com instead.";
export const BUSY_TODAY_MESSAGE =
  "We are very busy today. Please try again tomorrow, or contact us through the Contact page.";

// An optional setting that must be a whole number above zero; anything else means the default.
export function positiveIntegerOr(
  value: string | undefined,
  fallback: number
): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// An optional setting that must be a number above zero (a fraction is allowed); anything else means the default.
export function positiveNumberOr(
  value: string | undefined,
  fallback: number
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

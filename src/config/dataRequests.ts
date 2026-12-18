// Customer data requests (export and erase). Constants on purpose: a promise made to customers must
// not differ between environments.

import { DAY_MS } from "./dataDeletion.js";

/** Every request is answered within this long (the Privacy Policy promise). */
export const DATA_REQUEST_DUE_MS = 30 * DAY_MS;
/** An erasure waits this long after the request, so it can be cancelled. */
export const ERASURE_COOLING_OFF_MS = 7 * DAY_MS;
/** A customer can download their data once in this long. */
export const EXPORT_INTERVAL_MS = DAY_MS;
/** How long a photo link in an export works. */
export const EXPORT_LINK_SECONDS = 15 * 60;
/** How long after an erasure its folders are emptied again. Longer than a photo upload link lasts. */
export const ERASURE_RECHECK_AFTER_MS = 15 * 60 * 1000;
/** Finished erasures whose folders one scheduled run empties again. */
export const ERASURE_RECHECK_BATCH = 5;
/** A run that has not finished after this long is taken as dead and may be started again. */
export const ERASURE_STALE_RUN_MS = 10 * 60 * 1000;
/** Erasures one scheduled run works on. One, so that a long one never crowds out another job. */
export const ERASURE_SWEEP_BATCH = 1;
/** Failed runs after which the scheduled run leaves a request to a person. */
export const ERASURE_MAX_ATTEMPTS = 5;
/** Payment gateway reads for one person. High, so that many abandoned checkouts do not block them. */
export const ERASURE_RAZORPAY_CALLS = 500;
/** How long the customer page reuses the gateway's answer about a refunded order. */
export const REFUND_CACHE_MS = 10 * 60 * 1000;
/** Signed-in calls to the erasure routes, per account. */
export const ERASURE_READ_LIMIT = { max: 30, windowSeconds: 10 * 60 };
export const ERASURE_ASK_LIMIT = { max: 10, windowSeconds: 10 * 60 };

/** What an erasure or a copy leaves out when control of the email address was never proven. */
export const NOT_COVERED_UNVERIFIED: readonly string[] = [
  "Books started without signing in",
  "Contact form messages",
  "Email records and choices found only by your address, such as offers, reminders, stopped emails and unsubscribe links",
];

export const ERASED_NAME = "Deleted customer";
/** The address an erased account is left with. The domain is reserved and never receives mail. */
export const ERASED_EMAIL_DOMAIN = "@invalid.example";
export const erasedEmail = (id: string): string =>
  `deleted-${id}${ERASED_EMAIL_DOMAIN}`;

// Constants for cancellations and refunds, on purpose like config/orderAttention.ts.

/** Longest wait for Razorpay to answer a refund call. No answer means "unknown", never "failed". */
export const RAZORPAY_REFUND_TIMEOUT_MS = 10_000;

/** Longest wait for the courier to answer a cancellation. */
export const COURIER_CANCEL_TIMEOUT_MS = 20_000;

/** A cancellation pressed again within this time is refused: the first press may still be running. */
export const CANCEL_RESUME_AFTER_MS = 60_000;

/** The smallest INR refund Razorpay accepts. Other currencies are left to Razorpay to judge. */
export const MIN_INR_REFUND = 1;

/** The sweep leaves a new request alone this long, so it does not race the admin's own call. */
export const REFUND_RETRY_AFTER_MS = 2 * 60_000;

/** How often the sweep asks Razorpay about a refund it accepted but has not paid out. */
export const REFUND_CHECK_AFTER_MS = 60 * 60_000;

/** The most refunds of each kind one sweep run handles. */
export const REFUND_SWEEP_BATCH = 5;

/** A request still unconfirmed after this long is listed for the team. */
export const REFUND_WAITING_MINUTES = 15;

/** How long a refund made outside the admin panel stays on the attention list. */
export const OUTSIDE_REFUND_LISTED_DAYS = 14;

/** Dispute states in which Razorpay still waits for an answer. A refund is refused during them. */
export const OPEN_DISPUTE_STATUSES = [
  "open",
  "under_review",
  "action_required",
];

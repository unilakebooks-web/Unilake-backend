// How long an order may sit at a step before the "needs attention" list calls it
// stuck (services/orderAttention.service.ts). Constants on purpose, like
// config/stats.ts.

/** A paid order whose pages were never queued. Normally they are queued within seconds. */
export const PAID_NOT_STARTED_MINUTES = 15;

/** Paid pages still generating. Far longer than a whole book takes. */
export const GENERATION_STUCK_HOURS = 6;

/** Sent to print, but the print file or the courier booking has not moved on. */
export const PRINT_STALLED_MINUTES = 30;

/** The most orders each category returns to the screen; its count is still the full number. */
export const ATTENTION_ROWS_PER_CATEGORY = 50;

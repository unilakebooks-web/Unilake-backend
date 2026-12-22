// The payment recovery sweep (services/paymentRecovery.service.ts). Constants on purpose, like
// config/orderAttention.ts.

/** An unpaid order is asked about at Razorpay only after this long: the customer may still be paying, and the webhook is usually quicker. */
export const UNPAID_CHECK_AFTER_MINUTES = 15;

/** ...and only until this long after it was created. After that the customer's own page and the webhook are the only ways in. */
export const UNPAID_CHECK_UNTIL_DAYS = 7;

/** Most Razorpay lookups in one run. The sweep runs every 5 minutes, so this is at most about 240 an hour. */
export const MAX_LOOKUPS_PER_RUN = 20;

/** Lookups in a row that fail (timeout or error) before the run stops asking Razorpay. */
export const MAX_LOOKUP_FAILURES = 3;

/** The run starts no new item after this long, well inside the sweep's own time limit. */
export const RUN_BUDGET_MS = 60_000;

/** Rows read per step; the claims below pick the ones worked on. */
export const CANDIDATES_PER_STEP = 100;

/** Paid orders and sessions are worked on at most this many per step and run. */
export const MAX_REPAIRS_PER_STEP = 20;

/** A generating book whose last write is older than this is checked for pages that all finished (same as the stuck page sweeper). */
export const GENERATING_CHECK_AFTER_MINUTES = 30;

/** An unpaid order is asked about again after this long, depending on its age: young orders often, old ones rarely. */
export function unpaidRecheckMs(ageMs: number): number {
  const minute = 60_000;
  if (ageMs < 2 * 60 * minute) return 10 * minute;
  if (ageMs < 24 * 60 * minute) return 60 * minute;
  return 6 * 60 * minute;
}

/** A paid order or session found stuck is looked at again after this long. */
export const REPAIR_RECHECK_MS = 30 * 60_000;

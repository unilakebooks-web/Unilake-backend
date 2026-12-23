// The custom date window of the admin overview: two IST calendar days, both
// included, turned into the two instants a query needs. Kept apart from the
// stats service so the funnel and the validator can use it without pulling in
// the aggregation queries.

import { REPORTING_TIMEZONE, REPORTING_UTC_OFFSET } from "../config/stats.js";

export type CustomRange = { from: string; to: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/** The IST calendar day of an instant, as "YYYY-MM-DD". */
export function istToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORTING_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * `since` is IST midnight at the start of `from`; `until` is IST midnight at the
 * start of the day after `to`, and is EXCLUDED (`createdAt < until`). That makes
 * the last day count in full, to its final millisecond, with no `23:59:59`
 * guesswork. A flat 24h step is exact because India has no daylight saving.
 */
export function customRangeBounds(range: CustomRange): { since: Date; until: Date } {
  const since = new Date(`${range.from}T00:00:00${REPORTING_UTC_OFFSET}`);
  const lastDayStart = new Date(`${range.to}T00:00:00${REPORTING_UTC_OFFSET}`);

  return { since, until: new Date(lastDayStart.getTime() + DAY_MS) };
}

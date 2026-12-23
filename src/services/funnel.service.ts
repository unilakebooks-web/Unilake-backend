// Books started and how far each one got, for the admin overview. Counts only,
// read from rows that already exist: nothing new is stored about anyone.
//
// One row in order_sessions is one attempt at a book, not one person. The same
// parent starting twice counts twice.
//
// Every book is placed at the furthest step there is evidence for, and counts at
// that step and at all earlier ones. This keeps the steps from growing again
// further down, and still counts a book whose photo or preview rows were removed
// later, as long as it got further.
//
// `OrderSession.status` is not used: it holds only the current value, and an
// expired book becomes FAILED whatever it had reached.

import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import {
  RANGE_DAYS,
  REPORTING_TIMEZONE,
  REPORTING_UTC_OFFSET,
  REVENUE_STATUSES,
  type StatsRange,
} from "../config/stats.js";
import { customRangeBounds, type CustomRange } from "../utils/statsWindow.js";

export type FunnelCounts = {
  started: number;
  photoUploaded: number;
  previewRequested: number;
  previewProduced: number;
  signedIn: number;
  deliveryFilled: number;
  checkoutStarted: number;
  paid: number;
  shipped: number;
  delivered: number;
};

export type FunnelRow = FunnelCounts & { comicId: string; title: string };

/**
 * IST midnight of the first day in the window, counting today, so the numbers
 * cover the same days as the rest of the overview. Null for all time.
 */
export function funnelSince(range: StatsRange, now = new Date()): Date | null {
  if (range === "all") return null;

  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORTING_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const midnight = new Date(`${today}T00:00:00${REPORTING_UTC_OFFSET}`);

  return new Date(
    midnight.getTime() - (RANGE_DAYS[range] - 1) * 24 * 60 * 60 * 1000
  );
}

/**
 * One row per comic that had a book started in the range. Admin sample books are
 * left out. The range is by the day the book was started, so a payment made
 * later still counts against that day.
 *
 * A signed-in customer has a user id from the first step, so the user id alone
 * says nothing about how far the book got: "signed in" counts only together
 * with a produced preview (checkout needs a sign-in, so later steps imply it).
 */
export async function getFunnelStats(range: StatsRange, custom?: CustomRange) {
  // A custom window runs from IST midnight of its first day to the start of the
  // day after its last, excluded; the presets have no end.
  const bounds = custom ? customRangeBounds(custom) : null;
  const since = bounds ? bounds.since : funnelSince(range);
  const sinceFilter = since
    ? Prisma.sql`AND s."createdAt" >= ${since}`
    : Prisma.empty;
  const untilFilter = bounds
    ? Prisma.sql`AND s."createdAt" < ${bounds.until}`
    : Prisma.empty;

  const comics = await prisma.$queryRaw<FunnelRow[]>(Prisma.sql`
    WITH books AS (
      SELECT
        s."comicId",
        CASE
          WHEN o."deliveredAt" IS NOT NULL THEN 9
          WHEN o."shippedAt" IS NOT NULL THEN 8
          -- Only a paid order can be cancelled, so a cancelled one did reach Paid.
          WHEN o.status::text IN (${Prisma.join(REVENUE_STATUSES)})
            OR o."cancelledAt" IS NOT NULL THEN 7
          WHEN o.id IS NOT NULL THEN 6
          WHEN s."shippingName" IS NOT NULL THEN 5
          WHEN EXISTS (
            SELECT 1
            FROM session_pages sp
            JOIN page_versions pv
              ON pv."orderSessionId" = sp."orderSessionId"
              AND pv."pageId" = sp."pageId"
            WHERE sp."orderSessionId" = s.id
              AND sp."isPreviewPage"
              AND pv.status::text = 'SD_READY'
          ) THEN CASE WHEN s."userId" IS NOT NULL THEN 4 ELSE 3 END
          WHEN EXISTS (
            SELECT 1 FROM page_versions pv WHERE pv."orderSessionId" = s.id
          ) THEN 2
          WHEN cardinality(s."rawPhotoUrls") > 0 THEN 1
          ELSE 0
        END AS step
      FROM order_sessions s
      LEFT JOIN orders o ON o."orderSessionId" = s.id
      WHERE s."isSample" = false
      ${sinceFilter}
      ${untilFilter}
    )
    SELECT
      c.id    AS "comicId",
      c.title AS "title",
      COUNT(*)::int                          AS "started",
      COUNT(*) FILTER (WHERE b.step >= 1)::int AS "photoUploaded",
      COUNT(*) FILTER (WHERE b.step >= 2)::int AS "previewRequested",
      COUNT(*) FILTER (WHERE b.step >= 3)::int AS "previewProduced",
      COUNT(*) FILTER (WHERE b.step >= 4)::int AS "signedIn",
      COUNT(*) FILTER (WHERE b.step >= 5)::int AS "deliveryFilled",
      COUNT(*) FILTER (WHERE b.step >= 6)::int AS "checkoutStarted",
      COUNT(*) FILTER (WHERE b.step >= 7)::int AS "paid",
      COUNT(*) FILTER (WHERE b.step >= 8)::int AS "shipped",
      COUNT(*) FILTER (WHERE b.step >= 9)::int AS "delivered"
    FROM books b
    JOIN comics c ON c.id = b."comicId"
    GROUP BY c.id, c.title
    ORDER BY COUNT(*) DESC, c.title ASC
  `);

  return { range: custom ? ("custom" as const) : range, ...custom, comics };
}

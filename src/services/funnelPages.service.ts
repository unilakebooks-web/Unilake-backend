// One comic, page by page: in how many of its books (started in the window) each page was asked for
// and in how many it was made. Counts only, read from page versions that already exist: nothing new
// is stored about anyone, and it says where making a book stops, not where a visitor stops reading.
//
// "Asked for" is a page version row of any kind for that page in the book; "made" is one that
// reached SD_READY. A page version belongs to a book (an order session), so a book that retried a
// page still counts once. Admin sample books are left out, the same as the books funnel.

import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import type { StatsRange } from "../config/stats.js";
import { customRangeBounds, type CustomRange } from "../utils/statsWindow.js";
import { funnelSince } from "./funnel.service.js";

export type FunnelPageRow = {
  pageId: string;
  pageNumber: number;
  isPreviewPage: boolean;
  asked: number;
  made: number;
};

export async function getComicPageFunnel(
  comicId: string,
  range: StatsRange,
  custom?: CustomRange
) {
  const bounds = custom ? customRangeBounds(custom) : null;
  const since = bounds ? bounds.since : funnelSince(range);
  const sinceFilter = since
    ? Prisma.sql`AND s."createdAt" >= ${since}`
    : Prisma.empty;
  const untilFilter = bounds
    ? Prisma.sql`AND s."createdAt" < ${bounds.until}`
    : Prisma.empty;

  const comic = await prisma.comic.findUnique({
    where: { id: comicId },
    select: { id: true, title: true },
  });
  if (!comic) return null;

  const [books, pages] = await Promise.all([
    prisma.$queryRaw<{ started: number }[]>(Prisma.sql`
      SELECT COUNT(*)::int AS started
      FROM order_sessions s
      WHERE s."comicId" = ${comicId} AND s."isSample" = false
      ${sinceFilter}
      ${untilFilter}
    `),
    prisma.$queryRaw<FunnelPageRow[]>(Prisma.sql`
      SELECT
        p.id AS "pageId",
        p."pageNumber" AS "pageNumber",
        p."isPreviewPage" AS "isPreviewPage",
        COUNT(DISTINCT pv."orderSessionId")::int AS asked,
        COUNT(DISTINCT pv."orderSessionId") FILTER (WHERE pv.status::text = 'SD_READY')::int AS made
      FROM pages p
      LEFT JOIN page_versions pv
        ON pv."pageId" = p.id
        AND pv."orderSessionId" IN (
          SELECT s.id
          FROM order_sessions s
          WHERE s."comicId" = ${comicId} AND s."isSample" = false
          ${sinceFilter}
          ${untilFilter}
        )
      WHERE p."comicId" = ${comicId}
      GROUP BY p.id, p."pageNumber", p."isPreviewPage"
      ORDER BY p."pageNumber" ASC
    `),
  ]);

  return {
    range: custom ? ("custom" as const) : range,
    ...custom,
    comicId: comic.id,
    title: comic.title,
    started: books[0]?.started ?? 0,
    pages,
  };
}

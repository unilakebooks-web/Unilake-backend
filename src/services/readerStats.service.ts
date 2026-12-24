// Where readers stop inside a book: how many times each page was looked at, per day. The page report from the
// reader holds only the comic and the page number. Nothing about the reader is received or stored, only a
// counter that goes up by one. Written only while READER_STATS_ON is "on" (middlewares/guardReaderStats.ts).

import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { config } from "../config/env.js";
import type { StatsRange } from "../config/stats.js";
import { NotFoundError } from "../utils/errors.js";
import {
  customRangeBounds,
  istToday,
  type CustomRange,
} from "../utils/statsWindow.js";
import { funnelSince } from "./funnel.service.js";

/** The IST calendar day of an instant as a date with no time, the form the day column stores. */
export function viewDay(now: Date = new Date()): Date {
  return new Date(`${istToday(now)}T00:00:00.000Z`);
}

/**
 * Counts one view of one page. The page is looked up first, so an unknown comic or a page the comic does not
 * have is refused and no row is ever made for it. The count is raised in one statement, which also makes the
 * row on the first view of the day: two readers at the same moment cannot lose a count or collide.
 */
export async function recordPageView(
  comicId: string,
  pageNumber: number,
  now: Date = new Date()
): Promise<void> {
  const page = await prisma.page.findUnique({
    where: { comicId_pageNumber: { comicId, pageNumber } },
    select: { id: true },
  });
  if (!page) throw new NotFoundError("Page not found");

  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO reader_page_views ("comicId", "pageNumber", "day", "count")
    VALUES (${comicId}, ${pageNumber}, ${viewDay(now)}, 1)
    ON CONFLICT ("comicId", "pageNumber", "day")
    DO UPDATE SET "count" = reader_page_views."count" + 1
  `);
}

export type ReaderPageRow = {
  pageNumber: number;
  isPreviewPage: boolean;
  views: number;
  percentOfFirst: number | null;
};

/** The days a window covers, as IST calendar days, either end open for "all" and for a preset's missing end. */
function windowDays(range: StatsRange, custom?: CustomRange) {
  if (custom) return { from: custom.from, to: custom.to };
  const since = funnelSince(range);
  return { from: since ? istToday(since) : null, to: null };
}

/**
 * One comic, page by page: the views counted in the window and each page as a share of page 1. The window is
 * the one the overview uses (a preset or two IST days). Returns null for an unknown comic.
 */
export async function getComicReaderStops(
  comicId: string,
  range: StatsRange,
  custom?: CustomRange
) {
  const comic = await prisma.comic.findUnique({
    where: { id: comicId },
    select: { id: true, title: true },
  });
  if (!comic) return null;

  const days = windowDays(range, custom);
  const fromFilter = days.from
    ? Prisma.sql`AND r."day" >= ${days.from}::date`
    : Prisma.empty;
  const toFilter = days.to
    ? Prisma.sql`AND r."day" <= ${days.to}::date`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<
    { pageNumber: number; isPreviewPage: boolean; views: number }[]
  >(Prisma.sql`
    SELECT
      p."pageNumber" AS "pageNumber",
      p."isPreviewPage" AS "isPreviewPage",
      COALESCE(SUM(r."count"), 0)::int AS views
    FROM pages p
    LEFT JOIN reader_page_views r
      ON r."comicId" = p."comicId"
      AND r."pageNumber" = p."pageNumber"
      ${fromFilter}
      ${toFilter}
    WHERE p."comicId" = ${comicId}
    GROUP BY p."pageNumber", p."isPreviewPage"
    ORDER BY p."pageNumber" ASC
  `);

  const first = rows[0]?.views ?? 0;
  const pages: ReaderPageRow[] = rows.map((row) => ({
    ...row,
    percentOfFirst:
      first > 0 ? Math.round((row.views / first) * 1000) / 10 : null,
  }));

  return {
    range: custom ? ("custom" as const) : range,
    ...custom,
    comicId: comic.id,
    title: comic.title,
    // Lets the admin screen say "not switched on yet" instead of showing a table of zeros as if nobody read.
    trackingOn: config.readerStatsEnabled,
    pages,
  };
}

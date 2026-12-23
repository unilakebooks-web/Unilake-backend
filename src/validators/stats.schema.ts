import { z } from "zod";
import {
  DEFAULT_STATS_RANGE,
  MAX_CUSTOM_RANGE_DAYS,
  STATS_RANGES,
} from "../config/stats.js";
import { istToday } from "../utils/statsWindow.js";

// Query params for GET /api/admin/stats/summary, /timeseries and /funnel.
//
// This schema is `.safeParse`d inside the controller rather than applied as
// route middleware - `validateBody` only covers bodies and `validateQuery` does
// not exist in this project. Same pattern as listAdminOrdersQuerySchema.
//
// `.default()` means an omitted `?range=` is not an error: the dashboard's own
// default view and a bare request resolve to the same 30-day window.
//
// `from` and `to` are an optional custom window: IST calendar days as
// YYYY-MM-DD, both included, sent together. When both are present they replace
// `range`. Without them nothing changes.
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the form YYYY-MM-DD")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value &&
      parsed.getUTCFullYear() >= 2000 &&
      parsed.getUTCFullYear() <= 2100
    );
  }, "Use a real date in the form YYYY-MM-DD");

export const statsRangeQuerySchema = z
  .object({
    range: z.enum(STATS_RANGES).default(DEFAULT_STATS_RANGE),
    from: day.optional(),
    to: day.optional(),
  })
  .refine(
    (query) => (query.from === undefined) === (query.to === undefined),
    "Send both from and to, or neither"
  )
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      query.from <= query.to,
    "The start day is after the end day"
  )
  .refine(
    (query) => query.to === undefined || query.to <= istToday(),
    "The end day cannot be in the future"
  )
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      (Date.parse(`${query.to}T00:00:00Z`) -
        Date.parse(`${query.from}T00:00:00Z`)) /
        86_400_000 <
        MAX_CUSTOM_RANGE_DAYS,
    `Choose at most ${MAX_CUSTOM_RANGE_DAYS} days at a time`
  );

export type StatsRangeQueryInput = z.infer<typeof statsRangeQuerySchema>;

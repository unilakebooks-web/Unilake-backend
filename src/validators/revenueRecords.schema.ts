import { z } from "zod";
import {
  RECORDS_DEFAULT_PAGE_SIZE,
  RECORDS_MAX_PAGE_SIZE,
  REVENUE_RECORD_KINDS,
} from "../config/revenueRecords.js";

// Query params for GET /api/admin/stats/records, besides the date window (range, or from and to),
// which statsRangeQuerySchema reads from the same query string.
//
// `bucket` narrows the two paid preview lists to one of their figures; the controller checks that it
// belongs to the list asked for.
export const revenueRecordsQuerySchema = z.object({
  kind: z.enum(REVENUE_RECORD_KINDS, { message: "Choose a record list" }),
  bucket: z.string().trim().min(1).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .min(1)
    .max(RECORDS_MAX_PAGE_SIZE)
    .default(RECORDS_DEFAULT_PAGE_SIZE),
});

export type RevenueRecordsQueryInput = z.infer<
  typeof revenueRecordsQuerySchema
>;

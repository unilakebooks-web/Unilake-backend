import { z } from "zod";
import { MAX_LOG_PAGE } from "../config/staffActivityLog.js";

// Query params for GET /api/admin/activity-log. Newest first, so there is no sort option.
// Dates are whole days (YYYY-MM-DD, Indian days): "from" starts that day, "to" includes that day.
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
  }, "Use the form YYYY-MM-DD");

export const listStaffActivityLogQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(MAX_LOG_PAGE).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
    userId: z.string().trim().min(1).max(100).optional(),
    route: z.string().trim().min(1).max(200).optional(),
    from: day.optional(),
    to: day.optional(),
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      query.from <= query.to,
    "The start day is after the end day"
  );

export type ListStaffActivityLogQueryInput = z.infer<
  typeof listStaffActivityLogQuerySchema
>;

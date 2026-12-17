import { z } from "zod";

// Query params for GET /api/admin/activity-log. Newest first, so there is no sort option.
// Dates are whole days (YYYY-MM-DD, UTC): "from" starts that day, "to" includes that day.
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the form YYYY-MM-DD")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, "Use the form YYYY-MM-DD");

export const listStaffActivityLogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  userId: z.string().trim().min(1).max(100).optional(),
  route: z.string().trim().min(1).max(200).optional(),
  from: day.optional(),
  to: day.optional(),
});

export type ListStaffActivityLogQueryInput = z.infer<
  typeof listStaffActivityLogQuerySchema
>;

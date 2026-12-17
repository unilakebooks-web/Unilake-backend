import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ForbiddenError, ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { listStaffActivityLog } from "../services/staffActivityLog.service.js";
import { listStaffActivityLogQuerySchema } from "../validators/staffActivityLog.schema.js";

// GET /api/admin/activity-log
// Auth: requireStaff (router mount in app.ts; Master only)
// Paginated, newest first; filter by staff member, route and day range.

export const listStaffActivityLogHandler = asyncHandler(
  async (req: Request, res: Response) => {
    // The mount guard keeps sub-admins out (the route is not on their list); this is a second, independent
    // check, because the log shows what every staff member did.
    const actorRole = (req.user as { role?: string } | undefined)?.role;
    if (actorRole !== "ADMIN") {
      throw new ForbiddenError("Forbidden: Admin privileges required.");
    }

    const parseResult = listStaffActivityLogQuerySchema.safeParse(req.query);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid query parameters"
      );
    }

    sendSuccess(res, 200, await listStaffActivityLog(parseResult.data));
  }
);

import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ForbiddenError, ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { logger } from "../lib/logger.js";
import { listDataRequestsQuerySchema } from "../validators/dataRequest.schema.js";
import {
  cancelOwnErasure,
  createAdminDataRequest,
  exportDataRequest,
  exportOwnData,
  getOwnErasure,
  listDataRequests,
  previewDataRequest,
  refuseDataRequest,
  requestOwnErasure,
} from "../services/dataRequest.service.js";
import {
  defaultErasureDeps,
  runErasure,
} from "../services/dataErasure.service.js";

// Customer routes act on the signed-in account only: no id or address is taken from the request.
// Admin routes are Master only. Ids are logged, never personal data.

export const exportOwnDataHandler = asyncHandler(
  async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    sendSuccess(res, 200, await exportOwnData(req.user!.id));
  }
);

export const getOwnErasureHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 200, await getOwnErasure(req.user!.id));
  }
);

export const requestOwnErasureHandler = asyncHandler(
  async (req: Request, res: Response) => {
    sendSuccess(res, 201, await requestOwnErasure(req.user!.id));
  }
);

export const cancelOwnErasureHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await cancelOwnErasure(req.user!.id);
    res.status(204).send();
  }
);

/** The mount guard keeps sub-admins out; this is a second, independent check. */
function masterId(req: Request): string {
  const role = (req.user as { role?: string } | undefined)?.role;
  if (role !== "ADMIN") {
    throw new ForbiddenError("Forbidden: Admin privileges required.");
  }
  return req.user!.id;
}

function requestId(req: Request): string {
  const { id } = req.params;
  if (!id || typeof id !== "string") {
    throw new ValidationError("Request ID is required");
  }
  return id;
}

export const listDataRequestsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    masterId(req);
    const parsed = listDataRequestsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new ValidationError(
        parsed.error.issues[0]?.message ?? "Invalid query parameters"
      );
    }
    sendSuccess(res, 200, await listDataRequests(parsed.data));
  }
);

export const createDataRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const actor = masterId(req);
    const request = await createAdminDataRequest(req.body, actor);
    logger.info(
      { requestId: request.id, actor },
      "[Data requests] recorded by an admin"
    );
    sendSuccess(res, 201, request);
  }
);

export const previewDataRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    masterId(req);
    sendSuccess(res, 200, await previewDataRequest(requestId(req)));
  }
);

export const exportDataRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const actor = masterId(req);
    const id = requestId(req);
    res.setHeader("Cache-Control", "no-store");
    sendSuccess(res, 200, await exportDataRequest(id, actor));
    logger.info(
      { requestId: id, actor },
      "[Data requests] copy downloaded by an admin"
    );
  }
);

export const runDataRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const actor = masterId(req);
    const id = requestId(req);
    logger.info(
      { requestId: id, actor },
      "[Data requests] erasure run by an admin"
    );
    sendSuccess(res, 200, await runErasure(id, defaultErasureDeps, actor));
  }
);

export const refuseDataRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const actor = masterId(req);
    const id = requestId(req);
    await refuseDataRequest(id, req.body.reason, actor);
    logger.info(
      { requestId: id, actor },
      "[Data requests] refused by an admin"
    );
    res.status(204).send();
  }
);

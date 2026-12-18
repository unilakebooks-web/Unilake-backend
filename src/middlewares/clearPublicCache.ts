import type { Request, Response, NextFunction } from "express";
import { publicCache } from "../utils/publicCache.js";

/**
 * Empties the public cache after any admin request that can change data, so the change shows at once.
 * It empties everything rather than one list, so that a new admin action cannot be forgotten. It waits
 * for the response to close (so the change is saved) and ignores the status, since a failed request may
 * still have saved part of its work.
 */
export function clearPublicCacheAfterWrite(
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (
    req.method !== "GET" &&
    req.method !== "HEAD" &&
    req.method !== "OPTIONS"
  ) {
    res.on("close", () => publicCache.clear());
  }
  next();
}

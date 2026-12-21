import type { Request, Response, NextFunction } from "express";
import { publicCache } from "../utils/publicCache.js";

/**
 * Empties the public cache around any admin request that can change data, so the change shows at once.
 * It empties everything rather than one list, so that a new admin action cannot be forgotten. It empties
 * when the request starts and again when the answer is sent or the connection closes, whatever the status,
 * since a failed request may still have saved part of its work. If the admin's browser drops the request,
 * the change can be saved after both, and then shows only once the kept time runs out. It also tells the other
 * server instances to empty theirs (see cacheVersion.ts); if that fails they catch up when the kept time runs out.
 */
export function clearPublicCacheAfterWrite(
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (
    req.method !== "GET" &&
    req.method !== "HEAD" &&
    req.method !== "OPTIONS" &&
    // Marking an admin list as seen changes nothing a visitor reads.
    !req.path?.startsWith("/unread/")
  ) {
    const clear = () => publicCache.clearEverywhere();
    clear();
    res.on("finish", clear);
    res.on("close", clear);
  }
  next();
}

import type { Request, Response, NextFunction } from "express";
import { config } from "../config/env.js";
import { resolveClientAddress } from "../utils/clientAddress.js";

/**
 * The sign-in library has its own limit on sign-in attempts, and it takes the
 * FIRST entry of X-Forwarded-For, which the caller writes. When AUTH_LIMIT_IP
 * is "on", it is given only the address this server trusts, so a made
 * up header can neither dodge that limit nor use up another visitor's.
 */
export const authClientAddress = (
  req: Request,
  _res: Response,
  next: NextFunction
) => {
  if (config.authLimitIpEnabled) {
    // Read first: the address is worked out from the header being replaced.
    const address = resolveClientAddress(req);
    if (address) req.headers["x-forwarded-for"] = address;
  }
  next();
};

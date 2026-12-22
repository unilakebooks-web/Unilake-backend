import type { Request, Response } from "express";
import { config } from "../config/env.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { NotFoundError, UnauthorizedError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { isValidSweepSecret } from "../utils/sweepAuth.js";
import {
  forwardedEntries,
  normaliseAddress,
  resolveClientAddressWithRule,
  TRUSTED_PROXY_HOPS,
} from "../utils/clientAddress.js";

/**
 * Lets the team confirm, on the live server, which address the limits would
 * count. It tells the caller about the caller's own request only, and writes
 * nothing to the log or the database. Guarded like the sweeps endpoint.
 */
export const addressCheckHandler = asyncHandler(
  async (req: Request, res: Response) => {
    if (!config.scheduledSweepSecret) throw new NotFoundError();
    if (
      !isValidSweepSecret(
        req.header("x-sweep-secret"),
        config.scheduledSweepSecret
      )
    ) {
      throw new UnauthorizedError("Invalid sweep secret");
    }
    res.setHeader("Cache-Control", "no-store");
    const { address, rule } = resolveClientAddressWithRule(req);
    sendSuccess(res, 200, {
      address,
      countedAs: normaliseAddress(address),
      rule,
      forwardedEntries: forwardedEntries(req.headers["x-forwarded-for"]).length,
      trustedProxyHops: TRUSTED_PROXY_HOPS,
    });
  }
);

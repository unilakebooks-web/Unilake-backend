import type { Request, Response } from "express";
import { config } from "../config/env.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { NotFoundError, UnauthorizedError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import { isValidSweepSecret } from "../utils/sweepAuth.js";
import { runGenerationDrain } from "../jobs/workers/generationDrain.js";

// Guarded exactly like the sweeps endpoint (sweep.controller.ts).
export const runGenerationDrainHandler = asyncHandler(
  async (req: Request, res: Response) => {
    // No SWEEP_SECRET configured = the endpoint does not exist.
    if (!config.scheduledSweepSecret) throw new NotFoundError();
    if (
      !isValidSweepSecret(
        req.header("x-sweep-secret"),
        config.scheduledSweepSecret
      )
    ) {
      throw new UnauthorizedError("Invalid sweep secret");
    }
    // Answers only when the drain is over: the open request is what keeps this instance's CPU on while it runs.
    const outcome = await runGenerationDrain();
    sendSuccess(res, 200, outcome);
  }
);

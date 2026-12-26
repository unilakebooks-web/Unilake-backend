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
    // No SWEEP_SECRET configured = the endpoint does not exist. Nor outside drain mode: the always running worker
    // takes the page jobs there, and a drain would only add a second one by accident.
    if (!config.scheduledSweepSecret || !config.generationDrainOnly) {
      throw new NotFoundError();
    }
    if (
      !isValidSweepSecret(
        req.header("x-sweep-secret"),
        config.scheduledSweepSecret
      )
    ) {
      throw new UnauthorizedError("Invalid sweep secret");
    }
    // The drain is called straight from here, not through a service: it is the page worker itself, run for exactly as
    // long as this request is open. It answers only when the drain is over, because the open request is what keeps
    // this instance's CPU on while the jobs run.
    const outcome = await runGenerationDrain();
    sendSuccess(res, 200, outcome);
  }
);

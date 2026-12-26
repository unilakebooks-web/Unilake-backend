// src/jobs/workers/generationDrain.ts
//
// Runs the page queue inside one request. In production the host gives this process CPU only while it is answering
// a request; a page job taken by the always running worker between requests crawled, and a text stamp finished only
// when some unrelated request happened to arrive. A drain request (POST /api/internal/generation/drain, sent by
// generationDrainTrigger.ts) keeps a request open for exactly as long as there are page jobs to run.

import type { Worker } from "bullmq";
import { logger } from "../../lib/logger.js";
import { logRedisProblem } from "../../lib/redisLog.js";
import { withinLimit } from "../../utils/queueWait.js";
import { sdGenerationQueue } from "../queues.js";
import { createGenerationWorker } from "./generationWorker.js";
import {
  GENERATION_DRAIN_INTAKE_MS,
  GENERATION_DRAIN_SETTLE_MS,
} from "../../config/generation.js";

/** How often the drain looks whether it is done. */
const DRAIN_CHECK_MS = 1000;

export type DrainResult = {
  /** Jobs this drain finished, and attempts of its jobs that threw (BullMQ retries those). */
  completed: number;
  failed: number;
  ms: number;
  /** settled: nothing left to take; limit: the intake limit was reached; shutdown: the server is stopping. */
  stoppedBy: "settled" | "limit" | "shutdown";
};

type DrainOptions = { settleMs?: number; intakeMs?: number; checkMs?: number };

// One drain per process. A second drain request while one runs waits for that one and answers with its result:
// the running drain takes every job there is, and the second open request costs nothing extra.
let current: Promise<DrainResult> | null = null;
let currentWorker: Worker | null = null;
let shuttingDown = false;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** True while the queue holds jobs that a worker could take now or after a retry's short wait. Never throws. */
async function hasJobsToTake(): Promise<boolean> {
  try {
    const counts = await withinLimit(
      sdGenerationQueue.getJobCounts("waiting", "prioritized", "delayed")
    );
    return (
      (counts.waiting ?? 0) +
        (counts.prioritized ?? 0) +
        (counts.delayed ?? 0) >
      0
    );
  } catch (err) {
    // Redis is not answering, so the worker cannot take jobs either; the drain winds down instead of waiting.
    logger.warn({ err }, "[Generation drain] Could not read the queue");
    return false;
  }
}

async function drain(options: DrainOptions): Promise<DrainResult> {
  const settleMs = options.settleMs ?? GENERATION_DRAIN_SETTLE_MS;
  const intakeMs = options.intakeMs ?? GENERATION_DRAIN_INTAKE_MS;
  const checkMs = options.checkMs ?? DRAIN_CHECK_MS;
  const startedAt = Date.now();
  let running = 0;
  let completed = 0;
  let failed = 0;

  const worker = createGenerationWorker(false, async (run) => {
    running++;
    try {
      await run();
      completed++;
    } catch (err) {
      failed++;
      throw err;
    } finally {
      running--;
    }
  });
  currentWorker = worker;
  worker.on("error", (err) =>
    logRedisProblem(err, `worker ${worker.name} (drain)`)
  );

  logger.info("[Generation drain] Started");
  // run() settles only once the worker is closed below.
  const runEnded = worker.run().catch((err) => {
    logger.error({ err }, "[Generation drain] Worker stopped with an error");
  });

  let stoppedBy: DrainResult["stoppedBy"];
  let idleSince = Date.now();
  for (;;) {
    await sleep(checkMs);
    if (shuttingDown) {
      stoppedBy = "shutdown";
      break;
    }
    if (Date.now() - startedAt >= intakeMs) {
      stoppedBy = "limit";
      break;
    }
    // Only an idle worker asks Redis; while a job of ours runs there is nothing to decide.
    if (running > 0 || (await hasJobsToTake())) {
      idleSince = Date.now();
      continue;
    }
    if (Date.now() - idleSince >= settleMs) {
      stoppedBy = "settled";
      break;
    }
  }

  // Takes no new job and waits for the running ones, so the request stays open (and keeps its CPU) until they end.
  // A job cut off anyway (the process stops) keeps its place until its lock lapses, then the next drain runs it again,
  // waiting for the image job it already paid for: the same as a restart.
  await worker.close();
  await runEnded;
  currentWorker = null;

  const result: DrainResult = {
    completed,
    failed,
    ms: Date.now() - startedAt,
    stoppedBy,
  };
  logger.info(result, "[Generation drain] Finished");
  return result;
}

/** Runs the page queue until nothing is left to take (or the intake limit), then answers. Joins a running drain. */
export function runGenerationDrain(
  options: DrainOptions = {}
): Promise<DrainResult> {
  if (shuttingDown) {
    return Promise.resolve({
      completed: 0,
      failed: 0,
      ms: 0,
      stoppedBy: "shutdown",
    });
  }
  if (!current) {
    current = drain(options).finally(() => {
      current = null;
    });
  }
  return current;
}

/** Server shutdown: the running drain stops taking jobs and this waits while it finishes the ones it holds. */
export async function closeGenerationDrain(): Promise<void> {
  shuttingDown = true;
  await currentWorker?.close();
  await current;
}

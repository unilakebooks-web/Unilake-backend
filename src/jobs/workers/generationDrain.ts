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
  GENERATION_DRAIN_CLOSE_LIMIT_MS,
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
  /** Set when the worker had not closed within the close limit (Redis unreachable, or a job that never ends). */
  closeTimedOut?: true;
};

type DrainOptions = {
  settleMs?: number;
  intakeMs?: number;
  checkMs?: number;
  closeLimitMs?: number;
};

// A drain request that arrives while a drain is still taking jobs waits for that one and answers with its result:
// that drain takes every job there is, and the second open request costs nothing extra. Once a drain has stopped
// taking jobs it is no longer joined (a job queued now would wait for nothing): the next request starts a new drain,
// which may run beside the one that is finishing its last jobs.
let joinable: { result: Promise<DrainResult> } | null = null;
// Every drain still running in this process, so shutdown can stop them all.
const open = new Map<Promise<DrainResult>, Worker>();
let shuttingDown = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves true when `work` ends within `limitMs`, false when it does not; never rejects. */
async function endsWithin(
  work: Promise<unknown>,
  limitMs: number
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const outOfTime = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), limitMs);
  });
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true
      ),
      outOfTime,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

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

async function drain(
  options: DrainOptions,
  worker: Worker,
  counts: { running: number; completed: number; failed: number },
  stopTaking: () => void
): Promise<DrainResult> {
  const settleMs = options.settleMs ?? GENERATION_DRAIN_SETTLE_MS;
  const intakeMs = options.intakeMs ?? GENERATION_DRAIN_INTAKE_MS;
  const checkMs = options.checkMs ?? DRAIN_CHECK_MS;
  const closeLimitMs = options.closeLimitMs ?? GENERATION_DRAIN_CLOSE_LIMIT_MS;
  const startedAt = Date.now();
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
    if (counts.running > 0 || (await hasJobsToTake())) {
      idleSince = Date.now();
      continue;
    }
    if (Date.now() - idleSince >= settleMs) {
      stoppedBy = "settled";
      break;
    }
  }

  stopTaking();

  // Takes no new job and waits for the running ones, so the request stays open (and keeps its CPU) until they end.
  // A job cut off anyway (the process stops) keeps its place until its lock lapses, then the next drain runs it again,
  // waiting for the image job it already paid for: the same as a restart. With Redis unreachable the close may never
  // end, so the wait is bounded and the request answers anyway.
  const closed = await endsWithin(
    worker.close().then(() => runEnded),
    closeLimitMs
  );
  if (!closed) {
    logger.error(
      { closeLimitMs },
      "[Generation drain] The worker did not close in time, answering anyway"
    );
  }

  const result: DrainResult = {
    completed: counts.completed,
    failed: counts.failed,
    ms: Date.now() - startedAt,
    stoppedBy,
    ...(!closed && { closeTimedOut: true as const }),
  };
  logger.info(result, "[Generation drain] Finished");
  return result;
}

/**
 * Runs the page queue until nothing is left to take (or the intake limit), then answers. Joins a drain that is still
 * taking jobs; otherwise starts a new one.
 */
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
  if (joinable) return joinable.result;

  const counts = { running: 0, completed: 0, failed: 0 };
  const worker = createGenerationWorker(false, async (run) => {
    counts.running++;
    try {
      await run();
      counts.completed++;
    } catch (err) {
      counts.failed++;
      throw err;
    } finally {
      counts.running--;
    }
  });
  const entry = {} as { result: Promise<DrainResult> };
  const stopTaking = () => {
    if (joinable === entry) joinable = null;
  };
  entry.result = drain(options, worker, counts, stopTaking).finally(() => {
    stopTaking();
    open.delete(entry.result);
  });
  open.set(entry.result, worker);
  joinable = entry;
  return entry.result;
}

/** Server shutdown: every running drain stops taking jobs and this waits while they finish the ones they hold. */
export async function closeGenerationDrain(): Promise<void> {
  shuttingDown = true;
  joinable = null;
  await Promise.all(
    [...open].map(([result, worker]) =>
      Promise.all([worker.close(), result.catch(() => undefined)])
    )
  );
}

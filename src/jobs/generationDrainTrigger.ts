// src/jobs/generationDrainTrigger.ts
//
// Asks this service for a drain request (see workers/generationDrain.ts) after page jobs were queued. The request goes
// to the service's own public address, so the host counts it as a request and gives CPU to whichever instance takes
// it for as long as the drain runs. Only in drain mode (config.generationDrainOnly); otherwise the always running
// worker takes the jobs and nothing is sent.

import http from "node:http";
import https from "node:https";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { withinLimit } from "../utils/queueWait.js";
import { sdGenerationQueue } from "./queues.js";
import { GENERATION_DRAIN_REQUEST_TIMEOUT_MS } from "../config/generation.js";

// A drain request that fails sooner than this never reached a working drain (wrong address, the route missing on an
// older version during a deploy, a refused secret). The jobs are then run here, as before drain mode, rather than
// left waiting; slower without a request, but never stuck.
const QUICK_FAILURE_MS = 30 * 1000;

// One drain request in flight per process: that drain takes every job queued while it runs. A call meanwhile only
// notes that another request should follow, in case the running drain was already winding down.
let inFlight = false;
let again = false;

/** Sends the drain request and resolves with the drain's answer once it has finished. */
function postDrain(): Promise<{ stoppedBy?: string }> {
  const url = new URL(
    `${config.betterAuthUrl.replace(/\/+$/, "")}/api/internal/generation/drain`
  );
  const client = url.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    // node:http and not fetch: fetch gives up on an answer after 5 minutes, and a drain answers when it is done.
    const req = client.request(
      url,
      {
        method: "POST",
        headers: {
          "x-sweep-secret": config.scheduledSweepSecret,
          "content-length": 0,
        },
        timeout: GENERATION_DRAIN_REQUEST_TIMEOUT_MS,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("error", reject);
        res.on("end", () => {
          if (!res.statusCode || res.statusCode >= 300) {
            reject(new Error(`Drain request answered ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(body).data ?? {});
          } catch {
            resolve({});
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Drain request timed out")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * Starts a drain for the page jobs just queued. Fire and forget: returns at once, never throws, and the caller's own
 * answer does not wait for the drain.
 */
export function requestGenerationDrain(): void {
  if (!config.generationDrainOnly) return;
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = true;
  again = false;
  const startedAt = Date.now();

  Promise.resolve()
    .then(postDrain)
    .then((outcome) => {
      logger.info({ outcome }, "[Generation drain] Drain request finished");
      // Stopped at its intake limit with jobs possibly left: the next drain takes them.
      if (outcome.stoppedBy === "limit") again = true;
    })
    .catch(async (err) => {
      if (Date.now() - startedAt >= QUICK_FAILURE_MS) {
        // A long drain that was cut off (its instance stopped, or the request timeout): ask for another.
        logger.warn(
          { err },
          "[Generation drain] Drain request ended without an answer, asking again"
        );
        again = true;
        return;
      }
      logger.error(
        { err },
        "[Generation drain] Drain request failed, running the queue in this process instead"
      );
      again = false;
      // Loaded on demand: the worker module imports the session service, which imports this file.
      const { runGenerationDrain } =
        await import("./workers/generationDrain.js");
      await runGenerationDrain();
    })
    .catch((err) => {
      logger.error(
        { err },
        "[Generation drain] Running the queue in this process failed"
      );
    })
    .finally(() => {
      inFlight = false;
      if (again) requestGenerationDrain();
    });
}

/** The scheduled sweep's safety net: a drain whenever page jobs are queued or held. Never throws. */
export async function requestGenerationDrainIfQueued(): Promise<void> {
  if (!config.generationDrainOnly) return;
  try {
    const counts = await withinLimit(
      sdGenerationQueue.getJobCounts(
        "waiting",
        "prioritized",
        "delayed",
        "active"
      )
    );
    // Active counts too: a job whose drain was cut off stays active until its lock lapses, and only a running worker
    // moves it back to the queue.
    if (Object.values(counts).some((count) => count > 0))
      requestGenerationDrain();
  } catch (err) {
    logger.warn(
      { err },
      "[Generation drain] Could not read the queue for the sweep"
    );
  }
}

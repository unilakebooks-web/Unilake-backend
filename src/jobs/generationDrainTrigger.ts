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
import { GENERATION_DRAIN_INTAKE_MS, GENERATION_DRAIN_REQUEST_TIMEOUT_MS } from "../config/generation.js";
import type { DrainResult } from "./workers/generationDrain.js";

// A drain request that fails after running at least this long reached a drain that was then cut off (its instance
// stopped, or the request timeout): another request is sent. One that fails sooner never reached a working drain.
const QUICK_FAILURE_MS = 30 * 1000;
// A quick failure that may pass (a refused or reset connection, a 5xx) is tried again after these waits.
const RETRY_DELAYS_MS = [2000, 5000];
// How long the caller waits for the request to be written out. The caller is usually answering a customer, and once
// that answer has gone the host may give this process too little CPU to send anything at all.
const SEND_WAIT_MS = 2500;
// A drain that is refused (the route is missing on an older version during a deploy, or the secret is refused) runs
// the queue in this process for this long instead, so the pages do not wait for nothing. Slow without a request, and
// short so that the next queued page or sweep sends a real drain request again. Other failures do not do this: the
// next queued page or the next sweep asks again, so no page is made without CPU only because the network blinked.
const LOCAL_DRAIN_INTAKE_MS = 60 * 1000;

// One drain request at a time per process while its drain still takes jobs: that drain takes every job queued while it
// runs. A call meanwhile only notes that another request should follow. Once the newest request is older than the
// drain's intake limit, its drain may be finishing without taking new jobs (for up to its close limit), so a call then
// sends another request and the new pages get a drain of their own.
let inFlight = 0;
let newestSentAt = 0;
let again = false;

/** The drain endpoint answered 401 or 404: trying again will not help. */
class DrainRefusedError extends Error {}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends the drain request and resolves with the drain's answer once it has finished. `onSent` is called as soon as
 * the request has been written out.
 */
function postDrain(onSent: () => void): Promise<Partial<DrainResult>> {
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
          const status = res.statusCode ?? 0;
          if (status === 401 || status === 404) {
            reject(new DrainRefusedError(`Drain request answered ${status}`));
            return;
          }
          if (status < 200 || status >= 300) {
            reject(new Error(`Drain request answered ${status}`));
            return;
          }
          try {
            resolve(JSON.parse(body).data ?? {});
          } catch {
            logger.warn(
              { status, bodyStart: body.slice(0, 100) },
              "[Generation drain] Drain request answered without JSON"
            );
            resolve({});
          }
        });
      }
    );
    req.on("finish", onSent);
    req.on("timeout", () => req.destroy(new Error("Drain request timed out")));
    req.on("error", reject);
    req.end();
  });
}

/** Runs the queue in this process for a short while, when no drain request can reach a drain. */
async function drainHere(): Promise<void> {
  // Loaded on demand: the worker module imports the session service, which imports this file.
  const { runGenerationDrain } = await import("./workers/generationDrain.js");
  await runGenerationDrain({ intakeMs: LOCAL_DRAIN_INTAKE_MS });
}

/** One drain request, tried again on a quick failure that may pass. Never throws. */
async function sendDrainRequest(onSent: () => void): Promise<void> {
  let released = false;
  try {
    for (let attempt = 0; ; attempt++) {
      const startedAt = Date.now();
      try {
        const outcome = await postDrain(onSent);
        logger.info({ outcome }, "[Generation drain] Drain request finished");
        // Stopped at its intake limit, or by a shutdown (a deploy), with jobs possibly left: the next drain takes them.
        if (outcome.stoppedBy === "limit" || outcome.stoppedBy === "shutdown") again = true;
        return;
      } catch (err) {
        if (Date.now() - startedAt >= QUICK_FAILURE_MS) {
          logger.warn(
            { err },
            "[Generation drain] Drain request ended without an answer, asking again"
          );
          again = true;
          return;
        }
        const delayMs = RETRY_DELAYS_MS[attempt];
        if (!(err instanceof DrainRefusedError) && delayMs !== undefined) {
          logger.warn(
            { err, attempt: attempt + 1 },
            "[Generation drain] Drain request failed, trying again"
          );
          await sleep(delayMs);
          continue;
        }
        if (!(err instanceof DrainRefusedError)) {
          // Not refused, only unreachable for now: running the queue here would make pages without CPU. The next
          // queued page or the next sweep (every 5 minutes) asks again.
          logger.error(
            { err },
            "[Generation drain] No drain could be reached; the next queued page or sweep asks again"
          );
          return;
        }
        logger.error(
          { err },
          "[Generation drain] Drain refused, running the queue in this process for a short while"
        );
        // Released first: a page queued meanwhile, or the next sweep, sends a real drain request.
        released = true;
        inFlight--;
        again = false;
        onSent();
        await drainHere();
        return;
      }
    }
  } catch (err) {
    logger.error(
      { err },
      "[Generation drain] Running the queue in this process failed"
    );
  } finally {
    onSent();
    if (!released) {
      inFlight--;
      if (again && inFlight === 0) void requestGenerationDrain();
    }
  }
}

/**
 * Starts a drain for the page jobs just queued. Resolves once the request has been written out (at most
 * SEND_WAIT_MS), never when the drain is over, and never rejects.
 */
export function requestGenerationDrain(): Promise<void> {
  if (!config.generationDrainOnly) return Promise.resolve();
  if (inFlight > 0 && Date.now() - newestSentAt < GENERATION_DRAIN_INTAKE_MS) {
    again = true;
    return Promise.resolve();
  }
  inFlight++;
  newestSentAt = Date.now();
  again = false;

  let markSent: () => void = () => undefined;
  const sent = new Promise<void>((resolve) => {
    markSent = resolve;
  });
  void sendDrainRequest(() => markSent());

  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SEND_WAIT_MS);
  });
  return Promise.race([sent, waited]).finally(() => clearTimeout(timer));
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
    // moves it back to the queue. Not waited for: the sweep request is open meanwhile.
    if (Object.values(counts).some((count) => count > 0)) {
      void requestGenerationDrain();
    }
  } catch (err) {
    logger.warn(
      { err },
      "[Generation drain] Could not read the queue for the sweep"
    );
  }
}

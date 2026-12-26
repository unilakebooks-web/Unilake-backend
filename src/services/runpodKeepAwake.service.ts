// Keeps the image generation endpoint from being scaled down, and tells the team when it was anyway.
// The image service lowers an endpoint's max workers to 2 after 7 days with no job and to 0 after 14, and leaves it
// there until someone raises it by hand: a quiet week would make pages slow, two quiet weeks would stop them. So once
// an India day, when no job was sent for KEEP_AWAKE_AFTER_DAYS, one tiny job is sent: it carries no workflow, so the
// worker answers it with an error at once (it shows as failed in the image service's console) and costs only the few
// seconds a worker takes to start. Once a day, from 10 am, the endpoint's max workers is also read and the team
// (TEAM_ALERT_EMAILS) is mailed when it is lower than RUNPOD_EXPECTED_MAX_WORKERS. Never changes the endpoint.
// Run by the scheduled sweeps, so it must never throw out of them.
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { TEAM_SUMMARY_HOUR } from "../config/teamMail.js";
import { istDayStart, istHour } from "../utils/reminderTime.js";
import { indiaDate } from "./teamMailCount.service.js";
import { notifyTeamRunpodWorkersLow } from "./teamMail.service.js";
import { claimDay, giveBackDay } from "./runpodBalance.service.js";
import { NOT_SENT_CODES } from "../jobs/workers/sd/runpodClient.js";

// Checked once a day, so the longest gap between two jobs is about a day more than this, two days when a send's
// outcome was unknown and it is sent again the next day: still inside the 7 days.
export const KEEP_AWAKE_AFTER_DAYS = 4;
export const KEEP_AWAKE_TIMEOUT_MS = 10_000;
// The tiny job may run this long before the image service ends it (it normally ends at once).
const KEEP_AWAKE_EXECUTION_TIMEOUT_MS = 30_000;

const PING_CHECKED_KEY = "runpod_awake_checked_on";
// When the last keep-awake job was sent, as an ISO time: it counts as a job like the pages do.
const PINGED_KEY = "runpod_awake_pinged_at";
const PING_WARNED_KEY = "runpod_awake_warned_on";
const WORKERS_CHECKED_KEY = "runpod_workers_checked_on";
const DAY_MS = 24 * 60 * 60 * 1000;

/** When a job was last sent to the endpoint: the newest page sent to it, or the last keep-awake job. Null for never. */
async function lastJobAt(): Promise<Date | null> {
  const [page, pinged] = await Promise.all([
    // Created before it was sent, so this is never later than the real send: at worst a keep-awake job goes a little early.
    prisma.pageVersion.findFirst({
      where: { comfyJobId: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    }),
    prisma.systemConfig.findUnique({
      where: { key: PINGED_KEY },
      select: { value: true },
    }),
  ]);
  const times = [
    page?.createdAt.getTime(),
    Date.parse(pinged?.value ?? ""),
  ].filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

/** The tiny job was certainly not queued: the request never left, or the image service refused it (4xx). */
export class KeepAwakeNotSentError extends Error {}

/**
 * Sends the tiny job and returns its id. Throws KeepAwakeNotSentError when it was certainly not queued, and any other
 * error (a timeout, a 5xx, an unreadable answer) when it may have been.
 */
export async function sendKeepAwakeJob(): Promise<string> {
  let res: Response;
  try {
    res = await fetch(
      `https://api.runpod.ai/v2/${config.runpod.endpointId}/run`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.runpod.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          input: { keepAwake: true },
          policy: { executionTimeout: KEEP_AWAKE_EXECUTION_TIMEOUT_MS },
        }),
        signal: AbortSignal.timeout(KEEP_AWAKE_TIMEOUT_MS),
      }
    );
  } catch (err) {
    const code = (err as { cause?: { code?: string } } | null)?.cause?.code;
    if (err instanceof TypeError && !!code && NOT_SENT_CODES.includes(code)) {
      throw new KeepAwakeNotSentError(`Keep-awake job not sent: ${code}`);
    }
    throw err;
  }
  if (res.status >= 400 && res.status < 500) {
    throw new KeepAwakeNotSentError(
      `Keep-awake job answered HTTP ${res.status}`
    );
  }
  if (!res.ok) throw new Error(`Keep-awake job answered HTTP ${res.status}`);
  const body = (await res.json()) as { id?: unknown };
  if (typeof body.id !== "string" || body.id === "") {
    throw new Error("Keep-awake job answered without a job id");
  }
  return body.id;
}

/**
 * The endpoint's max workers (GET, Bearer key with the serverless:read scope, answers { workers: { max } }).
 * Throws on any failure: a timeout, a refused key (401 or 403) or an answer of an unexpected shape.
 */
export async function readMaxWorkers(): Promise<number> {
  const res = await fetch(
    `https://api.runpod.io/v2/serverless/${config.runpod.endpointId}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${config.runpod.apiKey}` },
      signal: AbortSignal.timeout(KEEP_AWAKE_TIMEOUT_MS),
    }
  );
  if (!res.ok) throw new Error(`Endpoint read answered HTTP ${res.status}`);
  const body = (await res.json()) as { workers?: { max?: unknown } };
  const max = body.workers?.max;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 0) {
    throw new Error("Endpoint read answered without max workers");
  }
  return max;
}

/**
 * Once an India day: the tiny job, when no job was sent for KEEP_AWAKE_AFTER_DAYS. A job certainly not queued is tried
 * again by the next run (logged once a day); one that may have been queued is not sent again that day, so an outage of
 * the image service never makes it send a job every run, and tried again the next day if still nothing was sent.
 */
async function pingWhenQuiet(now: Date): Promise<number> {
  const today = indiaDate(istDayStart(now));
  if (!(await claimDay(PING_CHECKED_KEY, today))) return 0;
  let done = false;
  try {
    const last = await lastJobAt();
    if (
      last &&
      now.getTime() - last.getTime() < KEEP_AWAKE_AFTER_DAYS * DAY_MS
    ) {
      done = true;
      return 0;
    }
    let jobId: string;
    try {
      jobId = await sendKeepAwakeJob();
    } catch (err) {
      if (err instanceof KeepAwakeNotSentError) {
        if (await claimDay(PING_WARNED_KEY, today)) {
          logger.error(
            { err },
            "[Runpod keep awake] could not send the keep-awake job, trying again at the next run"
          );
        }
        return 0;
      }
      done = true;
      logger.warn(
        { err },
        "[Runpod keep awake] the keep-awake job may not have been queued, trying again tomorrow"
      );
      return 0;
    }
    done = true;
    logger.info(
      { jobId, lastJobAt: last?.toISOString() ?? null },
      "[Runpod keep awake] no job for days, sent a keep-awake job"
    );
    try {
      await prisma.systemConfig.upsert({
        where: { key: PINGED_KEY },
        create: { key: PINGED_KEY, value: now.toISOString() },
        update: { value: now.toISOString() },
      });
    } catch (err) {
      logger.warn(
        { err },
        "[Runpod keep awake] sent the keep-awake job but could not note it; tomorrow's check may send one more"
      );
    }
    return 1;
  } finally {
    if (!done) await giveBackDay(PING_CHECKED_KEY, today);
  }
}

/**
 * Once an India day, from 10 am (after the quiet hours): reads max workers and mails the team when it is lower than
 * expected. A failed read is logged once that day (the key may lack the scope) and not tried again until tomorrow; a
 * mail that found no room is tried again by the next run.
 */
async function checkMaxWorkers(now: Date): Promise<number> {
  if (
    (config.teamAlertEmails ?? []).length === 0 ||
    istHour(now) < TEAM_SUMMARY_HOUR
  ) {
    return 0;
  }
  const today = indiaDate(istDayStart(now));
  if (!(await claimDay(WORKERS_CHECKED_KEY, today))) return 0;
  let done = false;
  try {
    let max: number;
    try {
      max = await readMaxWorkers();
    } catch (err) {
      done = true;
      // An error, once a day, so an alert on errors shows that this check is not working.
      logger.error(
        { err },
        "[Runpod keep awake] could not read the endpoint's max workers"
      );
      return 0;
    }
    const expected = config.runpod.expectedMaxWorkers;
    if (max >= expected) {
      done = true;
      return 0;
    }
    logger.warn(
      { max, expected },
      "[Runpod keep awake] max workers is lower than expected"
    );
    const sent = await notifyTeamRunpodWorkersLow(max, expected, now);
    if (sent > 0) done = true;
    return sent;
  } finally {
    if (!done) await giveBackDay(WORKERS_CHECKED_KEY, today);
  }
}

/** The scheduled sweep. Returns how many jobs and mails went out. */
export async function keepRunpodAwake(now: Date = new Date()): Promise<number> {
  try {
    if (!config.runpod.apiKey || !config.runpod.endpointId) return 0;
    const sent = await pingWhenQuiet(now);
    return sent + (await checkMaxWorkers(now));
  } catch (err) {
    logger.warn({ err }, "[Runpod keep awake] the check failed");
    return 0;
  }
}

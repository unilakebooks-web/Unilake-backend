import type { Request, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { redisClient } from "../lib/redis.js";
import { logger } from "../lib/logger.js";
import { asyncHandler } from "../utils/asyncHandler.js";

// New file so other work on controllers cannot conflict.

// Each check gets one second: an uptime check that waits longer than that is already telling us something is wrong.
export const DEEP_HEALTH_CHECK_TIMEOUT_MS = 1_000;
// The last answer is reused for this long, so a flood of calls cannot become a flood of database and Redis commands.
export const DEEP_HEALTH_REUSE_MS = 5_000;

export type DeepHealthAnswer = { ok: boolean; failed: string[] };

function withinOneSecond(work: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("timed out")),
      DEEP_HEALTH_CHECK_TIMEOUT_MS
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const CHECKS: { name: string; run: () => Promise<unknown> }[] = [
  { name: "database", run: () => prisma.$queryRaw`SELECT 1` },
  { name: "redis", run: () => redisClient.ping() },
];

export async function checkDeepHealth(): Promise<DeepHealthAnswer> {
  const settled = await Promise.allSettled(
    CHECKS.map((check) => withinOneSecond(check.run()))
  );
  const failed: string[] = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") return;
    const name = CHECKS[i]?.name ?? "unknown";
    failed.push(name);
    // The reason stays in the log; the answer to the caller only names the check.
    logger.warn(
      { err: result.reason, check: name },
      "[Health] deep check failed"
    );
  });
  return { ok: failed.length === 0, failed };
}

let last: { at: number; answer: Promise<DeepHealthAnswer> } | null = null;

// Public and secret free: it says only whether the database and Redis answered, and if not which one did not.
// Not cached by anything shared (the public cache is opt-in per handler, and no-store tells browsers and proxies the same).
export const deepHealthHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const now = Date.now();
    if (!last || now - last.at >= DEEP_HEALTH_REUSE_MS) {
      last = { at: now, answer: checkDeepHealth() };
    }
    const answer = await last.answer;
    res.setHeader("Cache-Control", "no-store");
    if (answer.ok) {
      res.status(200).json({ ok: true });
      return;
    }
    res.status(503).json({ ok: false, failed: answer.failed });
  }
);

// Test hook only: forget the last answer.
export function resetDeepHealthForTest(): void {
  last = null;
}

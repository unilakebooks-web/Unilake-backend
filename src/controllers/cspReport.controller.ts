import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import { logger } from "../lib/logger.js";
import {
  CSP_REPORT_DAILY_CAP,
  CSP_REPORT_DAILY_WINDOW_SECONDS,
  CSP_REPORT_SAME_MAX_PER_HOUR,
  CSP_REPORT_SAME_WINDOW_SECONDS,
} from "../config/usageLimits.js";
import { summariseCspReports } from "../utils/cspReport.js";
import { hitLimit } from "../utils/usageLimiter.js";
import { asyncHandler } from "../utils/asyncHandler.js";

// Receives the browser's report that the website's content policy would have blocked something. The answer is
// always an empty 204, however useful the report was, so nobody can learn anything from it. One short warning
// line per report is written to the log (see summariseCspReports for what it holds); the rest is thrown away.
export const receiveCspReportHandler = asyncHandler(async (req: Request, res: Response) => {
  const reports = summariseCspReports(req.body, req.headers["user-agent"]);
  for (const report of reports) {
    const same = createHash("sha256")
      .update(`${report.directive}|${report.blockedHost}|${report.documentPath}`)
      .digest("hex")
      .slice(0, 24);
    const repeat = await hitLimit("cspReportSame", same, CSP_REPORT_SAME_MAX_PER_HOUR, CSP_REPORT_SAME_WINDOW_SECONDS);
    if (!repeat.allowed) continue;
    const day = await hitLimit("cspReportDay", "all", CSP_REPORT_DAILY_CAP, CSP_REPORT_DAILY_WINDOW_SECONDS);
    if (!day.allowed) break;
    logger.warn(report, "Content policy violation report");
  }
  res.status(204).end();
});

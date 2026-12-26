import { sweepExpiredSessions } from "./session.service.js";
import { sweepExpiredCoupons } from "./coupon.service.js";
import { sweepStuckPageVersions } from "../jobs/workers/stuckPageSweeper.js";
import { sweepSampleSessions } from "../jobs/workers/sampleSweeper.js";
import { sweepReminders } from "./reminder.service.js";
import { sweepBroadcasts } from "./broadcast.service.js";
import { sweepDataDeletion } from "./dataDeletion.service.js";
import { purgeStaffActivityLog } from "./staffActivityLog.service.js";
import { purgePaymentMessages } from "./paymentMessagePurge.service.js";
import { recheckErasedFolders, sweepDataErasure } from "./dataErasure.service.js";
import { sendDailyTeamSummary } from "./teamMail.service.js";
import { checkRunpodBalance } from "./runpodBalance.service.js";
import { keepRunpodAwake } from "./runpodKeepAwake.service.js";
import { sweepRefunds } from "./refund.service.js";
import { sweepExtraPaymentRefunds } from "./extraPayment.service.js";
import { sweepPaidPreviews } from "./paidPreviewSweep.service.js";
import { sweepPreviewRefunds } from "./paidPreviewRefund.service.js";
import { sweepPaymentRecovery } from "./paymentRecovery.service.js";
import { withSweepLock } from "../utils/sweepLock.js";
import { requestGenerationDrainIfQueued } from "../jobs/generationDrainTrigger.js";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";

/**
 * Runs the background sweeps once, on demand, from an outside timer
 * (Cloud Scheduler). In production the service scales to zero and its CPU is
 * limited outside requests, so the setInterval timers in jobs/workers/index.ts
 * only fire while someone happens to be using the site. These sweeps are safe to
 * run twice or on two instances at once (guarded updateMany, see the comment in
 * jobs/workers/index.ts), so the timers stay as they are.
 */

export type SweepResult = {
  name: string;
  count: number | null;
  ms: number;
  error: string | null;
  // Set when another instance was running this sweep, so this one did nothing (count is 0 then).
  skipped?: boolean;
};

const SWEEPS: { name: string; run: () => Promise<number> }[] = [
  { name: "expired sessions", run: sweepExpiredSessions },
  { name: "stuck pages", run: sweepStuckPageVersions },
  { name: "expired coupons", run: sweepExpiredCoupons },
  { name: "sample books", run: sweepSampleSessions },
  // First of the money sweeps: a payment Razorpay holds that we never recorded (and the steps after it) is settled before refunds are looked at.
  { name: "payment recovery", run: () => sweepPaymentRecovery() },
  // Money owed to customers: sends refunds that got no clear answer and checks unpaid ones.
  { name: "refunds", run: () => sweepRefunds() },
  { name: "replaced payment refunds", run: () => sweepExtraPaymentRefunds() },
  { name: "paid preview refunds", run: () => sweepPreviewRefunds() },
  // Lapses credits, sends their invoices and reminders, and finishes what a failure left undone.
  { name: "paid previews", run: () => sweepPaidPreviews() },
  // Before the email sweeps on purpose: it carries a privacy promise and must never wait behind them. It has its own
  // 30 second budget and throws only when something changed for the worse (a pause, a failed item, a stopped run).
  { name: "data deletion", run: sweepDataDeletion },
  { name: "staff activity log", run: () => purgeStaffActivityLog() },
  { name: "payment messages", run: () => purgePaymentMessages() },
  // Before the other email sweeps on purpose: its few mails are counted in the day's budget they share.
  { name: "team summary", run: () => sendDailyTeamSummary() },
  // Right after the summary on purpose: its one mail shares the same team limits. Reads once a day and never throws.
  { name: "runpod balance", run: () => checkRunpodBalance() },
  // Keeps the image service from lowering the endpoint's max workers after a quiet week. Never throws.
  { name: "runpod keep awake", run: () => keepRunpodAwake() },
  // After the quick sweeps on purpose: it and the broadcast sweep can take the longest, and the others must never wait for them.
  { name: "reminder emails", run: sweepReminders },
  // After the reminders on purpose: they claim the day's budget first, a broadcast takes what is left.
  { name: "broadcast emails", run: sweepBroadcasts },
  // Last on purpose: it can take long, and it has 30 days to finish. Off unless switched on: until then an erasure runs only when an admin runs it.
  {
    name: "data erasure",
    run: async () => {
      // Always: an erasure run by an admin needs its folders emptied once more too.
      await recheckErasedFolders();
      return config.dataErasureAutoRunEnabled ? sweepDataErasure() : 0;
    },
  },
];

// One run at a time per instance: a second call while one is running is a no-op. Across instances each sweep
// takes a short Redis lock (see sweepLock.ts), which the timers in jobs/workers/index.ts share.
let running = false;

// A sweep that never answers (Redis or the database unreachable) must not keep "running" set for ever: after
// this long it is reported as timed out and the next call may start. The hung call itself cannot be cancelled.
export const SWEEP_TIMEOUT_MS = 120_000;

function withTimeout(work: Promise<number | null>): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), SWEEP_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export async function runScheduledSweeps(): Promise<{
  skipped: boolean;
  results: SweepResult[];
}> {
  if (running) {
    logger.warn(
      "[Scheduled sweeps] a run is still in progress, this call did nothing"
    );
    return { skipped: true, results: [] };
  }
  running = true;
  // Page jobs that no drain request is running (one never arrived, or was cut off) get one now, before the sweeps.
  void requestGenerationDrainIfQueued();
  try {
    const results: SweepResult[] = [];
    for (const sweep of SWEEPS) {
      const startedAt = Date.now();
      try {
        const count = await withTimeout(
          withSweepLock(sweep.name, sweep.run)
        );
        if (count === null) {
          logger.info(
            { sweep: sweep.name },
            "[Scheduled sweeps] skipped, another instance is running it"
          );
          results.push({
            name: sweep.name,
            count: 0,
            ms: Date.now() - startedAt,
            error: null,
            skipped: true,
          });
          continue;
        }
        results.push({
          name: sweep.name,
          count,
          ms: Date.now() - startedAt,
          error: null,
        });
      } catch (err) {
        // One failing sweep must not stop the others.
        logger.error({ err }, `[Scheduled sweeps] ${sweep.name} failed`);
        results.push({
          name: sweep.name,
          count: null,
          ms: Date.now() - startedAt,
          // Detail stays in the log; the response only says what kind of failure it was.
          error:
            err instanceof Error && err.message === "timed out"
              ? "timed out"
              : "failed",
        });
      }
    }
    logger.info({ results }, "[Scheduled sweeps] run finished");
    return { skipped: false, results };
  } finally {
    running = false;
  }
}

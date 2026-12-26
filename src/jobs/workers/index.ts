import { logger } from "../../lib/logger.js";
import { config } from "../../config/env.js";
import { logRedisProblem } from "../../lib/redisLog.js";
// import { hdWorker } from "./hdWorker.js";
import { pdfWorker } from "./pdfWorker.js";
import { shiprocketWorker } from "./shiprocketWorker.js";
import { generationWorker } from "./generationWorker.js";
import { closeGenerationDrain } from "./generationDrain.js";
import { requestGenerationDrainIfQueued } from "../generationDrainTrigger.js";
import { sweepExpiredSessions } from "../../services/session.service.js";
import { sweepStuckPageVersions } from "./stuckPageSweeper.js";
import { sweepExpiredCoupons } from "../../services/coupon.service.js";
import { sweepSampleSessions } from "./sampleSweeper.js";
import { withSweepLock } from "../../utils/sweepLock.js";

// Hourly expiry sweep - audit 11.1.
const EXPIRY_SWEEP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

// Stuck-page sweep. First run shortly after boot - a restart is exactly when
// stuck pages appear - but late enough for Redis and the DB to connect.
const STUCK_PAGE_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const STUCK_PAGE_FIRST_SWEEP_MS = 60 * 1000; // 1 minute
// Switches off coupons whose end date has passed. Checkout checks the date itself,
// so this only keeps the admin list honest. Coupons end at the end of a day, so a
// check every few hours is enough: an expired coupon is switched off within 4 hours.
const COUPON_EXPIRY_SWEEP_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const COUPON_EXPIRY_FIRST_SWEEP_MS = 60 * 1000; // 1 minute after boot
// Deletes the files and rows of admin sample books once they are over (see sampleSweeper.ts).
const SAMPLE_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
/**
 * Initializes all background workers. Returns the function that stops them gracefully; server.ts calls it
 * as one step of the shutdown, so active jobs aren't brutally cut off during server restarts.
 */
export const initJobs = () => {
  logger.info("Initializing background job workers...");

  // Instantiate/activate the workers by referencing them
  const workers = [generationWorker, pdfWorker, shiprocketWorker];

  // A worker with no "error" listener prints every connection error to the console, three connections over.
  for (const worker of workers) {
    worker.on("error", (err) => logRedisProblem(err, `worker ${worker.name}`));
  }

  // In drain mode the page worker is made but not started (see generationWorker.ts).
  const listening = config.generationDrainOnly ? `${workers.length - 1} of ${workers.length}` : `All ${workers.length}`;
  logger.info(`${listening} workers are actively listening to their respective queues.`);
  if (config.generationDrainOnly) {
    logger.info("Drain mode: page jobs run only inside drain requests, the page worker is not started");
    // Pages left queued by the version this one replaces get a drain now, not at the next sweep.
    void requestGenerationDrainIfQueued();
  }

  // First run fires after the interval, not on boot. Overlapping runs across instances are safe (updateMany no-ops duplicates), and each sweep also takes a Redis lock
  // with the name used in scheduledSweeps.service.ts so that one instance runs it at a time.
  const expirySweepTimer = setInterval(() => {
    withSweepLock("expired sessions", sweepExpiredSessions).catch((err) => {
      logger.error({ err }, "[Expiry Sweeper] Sweep failed");
    });
  }, EXPIRY_SWEEP_INTERVAL_MS);

  logger.info(
    { intervalMinutes: EXPIRY_SWEEP_INTERVAL_MS / 60000 },
    "Expiry sweeper scheduled"
  );

  const runStuckPageSweep = () => {
    withSweepLock("stuck pages", sweepStuckPageVersions).catch((err) => {
      logger.error({ err }, "[Stuck Page Sweeper] Sweep failed");
    });
  };

  const stuckPageFirstSweepTimer = setTimeout(
    runStuckPageSweep,
    STUCK_PAGE_FIRST_SWEEP_MS
  );
  const stuckPageSweepTimer = setInterval(
    runStuckPageSweep,
    STUCK_PAGE_SWEEP_INTERVAL_MS
  );

  logger.info(
    { intervalMinutes: STUCK_PAGE_SWEEP_INTERVAL_MS / 60000 },
    "Stuck page sweeper scheduled"
  );

  const runCouponExpirySweep = () => {
    withSweepLock("expired coupons", sweepExpiredCoupons).catch((err) => {
      logger.error({ err }, "[Coupon Expiry Sweeper] Sweep failed");
    });
  };

  const couponExpiryFirstSweepTimer = setTimeout(
    runCouponExpirySweep,
    COUPON_EXPIRY_FIRST_SWEEP_MS
  );
  const couponExpirySweepTimer = setInterval(
    runCouponExpirySweep,
    COUPON_EXPIRY_SWEEP_INTERVAL_MS
  );

  logger.info(
    { intervalMinutes: COUPON_EXPIRY_SWEEP_INTERVAL_MS / 60000 },
    "Coupon expiry sweeper scheduled"
  );

  const sampleSweepTimer = setInterval(() => {
    withSweepLock("sample books", sweepSampleSessions).catch((err) => {
      logger.error({ err }, "[Sample Sweeper] Sweep failed");
    });
  }, SAMPLE_SWEEP_INTERVAL_MS);

  logger.info(
    { intervalMinutes: SAMPLE_SWEEP_INTERVAL_MS / 60000 },
    "Sample sweeper scheduled"
  );

  const closeJobs = async () => {
    logger.info("Closing background workers gracefully...");

    // Stop the sweepers first so they don't fire during shutdown.
    clearInterval(expirySweepTimer);
    clearTimeout(stuckPageFirstSweepTimer);
    clearInterval(stuckPageSweepTimer);
    clearTimeout(couponExpiryFirstSweepTimer);
    clearInterval(couponExpirySweepTimer);
    clearInterval(sampleSweepTimer);
    
    // Close all workers in parallel
    await Promise.all([...workers.map(worker => worker.close()), closeGenerationDrain()]);
    
    logger.info("All background workers closed cleanly.");
  };

  return closeJobs;
};
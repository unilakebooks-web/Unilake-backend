import { prisma } from "../lib/prisma.js";
import { razorpay } from "../lib/razorpay.js";
import { redisClient } from "../lib/redis.js";
import { logger } from "../lib/logger.js";
import { pdfCompilationQueue } from "../jobs/queues.js";
import { withinLimit } from "../utils/queueWait.js";
import { paymentMadeAt, paymentMatchesOrder } from "../utils/paymentMatch.js";
import { emitSessionPaidReady } from "../websocket/event.js";
import { notifyBookReady } from "./notification.service.js";
import { maybeMarkPaidReady } from "./session.service.js";
import { applyCapturedPayment } from "./webhook.service.js";
import { withRazorpayTimeout } from "./paymentConfirmation.service.js";
import { applyCapturedAtRazorpay } from "./paidPreview.service.js";
import {
  PAID_NOT_STARTED_MINUTES,
  PRINT_STALLED_MINUTES,
} from "../config/orderAttention.js";
import {
  CANDIDATES_PER_STEP,
  GENERATING_CHECK_AFTER_MINUTES,
  MAX_LOOKUP_FAILURES,
  MAX_LOOKUPS_PER_RUN,
  MAX_REPAIRS_PER_STEP,
  REPAIR_RECHECK_MS,
  RUN_BUDGET_MS,
  UNPAID_CHECK_AFTER_MINUTES,
  UNPAID_CHECK_UNTIL_DAYS,
  unpaidRecheckMs,
} from "../config/paymentRecovery.js";

/**
 * Finishes what a payment left half done, when nobody is there to do it. The customer's own page
 * (paymentConfirmation.service.ts) and the webhook both do this, but only while the customer keeps the
 * page open and while Razorpay still retries; this sweep is the third, unattended way.
 *
 * Every step ends in code that is already safe to run twice and alongside the webhook (applyCapturedPayment,
 * maybeMarkPaidReady, a queue add with a fixed job id), so a late or doubled run changes nothing twice.
 * Razorpay is only ever read here. It moves no money itself; the one place money can go back is inside
 * the existing payment code (a payment on a replaced Razorpay order, a paid preview that bought nothing),
 * exactly as when the webhook applies the same payment.
 *
 * Steps (each one fails alone and is retried by the next run):
 *  1. unpaid orders (and preview purchases) that Razorpay says were paid: apply the payment,
 *  2. paid orders whose book was never queued: run the paid steps again,
 *  3. books being made whose pages all finished but were never marked ready,
 *  4. orders sent to print whose print job was never queued.
 *
 * Returns how many orders or purchases were moved on.
 */

/** Which Redis key marks an item as looked at lately. */
const markerKey = (kind: string, id: string) => `payment-recovery:${kind}:${id}`;

/**
 * True when this run may work on the item: nobody did within `ttlMs`. This is what spreads the work over
 * the items (the oldest are not asked about every 5 minutes for ever) and keeps two instances apart.
 * Redis trouble throws, so the step stops and the next run tries again; the wait is bounded.
 */
async function claim(kind: string, id: string, ttlMs: number): Promise<boolean> {
  const set = await withinLimit(
    redisClient.set(markerKey(kind, id), "1", "PX", ttlMs, "NX")
  );
  return set === "OK";
}

/**
 * Takes the marker back after a failed attempt, so the next run (5 minutes later) tries again instead of
 * waiting out the full recheck time. Never throws: if Redis is down the marker simply runs out.
 */
async function release(kind: string, id: string): Promise<void> {
  await withinLimit(redisClient.del(markerKey(kind, id))).catch(() => undefined);
}

type Counts = {
  unpaidChecked: number;
  unpaidRecovered: number;
  unpaidMismatched: number;
  previewsRecovered: number;
  paidRerun: number;
  readyMarked: number;
  readyFailed: number;
  printQueued: number;
  razorpayFailures: number;
  stepsFailed: number;
};

/** Step 1: unpaid orders and preview purchases that Razorpay holds a captured payment for. */
async function recoverUnpaid(now: Date, deadline: number, counts: Counts) {
  const from = new Date(now.getTime() - UNPAID_CHECK_UNTIL_DAYS * 24 * 3_600_000);
  const to = new Date(now.getTime() - UNPAID_CHECK_AFTER_MINUTES * 60_000);
  let lookups = 0;
  let failuresInARow = 0;
  const stop = () =>
    lookups >= MAX_LOOKUPS_PER_RUN ||
    failuresInARow >= MAX_LOOKUP_FAILURES ||
    Date.now() > deadline;

  const orders = await prisma.order.findMany({
    where: {
      status: "CREATED",
      cancelRequestedAt: null,
      razorpayOrderId: { not: null },
      createdAt: { gt: from, lt: to },
      orderSession: { isSample: false },
    },
    include: { orderSession: true },
    orderBy: { createdAt: "desc" },
    take: CANDIDATES_PER_STEP,
  });
  for (const order of orders) {
    if (stop()) return;
    const razorpayOrderId = order.razorpayOrderId!;
    const ttl = unpaidRecheckMs(now.getTime() - order.createdAt.getTime());
    let claimed = false;
    try {
      if (!(await claim("order", order.id, ttl))) continue;
      claimed = true;
      lookups += 1;
      const result = await withRazorpayTimeout(
        razorpay.orders.fetchPayments(razorpayOrderId)
      );
      failuresInARow = 0;
      counts.unpaidChecked += 1;
      const captured = (result.items ?? []).filter(
        (p) => p.status === "captured" && p.order_id === razorpayOrderId
      );
      const payment = captured.find((p) => paymentMatchesOrder(p, order));
      if (!payment) {
        // Money is there but it is not this order's amount: never applied, an admin looks at it.
        if (captured.length > 0) {
          counts.unpaidMismatched += 1;
          logger.warn(
            { orderId: order.id, razorpayPaymentId: captured[0]?.id },
            "Payment recovery found a captured payment that does not match the Order's amount, currency or refund state, not applied, admin follow-up needed"
          );
        }
        continue;
      }
      await applyCapturedPayment(
        order,
        razorpayOrderId,
        payment.id,
        null,
        paymentMadeAt(payment)
      );
      const after = await prisma.order.findUnique({
        where: { id: order.id },
        select: { status: true },
      });
      if (after && after.status !== "CREATED") counts.unpaidRecovered += 1;
    } catch (err) {
      if (claimed) {
        failuresInARow += 1;
        counts.razorpayFailures += 1;
        await release("order", order.id);
      }
      logger.error({ err, orderId: order.id }, "Payment recovery could not check an unpaid order");
    }
  }

  const previews = await prisma.paidPreview.findMany({
    where: { status: "PENDING", createdAt: { gt: from, lt: to } },
    orderBy: { createdAt: "desc" },
    take: CANDIDATES_PER_STEP,
  });
  for (const preview of previews) {
    if (stop()) return;
    const ttl = unpaidRecheckMs(now.getTime() - preview.createdAt.getTime());
    let claimed = false;
    try {
      if (!(await claim("preview", preview.id, ttl))) continue;
      claimed = true;
      lookups += 1;
      await applyCapturedAtRazorpay(preview);
      failuresInARow = 0;
      const after = await prisma.paidPreview.findUnique({
        where: { id: preview.id },
        select: { status: true },
      });
      if (after && after.status !== "PENDING") counts.previewsRecovered += 1;
    } catch (err) {
      if (claimed) {
        failuresInARow += 1;
        counts.razorpayFailures += 1;
        await release("preview", preview.id);
      }
      logger.error({ err, paidPreviewId: preview.id }, "Payment recovery could not check a preview purchase");
    }
  }
}

/** Step 2: paid orders whose paid pages were never queued (the queue or Redis failed at payment time). */
async function rerunPaidNotStarted(now: Date, deadline: number, counts: Counts) {
  const orders = await prisma.order.findMany({
    where: {
      status: "PAID",
      cancelRequestedAt: null,
      paidAfterDeletionAt: null,
      razorpayOrderId: { not: null },
      razorpayPaymentId: { not: null },
      updatedAt: { lt: new Date(now.getTime() - PAID_NOT_STARTED_MINUTES * 60_000) },
      orderSession: {
        isSample: false,
        status: { in: ["PAID", "AWAITING_PAYMENT"] },
      },
    },
    include: { orderSession: true },
    orderBy: { updatedAt: "asc" },
    take: CANDIDATES_PER_STEP,
  });
  let worked = 0;
  for (const order of orders) {
    if (worked >= MAX_REPAIRS_PER_STEP || Date.now() > deadline) return;
    let claimed = false;
    try {
      if (!(await claim("rerun", order.id, REPAIR_RECHECK_MS))) continue;
      claimed = true;
      worked += 1;
      // Already PAID: nothing is flipped, credited or numbered again, so no payment time is needed.
      await applyCapturedPayment(
        order,
        order.razorpayOrderId!,
        order.razorpayPaymentId!,
        null
      );
      const after = await prisma.orderSession.findUnique({
        where: { id: order.orderSessionId },
        select: { status: true },
      });
      if (after && after.status !== "PAID" && after.status !== "AWAITING_PAYMENT") {
        counts.paidRerun += 1;
      }
    } catch (err) {
      if (claimed) await release("rerun", order.id);
      logger.error({ err, orderId: order.id }, "Payment recovery could not run a paid order's steps again");
    }
  }
}

/** Step 3: every paid page finished, but the process stopped before the book was marked ready. */
async function markFinishedBooks(now: Date, deadline: number, counts: Counts) {
  const sessions = await prisma.orderSession.findMany({
    where: {
      status: "GENERATING_PAID",
      isSample: false,
      updatedAt: { lt: new Date(now.getTime() - GENERATING_CHECK_AFTER_MINUTES * 60_000) },
      // A book made again after a photo change keeps its order at GENERATED (it was ready before).
      OR: [
        { order: { is: { status: "PAID", cancelRequestedAt: null } } },
        { photoChangesUsed: { gt: 0 }, order: { is: { status: "GENERATED", cancelRequestedAt: null } } },
      ],
    },
    select: { id: true },
    orderBy: { updatedAt: "asc" },
    take: CANDIDATES_PER_STEP,
  });
  let worked = 0;
  for (const { id } of sessions) {
    if (worked >= MAX_REPAIRS_PER_STEP || Date.now() > deadline) return;
    let claimed = false;
    try {
      if (!(await claim("ready", id, REPAIR_RECHECK_MS))) continue;
      claimed = true;
      worked += 1;
      // A no-op while any page is still being made, exactly as the worker calls it.
      const result = await maybeMarkPaidReady(id);
      if (result === "ready") {
        counts.readyMarked += 1;
        emitSessionPaidReady(id);
        notifyBookReady(id).catch((err) => {
          logger.error({ err, sessionId: id }, "notifyBookReady failed (swallowed)");
        });
      } else if (result === "failed") {
        counts.readyFailed += 1;
      }
    } catch (err) {
      if (claimed) await release("ready", id);
      logger.error({ err, sessionId: id }, "Payment recovery could not check a finished book");
    }
  }
}

/** Step 4: sent to print, but no print job exists in the queue (the add failed and the customer never pressed again). */
async function queueMissingPrintJobs(now: Date, deadline: number, counts: Counts) {
  const sessions = await prisma.orderSession.findMany({
    where: {
      status: "CONFIRMED",
      isSample: false,
      filesDeletedAt: null,
      updatedAt: { lt: new Date(now.getTime() - PRINT_STALLED_MINUTES * 60_000) },
      order: { is: { status: "CONFIRMED", cancelRequestedAt: null } },
    },
    select: { id: true },
    orderBy: { updatedAt: "asc" },
    take: CANDIDATES_PER_STEP,
  });
  let worked = 0;
  for (const { id } of sessions) {
    if (worked >= MAX_REPAIRS_PER_STEP || Date.now() > deadline) return;
    let claimed = false;
    try {
      if (!(await claim("print", id, REPAIR_RECHECK_MS))) continue;
      claimed = true;
      worked += 1;
      // Any job at all (waiting, running, done or failed) is left to the queue and to the admin's retry button:
      // only a job that does not exist is added, with the id sendToPrint uses.
      if (await withinLimit(pdfCompilationQueue.getJob(id))) continue;
      await withinLimit(
        pdfCompilationQueue.add("compile-pdf", { orderSessionId: id }, { jobId: id })
      );
      counts.printQueued += 1;
    } catch (err) {
      if (claimed) await release("print", id);
      logger.error({ err, sessionId: id }, "Payment recovery could not queue a print file");
    }
  }
}

export async function sweepPaymentRecovery(now = new Date()): Promise<number> {
  const deadline = Date.now() + RUN_BUDGET_MS;
  const counts: Counts = {
    unpaidChecked: 0,
    unpaidRecovered: 0,
    unpaidMismatched: 0,
    previewsRecovered: 0,
    paidRerun: 0,
    readyMarked: 0,
    readyFailed: 0,
    printQueued: 0,
    razorpayFailures: 0,
    stepsFailed: 0,
  };
  const steps = [recoverUnpaid, rerunPaidNotStarted, markFinishedBooks, queueMissingPrintJobs];
  for (const step of steps) {
    try {
      await step(now, deadline, counts);
    } catch (err) {
      counts.stepsFailed += 1;
      logger.error({ err, step: step.name }, "Payment recovery step failed");
    }
  }
  const recovered =
    counts.unpaidRecovered +
    counts.previewsRecovered +
    counts.paidRerun +
    counts.readyMarked +
    counts.printQueued;
  logger.info({ recovered, ...counts }, "[Payment recovery] run finished");
  return recovered;
}

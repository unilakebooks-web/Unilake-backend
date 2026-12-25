import { prisma } from "../lib/prisma.js";
import { razorpay, toSmallestUnit } from "../lib/razorpay.js";
import { logger } from "../lib/logger.js";
import { ConflictError, NotFoundError } from "../utils/errors.js";
import { SAMPLE_REFUSAL_MESSAGE } from "../config/sample.js";
import type { Order, OrderSessionStatus } from "../generated/prisma/client.js";
import { REVENUE_STATUSES } from "../config/stats.js";
import { applyCapturedPayment } from "./webhook.service.js";
import { refundReplacedPayment } from "./extraPayment.service.js";
import { paymentMadeAt } from "../utils/paymentMatch.js";
import {
  claimShared,
  holdShared,
  isHeldShared,
  releaseShared,
} from "../utils/sharedThrottle.js";

/**
 * Lets the customer's own page ask "was my payment received?", so an order is
 * marked paid even when Razorpay's webhook never arrives (it did not in
 * production: no webhook was set up, BUG-029). The webhook stays the main path;
 * both end in applyCapturedPayment, which is safe to run twice.
 *
 * Nothing the browser sends is trusted: the server asks Razorpay for the
 * payments of the order's own Razorpay order and applies only a captured,
 * unrefunded payment whose order, currency and amount match the Order row.
 */

/** A repeat call for the same session inside this time answers without asking Razorpay. */
const MIN_INTERVAL_MS = 3_000;
/** Longest wait for Razorpay; the customer's page simply asks again. */
const RAZORPAY_TIMEOUT_MS = 8_000;
/**
 * A PAID order whose session is still PAID or AWAITING_PAYMENT is re-run only when it has been that way
 * this long: before that, the webhook or another confirmation is probably still queueing its pages.
 */
const RERUN_AFTER_MS = 60_000;
/** Replaced Razorpay orders looked at per check (the most recent ones). */
const MAX_SUPERSEDED_LOOKUPS = 3;
/** The replaced Razorpay orders of a session are looked at again after this long. */
const SUPERSEDED_RECHECK_MS = 30_000;
/** Razorpay lookups running at once from this endpoint. */
const MAX_LOOKUPS_AT_ONCE = 5;
/** The throttle map is cleaned of entries older than PRUNE_AFTER_MS once it holds more than PRUNE_ABOVE sessions. */
const PRUNE_ABOVE = 1_000;
const PRUNE_AFTER_MS = 60_000;

// Each map answers for this process alone: Cloud Run may run several instances. The same cooldowns are also held in
// Redis, so they hold across instances; the maps are what applies when Redis is not ready or does not answer.
const lastCheck = new Map<string, number>();
// When each session's replaced Razorpay orders were last looked at.
const supersededCheckedAt = new Map<string, number>();
// Alerts already logged in this process (a key per kind and session: "mismatch:" and "superseded:"): each is logged once, not on every poll of a customer waiting for 90 seconds.
// Emptied when it grows past PRUNE_ABOVE, so an alert may then be logged again.
const alertsLogged = new Set<string>();
let lookupsRunning = 0;

export interface PaymentConfirmationResult {
  status: OrderSessionStatus;
  /** True once the order is paid (by this call or earlier). */
  confirmed: boolean;
}

/** Exported for the tests. (Not the private `withTimeout` of scheduledSweeps.service.ts: that one has another signature.) */
export function withRazorpayTimeout<T>(
  work: Promise<T>,
  limitMs = RAZORPAY_TIMEOUT_MS
): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Razorpay did not answer in time")),
      limitMs
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const checkKey = (sessionId: string) => `payment-check:${sessionId}`;
const supersededKey = (sessionId: string) =>
  `payment-superseded:${sessionId}`;

/** Logs an alert once per key in this process (the set is emptied when it grows past PRUNE_ABOVE). */
function logOnce(key: string, log: () => void): void {
  if (alertsLogged.has(key)) return;
  if (alertsLogged.size > PRUNE_ABOVE) alertsLogged.clear();
  alertsLogged.add(key);
  log();
}

/**
 * True when this session was checked less than MIN_INTERVAL_MS ago. Otherwise records now as the
 * last check. Called before the first await of a check, so two calls arriving together cannot
 * both reach Razorpay.
 */
async function isThrottled(sessionId: string): Promise<boolean> {
  const now = Date.now();
  const last = lastCheck.get(sessionId);
  if (last !== undefined && now - last < MIN_INTERVAL_MS) return true;
  lastCheck.set(sessionId, now);
  if (lastCheck.size > PRUNE_ABOVE) {
    for (const [id, at] of lastCheck) {
      if (now - at > PRUNE_AFTER_MS) lastCheck.delete(id);
    }
  }
  // The local note above is made before this wait, so two calls arriving together here still cannot both pass.
  return (await claimShared(checkKey(sessionId), MIN_INTERVAL_MS)) === false;
}

/**
 * A payment on an earlier Razorpay order of this Order (the customer changed the coupon) is never
 * applied: it is sent back, as the webhook does. Looked at again only after a while, so the
 * customer's polling does not ask Razorpay every time.
 */
async function refundSupersededPayments(
  sessionId: string,
  order: Pick<Order, "id" | "razorpayOrderId" | "supersededRazorpayOrderIds">
): Promise<void> {
  const last = supersededCheckedAt.get(sessionId);
  if (last !== undefined && Date.now() - last < SUPERSEDED_RECHECK_MS) return;
  if ((await isHeldShared(supersededKey(sessionId))) === true) return;
  // The latest few only: each lookup can wait up to the Razorpay limit.
  for (const oldId of order.supersededRazorpayOrderIds.slice(
    -MAX_SUPERSEDED_LOOKUPS
  )) {
    const old = await withRazorpayTimeout(razorpay.orders.fetchPayments(oldId));
    const paidOld = (old.items ?? []).filter(
      (p) => p.status === "captured" && p.order_id === oldId
    );
    for (const payment of paidOld) {
      logOnce(`superseded:${sessionId}`, () =>
        logger.warn(
          {
            razorpayOrderId: oldId,
            razorpayPaymentId: payment.id,
            orderId: order.id,
            currentRazorpayOrderId: order.razorpayOrderId,
          },
          "Captured payment found on a SUPERSEDED Razorpay order, the customer paid an earlier amount"
        )
      );
      await refundReplacedPayment({
        orderId: order.id,
        razorpayOrderId: oldId,
        razorpayPaymentId: payment.id,
        amount: payment.amount,
        currency: payment.currency,
      });
    }
  }
  // Marked only now, after every lookup succeeded (a failed one is tried again next time).
  if (supersededCheckedAt.size > PRUNE_ABOVE) supersededCheckedAt.clear();
  supersededCheckedAt.set(sessionId, Date.now());
  holdShared(supersededKey(sessionId), SUPERSEDED_RECHECK_MS);
}

export async function confirmPaymentWithRazorpay(
  sessionId: string
): Promise<PaymentConfirmationResult> {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    include: { order: true },
  });

  if (!session) {
    throw new NotFoundError("Session not found");
  }

  if (session.isSample) {
    throw new ConflictError(SAMPLE_REFUSAL_MESSAGE);
  }

  const { order, ...orderSession } = session;

  // No order yet: nothing was started, nothing to confirm.
  if (!order) {
    return { status: session.status, confirmed: false };
  }

  // An order that is PAID while its session is still PAID or AWAITING_PAYMENT
  // had its payment recorded but not its pages queued (the queue failed). The
  // webhook retries that case; here it is run again too.
  const needsRerun =
    order.status === "PAID" &&
    // Paid after the files were deleted (feature 6): no book can be made, so there is nothing to run again.
    !order.paidAfterDeletionAt &&
    (session.status === "PAID" || session.status === "AWAITING_PAYMENT") &&
    Date.now() - order.updatedAt.getTime() > RERUN_AFTER_MS;

  // What is known without asking anyone: paid (or further along) is confirmed, a cancelled order is not.
  const known: PaymentConfirmationResult = {
    status: session.status,
    confirmed: REVENUE_STATUSES.includes(order.status),
  };

  if (order.status !== "CREATED" && !needsRerun) return known;

  if (await isThrottled(sessionId)) return known;

  // The state after the work, read again: "confirmed" is what the database says, not what this call hoped for.
  const latest = async (): Promise<PaymentConfirmationResult> => {
    const now = await prisma.orderSession.findUnique({
      where: { id: sessionId },
      select: { status: true, order: { select: { status: true } } },
    });
    return {
      status: now?.status ?? session.status,
      confirmed: REVENUE_STATUSES.includes(now?.order?.status ?? order.status),
    };
  };

  try {
    if (needsRerun) {
      if (!order.razorpayOrderId || !order.razorpayPaymentId) {
        logger.error(
          { sessionId, orderId: order.id },
          "Paid order has no Razorpay order or payment id, cannot run its paid steps again"
        );
        return { status: session.status, confirmed: true };
      }
      // Already PAID: nothing is flipped, credited or numbered again, so no payment time is needed.
      await applyCapturedPayment(
        { ...order, orderSession },
        order.razorpayOrderId,
        order.razorpayPaymentId,
        null
      );
      return await latest();
    }

    // order.status is CREATED from here on. No transaction is open while Razorpay is asked.
    if (!order.razorpayOrderId) {
      logger.error(
        { sessionId, orderId: order.id },
        "Order has no razorpayOrderId, cannot confirm its payment"
      );
      return { status: session.status, confirmed: false };
    }
    if (lookupsRunning >= MAX_LOOKUPS_AT_ONCE) {
      // No lookup was made, so the customer's next check must not be held back by the throttle.
      lastCheck.delete(sessionId);
      releaseShared(checkKey(sessionId));
      return { status: session.status, confirmed: false };
    }

    const expectedAmount = toSmallestUnit(
      order.amount.toNumber(),
      order.currency
    );
    const capturedOn = async (razorpayOrderId: string) => {
      const result = await withRazorpayTimeout(
        razorpay.orders.fetchPayments(razorpayOrderId)
      );
      const captured = (result.items ?? []).filter(
        (p) => p.status === "captured" && p.order_id === razorpayOrderId
      );
      const match = captured.find(
        (p) =>
          p.currency === order.currency &&
          Number(p.amount) === expectedAmount &&
          Number(p.amount_refunded ?? 0) === 0
      );
      const first = captured[0];
      if (!match && first) {
        // The customer paid but what Razorpay holds differs from the Order: never applied, so say so.
        logOnce(`mismatch:${sessionId}`, () =>
          logger.error(
            {
              sessionId,
              orderId: order.id,
              razorpayPaymentId: first.id,
              paidAmount: first.amount,
              paidCurrency: first.currency,
              refunded: first.amount_refunded,
              expectedAmount,
              expectedCurrency: order.currency,
            },
            "Captured payment on this order does not match the Order's amount, currency or refund state, not applied, admin follow-up needed"
          )
        );
      }
      return match;
    };

    lookupsRunning += 1;
    let payment: Awaited<ReturnType<typeof capturedOn>>;
    try {
      payment = await capturedOn(order.razorpayOrderId);
      if (!payment) await refundSupersededPayments(sessionId, order);
    } finally {
      lookupsRunning -= 1;
    }

    if (!payment) {
      return { status: session.status, confirmed: false };
    }

    logger.info(
      { sessionId, orderId: order.id, razorpayPaymentId: payment.id },
      "Captured payment found at Razorpay, confirming the order from the customer's page"
    );
    await applyCapturedPayment(
      { ...order, orderSession },
      order.razorpayOrderId,
      payment.id,
      null,
      paymentMadeAt(payment)
    );
    // Paid in the old window as well: that one goes back. Never holds up the answer's success.
    await refundSupersededPayments(sessionId, order).catch((err) => {
      logger.error(
        { sessionId, orderId: order.id, err },
        "Could not check the replaced Razorpay orders for payments"
      );
    });
    return await latest();
  } catch (err) {
    // `err`, not `error`: see webhook.service.ts. The customer's page asks again.
    logger.error(
      { sessionId, orderId: order.id, err },
      "Payment confirmation failed, the customer's page will ask again"
    );
    return await latest().catch(() => ({
      status: session.status,
      confirmed: false,
    }));
  }
}
